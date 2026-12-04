import z from '@deepseek-ai/schemastery';
import {randomUUID} from 'node:crypto';
import {mkdir, readFile, writeFile, rename, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {ContextEngine} from './lib/engine.js';
import {settings, migrate} from './lib/policy.js';
import {coordinateCompactors} from './lib/integration.js';

async function persist(path, value) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
    await rename(temp, path);
  } finally {
    await rm(temp, {force: true});
  }
}

export const inject = ['llm', 'tokenMeter', 'sessions', 'systemPrompt'];
export const Config = z.object({dataDir: z.string()});
export async function apply(ctx, config = {}) {
  const root = config.dataDir || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-context-manager');
  await mkdir(root, {recursive: true, mode: 0o700});
  const path = join(root, 'settings.json');
  let saved = {};
  try {saved = JSON.parse(await readFile(path, 'utf8'));} catch (error) {if (error.code !== 'ENOENT') throw error;}
  // Settle every existing preset's native compactor before publishing adaptive
  // allowances. The config hook also covers future presets and child agents.
  const integration = await coordinateCompactors(ctx);
  const migrated = migrate(saved);
  if (JSON.stringify(saved) !== JSON.stringify(migrated)) {
    if (Object.keys(saved).length) await writeFile(join(root, 'settings-v1-backup.json'), JSON.stringify(saved, null, 2) + '\n', {mode: 0o600});
    await persist(path, migrated);
  }
  const engine = new ContextEngine(ctx, migrated);
  ctx.effect(() => async () => {
    try { await engine.restoreOutputDefaults(); }
    finally { await integration.dispose(); }
  });
  let writes = Promise.resolve();
  await ctx.inject(['connection'], web => {
    web.effect(() => web.connection.fetch.register({
      path: '/api/dsh-context-manager/settings', methods: ['POST'], requestBody: 'buffered',
      // RC5 authenticates the browser and admits only the owner before dispatch.
      async fetch(request) {
        const reply = (value, status = 200) => Response.json(value, {status, headers: {'Cache-Control': 'no-store'}});
        if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return reply({error: 'JSON required'}, 415);
        try {
          const body = await request.arrayBuffer();
          if (body.byteLength > 16384) return reply({error: 'Request too large'}, 413);
          const {action, payload} = JSON.parse(new TextDecoder().decode(body));
          if (action === 'configure') {
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return reply({error: 'Settings object required'}, 400);
            const next = settings(payload);
            writes = writes.catch(() => {}).then(async () => {
              await persist(path, next);
              engine.configure(next);
            });
            await writes;
          } else if (action !== 'list') return reply({error: 'Unknown context operation'}, 400);
          return reply({result: {settings: engine.preferences, integration: integration.status(),
            recent: [...engine.recent.entries()].map(([sessionId, value]) => ({sessionId, ...value}))}});
        } catch (error) {return reply({error: error.message}, 400);}
      },
    }));
  });
  ctx.effect(() => () => writes.catch(() => {}));
}

