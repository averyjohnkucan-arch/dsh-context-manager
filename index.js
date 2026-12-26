import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import z from '@deepseek-ai/schemastery';
import {
  CompactionEngine,
  CompactionId,
  ManualCompactionError,
  compactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '@deepseek-ai/dsh-compaction';
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic';
import {
  BlockAssembler,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmError,
  contentHasImage,
  createUserMessage,
  errorChain,
  freezeMessage,
} from '@deepseek-ai/dsh-llm';
import { SessionSeq } from '@deepseek-ai/dsh-session';
import { DEFAULTS, migrateSettings, validateSettings } from './lib/policy.js';
import { createContextManagerEngineClass } from './lib/engine.js';
import { coordinateCompactors } from './lib/integration.js';
import { ACTION_PATH, attachWebServerRoute, createSettingsHandler } from './lib/http.js';

export const ContextManagerEngine = createContextManagerEngineClass(CompactionEngine, {
  CompactionId,
  ManualCompactionError,
  compactCheckpointSource,
  toolPairingBalancedBefore,
  toolPairingBalancedAfter,
  BlockAssembler,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmError,
  contentHasImage,
  createUserMessage,
  errorChain,
  freezeMessage,
  SessionSeq,
});

export const HeadroomCompactionEngine = ContextManagerEngine;

async function persistJson(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

/**
 * Safely enumerate configured models with known context windows for the Settings UI
 * preview selector. Any offline or failing adapter is skipped without blocking.
 */
export async function listPreviewModels(ctx) {
  const llm = ctx?.llm;
  if (!llm || typeof llm.listProviders !== 'function') return [];
  let providers = [];
  try {
    providers = llm.listProviders() || [];
  } catch {
    return [];
  }

  const results = [];
  await Promise.all(
    providers.map(async (provider) => {
      if (!provider?.id) return;
      let models = [];
      try {
        let timer;
        try {
          models =
            (await Promise.race([
              Promise.resolve(llm.listModels?.(provider.id)),
              new Promise((resolve) => {
                timer = setTimeout(() => resolve([]), 2000);
              }),
            ])) || [];
        } finally {
          clearTimeout(timer);
        }
      } catch {
        return;
      }
      await Promise.all(
        models.map(async (entry) => {
          if (!entry?.id) return;
          try {
            const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(2000) : undefined;
            const info = await llm.resolveModelInfo?.(provider.id, entry.id, signal);
            const contextWindow = info?.context?.contextWindow;
            if (!Number.isInteger(contextWindow) || contextWindow < 4096) return;
            const defaultMaxTokens =
              Number.isInteger(info?.defaultMaxTokens) && info.defaultMaxTokens > 0
                ? info.defaultMaxTokens
                : null;
            results.push({
              provider: provider.id,
              providerName: provider.name || provider.id,
              model: entry.id,
              name: info?.name || entry.name || entry.id,
              contextWindow,
              defaultMaxTokens,
            });
          } catch {
            // Skip models that fail resolution.
          }
        }),
      );
    }),
  );

  results.sort((a, b) =>
    `${a.providerName} ${a.name}`.localeCompare(`${b.providerName} ${b.name}`),
  );
  return results;
}

export const name = 'dsh-context-manager';
export const inject = ['llm', 'tokenMeter', 'sessions'];
export const Config = z.object({
  dataDir: z.string().default(''),
});

export async function apply(ctx, config = {}) {
  const root =
    config.dataDir ||
    join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-context-manager');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const settingsPath = join(root, 'settings.json');

  let saved = {};
  try {
    saved = JSON.parse(await readFile(settingsPath, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  const { settings: initialSettings, migrated, fromVersion } = migrateSettings(saved);
  if (migrated) {
    if (saved && Object.keys(saved).length > 0) {
      const backupName =
        fromVersion === 'v2' ? 'settings-v2-backup.json' : 'settings-legacy-backup.json';
      await persistJson(join(root, backupName), saved);
    }
    await persistJson(settingsPath, initialSettings);
  } else if (Object.keys(saved).length === 0) {
    await persistJson(settingsPath, initialSettings);
  }

  const engine = new ContextManagerEngine(ctx, initialSettings);
  const integration = await coordinateCompactors(ctx, engine, BasicCompactionEngine);

  ctx.effect(() => async () => {
    await integration.dispose();
  });

  let writes = Promise.resolve();
  const dispatchAction = async (action, payload) => {
    if (action === 'configure') {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Settings object required');
      }
      const next = validateSettings(payload);
      writes = writes
        .catch(() => {})
        .then(async () => {
          await persistJson(settingsPath, next);
          engine.configure(next);
        });
      await writes;
    } else if (action === 'reset') {
      writes = writes
        .catch(() => {})
        .then(async () => {
          await persistJson(settingsPath, DEFAULTS);
          engine.configure(DEFAULTS);
        });
      await writes;
    } else if (action !== 'list') {
      throw new Error(`Unknown context manager action: ${String(action)}`);
    }
    const models = await listPreviewModels(ctx);
    return {
      settings: engine.settings,
      models,
      integration: integration.status(),
      speculative: engine.speculative.snapshot(),
      pruneTracking: engine.speculative.trackingSnapshot(),
      recent: engine.recentEvents(),
    };
  };

  ctx.inject(['connection'], (scope) => {
    const routes = scope.get('connection')?.fetch;
    if (!routes?.register) return;
    scope.effect(() =>
      routes.register({
        path: ACTION_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: createSettingsHandler(dispatchAction),
      }),
    );
  });

  ctx.inject(['webServer'], (scope) => attachWebServerRoute(scope, dispatchAction));

  ctx.effect(() => () => writes.catch(() => {}));
}
