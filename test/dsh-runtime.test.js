import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const DSH_MODULES = '/home/user/.local/lib/node_modules/@deepseek-ai/dsh/node_modules';
const HAS_LOCAL_DSH = existsSync(join(DSH_MODULES, '@deepseek-ai/cordis/package.json'));

describe('DSH runtime integration', { skip: !HAS_LOCAL_DSH }, () => {
  it('coordinates preset BasicCompactionEngine instances (auto: false + /compact delegation) and restores on dispose', async () => {
    const req = createRequire(join(DSH_MODULES, 'package.json'));
    const { Context } = await import(pathToFileURL(req.resolve('@deepseek-ai/cordis')).href);
    const { default: BasicCompactionEngine } = await import(
      pathToFileURL(req.resolve('@deepseek-ai/dsh-compaction-basic')).href
    );
    const { coordinateCompactors } = await import('../lib/integration.js');

    const root = new Context();
    root.provide('llm');
    root.set('llm', {
      resolveModelInfo: async () => ({ context: { contextWindow: 1048576 } }),
      stream: async function* () {},
    });
    root.provide('tokenMeter');
    root.set('tokenMeter', {
      measure: () => ({ nodes: [], totalTokens: 0 }),
      estimateMessage: () => 10,
    });
    root.provide('sessions');
    root.set('sessions', { flush: async () => {} });
    root.provide('sessionProjections');
    root.set('sessionProjections', {
      register: () => ({ dispose() {}, get: () => undefined }),
    });

    const presetA = root.isolate(['compaction']);
    const presetB = root.isolate(['compaction']);
    const f1 = presetA.plugin(BasicCompactionEngine, { auto: true });
    const f2 = presetB.plugin(BasicCompactionEngine, { auto: true });
    await Promise.all([f1.await(), f2.await()]);

    const calls = [];
    const fakeHostEngine = {
      compactIfNeeded: async (...args) => {
        calls.push(['compactIfNeeded', args.length]);
        return null;
      },
      compactNow: async (...args) => {
        calls.push(['compactNow', args.length]);
        return null;
      },
      compactRegion: async (...args) => {
        calls.push(['compactRegion', args.length]);
        return null;
      },
    };

    const coord = await coordinateCompactors(root, fakeHostEngine, BasicCompactionEngine);
    const st = coord.status();
    assert.equal(st.managedPresetCompactors, 2);
    assert.equal(st.conflictingAutomaticCompactors, 0);
    assert.equal(st.delegatedManualCompactors, 2);

    await presetA.get('compaction').compactNow({}, new AbortController().signal);
    assert.deepEqual(calls, [['compactNow', 2]]);

    await coord.dispose();
    const afterDispose = presetA.get('compaction');
    assert.ok(afterDispose);
    assert.equal(afterDispose.config.auto, true);

    await root.fiber.dispose();
  });

  it('migrates v2 settings.json cleanly into v3 defaults', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-cm-test-'));
    try {
      const { migrateSettings, DEFAULTS } = await import('../lib/policy.js');
      const { settings, migrated, fromVersion } = migrateSettings({
        compactHeadroomTokens: 65536,
        speculativeHeadroomTokens: 131072,
        retainVerbatimRatio: 0.4,
        pruneHeadChars: 2048,
      });
      assert.equal(migrated, true);
      assert.equal(fromVersion, 'v2');
      assert.equal(settings.triggerPercent, DEFAULTS.triggerPercent);
      assert.equal(settings.targetPercent, DEFAULTS.targetPercent);
      assert.equal(settings.pruneZonePercent, DEFAULTS.pruneZonePercent);
      assert.equal(settings.summarizePercent, DEFAULTS.summarizePercent);
      assert.equal(settings.pruneHeadChars, 2048);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
