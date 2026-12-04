import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

test('vendored loop differs from the pinned current Harness only by the continuation extension', async () => {
  const upstream = await readFile(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-agent-loop')), 'utf8');
  const vendored = await readFile(new URL('../vendor/agent-loop.js', import.meta.url), 'utf8');
  const folder = await mkdtemp(join(tmpdir(), 'dsh-loop-'));
  try {
    await writeFile(join(folder, 'agent-loop.js'), upstream);
    const patch = fileURLToPath(new URL('../vendor/continuation.patch', import.meta.url));
    execFileSync('git', ['apply', '--no-index', patch], {cwd: folder});
    assert.equal(await readFile(join(folder, 'agent-loop.js'), 'utf8'), vendored);
  } finally {
    await rm(folder, {recursive: true, force: true});
  }
});

test('all host-facing dependencies and the bundle target one tested Harness release', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.engines.dsh, '0.2.2-rc.5');
  for (const section of ['dependencies', 'peerDependencies', 'devDependencies']) {
    for (const [name, version] of Object.entries(manifest[section] || {})) {
      if (name.startsWith('@deepseek-ai/dsh-')) assert.equal(version, manifest.engines.dsh, name);
    }
  }
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  for (const entry of ['dsh-context-manager/token-meter', 'dsh-context-manager/loop', 'name: dsh-context-manager']) assert.ok(patch.includes(entry));
});
