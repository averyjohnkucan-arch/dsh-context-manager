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
import { createHeadroomCompactionEngineClass } from './lib/engine.js';
import { coordinateCompactors } from './lib/integration.js';
import { ACTION_PATH, attachWebServerRoute, createSettingsHandler } from './lib/http.js';

export const HeadroomCompactionEngine = createHeadroomCompactionEngineClass(CompactionEngine, {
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

async function persistJson(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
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

  const { settings: initialSettings, migrated } = migrateSettings(saved);
  if (migrated) {
    if (saved && Object.keys(saved).length > 0) {
      await persistJson(join(root, 'settings-legacy-backup.json'), saved);
    }
    await persistJson(settingsPath, initialSettings);
  } else if (Object.keys(saved).length === 0) {
    await persistJson(settingsPath, initialSettings);
  }

  const engine = new HeadroomCompactionEngine(ctx, initialSettings);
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
    return {
      settings: engine.settings,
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
