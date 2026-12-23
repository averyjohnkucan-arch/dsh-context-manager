import { randomBytes, timingSafeEqual } from 'node:crypto';

export const ACTION_PATH = '/api/dsh-context-manager/settings';

export function createSettingsHandler(dispatchAction) {
  return async (request) => {
    const reply = (value, status = 200) =>
      Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
    if (
      request.method !== 'POST' ||
      !/^application\/json(?:;|$)/i.test(request.headers.get('content-type') || '')
    ) {
      return reply({ error: 'POST JSON required' }, 415);
    }
    try {
      const body = await request.arrayBuffer();
      if (body.byteLength > 32768) return reply({ error: 'Request too large' }, 413);
      const { action, payload } = JSON.parse(new TextDecoder().decode(body));
      const result = await dispatchAction(action, payload);
      return reply({ result }, 200);
    } catch (error) {
      return reply({ error: error?.message || String(error) }, 400);
    }
  };
}

/**
 * Fallback owner-authenticated route for DSH web servers that expose `webServer`
 * rather than `connection.fetch.register`.
 */
export function attachWebServerRoute(scope, dispatchAction) {
  const web = scope.get('webServer');
  if (!web?.register) return;
  const path = '/plugins/dsh-context-manager/settings';
  const token = randomBytes(32).toString('hex');
  const secret = Buffer.from('Bearer ' + token);
  const handle = createSettingsHandler(dispatchAction);

  scope.on('webserver/index-inject', (table, peer) => {
    if (peer?.principal?.kind !== 'owner') return;
    table.push({
      kind: 'global',
      name: '__DSH_CONTEXT_MANAGER__',
      value: { path, token },
    });
  });

  scope.effect(() =>
    web.register({
      kind: 'exact',
      path,
      async handler(req, res) {
        const send = (code, text) => {
          res.writeHead(code, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          });
          res.end(text);
        };
        const auth = Buffer.from(req.headers.authorization || '');
        if (secret.length !== auth.length || !timingSafeEqual(secret, auth)) {
          return send(401, '{"error":"Owner access required"}');
        }
        if (req.headers.origin && req.headers.origin !== web.getOrigin()) {
          return send(403, '{"error":"Origin refused"}');
        }
        if (req.method !== 'POST') return send(405, '{"error":"POST JSON required"}');
        try {
          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 32768) return send(413, '{"error":"Request too large"}');
            chunks.push(chunk);
          }
          const out = await handle(
            new Request('http://localhost' + path, {
              method: 'POST',
              headers: { 'Content-Type': req.headers['content-type'] || '' },
              body: Buffer.concat(chunks),
            }),
          );
          send(out.status, await out.text());
        } catch (error) {
          send(400, JSON.stringify({ error: error?.message || String(error) }));
        }
      },
    }),
  );
}
