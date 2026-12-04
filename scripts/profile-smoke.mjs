import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const [dshPath, archivePath] = process.argv.slice(2);
if (!dshPath || !archivePath) throw new Error('Pass the RC5 dsh executable and the packed plugin archive');
const dsh = await realpath(dshPath), archive = resolve(archivePath);
const host = createRequire(dsh);
const home = await mkdtemp(join(tmpdir(), 'dsh-context-profile-'));
const trace = join(home, 'provider.jsonl');
const profile = join(home, '.dsh', 'profiles', 'headless');
const env = {PATH: process.env.PATH, HOME: home, DSH_HOME: join(home, '.dsh'), LANG: 'C.UTF-8',
  CI: 'true', DSH_TELEMETRY_MODE: 'DISABLED', DSH_CONTEXT_TEST_TRACE: trace,
  DSH_CONTEXT_TEST_LLM: pathToFileURL(host.resolve('@deepseek-ai/dsh-llm')).href};
for (const kind of ['CONFIG', 'CACHE', 'STATE', 'DATA']) env['XDG_' + kind + '_HOME'] = join(home, kind.toLowerCase());
function run(args) {
  return execFileSync(dsh, args, {cwd: home, env, timeout: 120000, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024});
}
async function calls() {
  return (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
}
try {
  assert.match(run(['--version']), /0\.2\.2-rc\.5\b/);
  run(['plugin', '--profile', 'headless', 'add', archive]);
  const manifest = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'));
  assert.ok(manifest.dsh.profile.bundles.includes('dsh-context-manager'));
  const fixture = join(profile, 'node_modules', 'dsh-context-test-provider');
  await mkdir(fixture);
  await writeFile(join(fixture, 'package.json'), JSON.stringify({name: 'dsh-context-test-provider', version: '1.0.0', type: 'module', main: './index.mjs'}));
  await copyFile(new URL('../test/fixtures/profile-probe.mjs', import.meta.url), join(fixture, 'index.mjs'));
  await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify([
    {id: 'agent-default-model', config: {provider: 'context-test', model: 'fixture'}},
    ...['llm-deepseek', 'llm-deepseek-account', 'session-title-llm'].map(id => ({id, disabled: true})),
    {insert: [{id: 'context-test-provider', name: 'dsh-context-test-provider'}]},
  ]));
  run(['headless', '--json', 'Preserve the recent response verbatim']);
  const first = await calls();
  assert.deepEqual(first.map(call => call.purpose), ['main', 'compaction', 'main']);
  const [initial, summary, resumed] = first;
  assert.equal(initial.maxTokens, 106020);
  assert.equal(summary.hasOlder, true);
  assert.equal(summary.hasTail, false);
  assert.ok(resumed.hasCheckpoint && resumed.hasPrefix && !resumed.hasOlder);
  assert.equal(resumed.prefixCharacters, 157249);
  assert.deepEqual(resumed.sources, ['system-prompt', 'compact-checkpoint', 'model']);
  assert.ok(first.every(call => call.session === initial.session));
  run(['headless', '--session-id', initial.session, 'FOLLOW_UP_AFTER_RESTART']);
  const after = await calls();
  assert.equal(after.length, 4);
  assert.ok(after[3].hasCheckpoint && after[3].hasTail && after[3].isFollowup && !after[3].hasOlder);
  console.log('RC5 packed installation, separate summary, exact assistant prefix and restarted conversation passed');
} finally {
  await rm(home, {recursive: true, force: true});
}
