import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Context} from '@deepseek-ai/cordis';
import LlmRuntime from '@deepseek-ai/dsh-llm';
import SessionStore from '@deepseek-ai/dsh-session';
import Projection from '@deepseek-ai/dsh-session-projection';
import TokenMeter from '../token-meter.js';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import {apply} from '../index.js';

test('settings use the Harness owner route and persist only valid changes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-context-api-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  async function boot() {
    const ctx = new Context();
    new Projection(ctx); new SessionStore(ctx); new LlmRuntime(ctx); new TokenMeter(ctx, {}); new SystemPrompt(ctx, {});
    let handler;
    ctx.provide('connection', {fetch: {register(route) {
      assert.equal(route.path, '/api/dsh-context-manager/settings');
      assert.deepEqual(route.methods, ['POST']);
      handler = route.fetch;
      return () => {};
    }}});
    await apply(ctx, {dataDir: root});
    return {ctx, async call(action, payload) {
      const request = new Request('http://localhost/api/dsh-context-manager/settings', {
        method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({action, payload}),
      });
      const response = await handler(request);
      return {status: response.status, body: await response.json()};
    }};
  }
  const a = await boot(); t.after(() => a.ctx.fiber.dispose());
  assert.equal((await a.call('configure', [])).status, 400);
  assert.equal((await a.call('configure', {constructor: 1})).status, 400);
  assert.equal((await a.call('configure', {outputBuffer: -2})).status, 400);
  assert.equal((await a.call('configure', {outputBuffer: 4096})).status, 200);
  assert.equal(JSON.parse(await readFile(join(root, 'settings.json'), 'utf8')).outputBuffer, 4096);
  const b = await boot(); t.after(() => b.ctx.fiber.dispose());
  assert.equal((await b.call('list')).body.result.settings.outputBuffer, 4096);
});

