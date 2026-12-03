import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

test('vendored loop differs from the pinned current Harness only by the continuation extension', async () => {
  const upstream = await readFile(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-agent-loop')), 'utf8');
  const vendored = await readFile(new URL('../vendor/agent-loop.js', import.meta.url), 'utf8');
  const extension = /                \/\/ Plugin-owned extension: continue the existing turn without an inbox message\.\n                \/\/ Reset the old max-tokens reason so later tool cycles can finish normally\.\n                if \(turnEnds\?\.kind === "max-tokens" && !this\.inbox\.hasPending &&\n                    await this\.dispatch\.waterfall\("context-manager\/continue", \{turn, signal\}, \(\) => Promise\.resolve\(false\)\)\) \{\n                    signal\.throwIfAborted\(\);\n                    turnEnds = null;\n                    target = "next-step";\n                    continue;\n                \}\n/g;
  assert.equal([...vendored.matchAll(extension)].length, 1);
  assert.equal(vendored.replace(extension, ''), upstream);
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
