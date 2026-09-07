/**
 * Cloudflare Worker entry: static client from assets, pack catalog, room allocation,
 * and routing of every room-scoped request (agent API + WebSocket) to its Durable Object.
 */
import game from '../server/game.js';
import pkg from '../package.json';
export { RoomDO } from './room.js';

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const stub = (env, code) => env.ROOM.get(env.ROOM.idFromName(code));

/** Random 4-letter code whose Durable Object is still empty. */
async function allocateCode(env) {
  for (let i = 0; i < 20; i++) {
    const code = game.randomCode();
    const res = await stub(env, code).fetch('https://room/exists');
    if (res.status === 404) return code;
  }
  throw new Error('Could not allocate a room code');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/api/version') return json(200, { version: pkg.version }, { 'cache-control': 'no-cache' });

    if (path === '/api/packs') {
      return json(200, { groups: game.getGroupLabels(), packs: game.getAvailablePacks() }, { 'cache-control': 'public, max-age=86400' });
    }

    if (path === '/api/create' && request.method === 'POST') {
      const code = await allocateCode(env);
      const res = await stub(env, code).fetch('https://room/create', { method: 'POST', body: JSON.stringify({ code }) });
      return res.ok ? json(200, { ok: true, code }) : json(500, { ok: false, error: 'Could not create room.' });
    }

    if (path === '/ws') {
      const code = String(url.searchParams.get('code') || '').trim().toUpperCase();
      if (!/^[A-Z0-9]{4}$/.test(code)) return new Response('Bad room code', { status: 400 });
      return stub(env, code).fetch(new Request('https://room/ws', request));
    }

    if (path.startsWith('/api/agent/')) {
      const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
      let code;
      if (path === '/api/agent/create') {
        code = await allocateCode(env);
        body.code = code;
      } else {
        code = String(body.code || url.searchParams.get('code') || '').trim().toUpperCase();
        if (!/^[A-Z0-9]{4}$/.test(code)) return json(404, { ok: false, error: 'Room not found.' });
      }
      const target = new URL(request.url);
      target.protocol = 'https:'; target.host = 'room';
      const init = { method: request.method, headers: { 'content-type': 'application/json' } };
      if (request.method === 'POST') init.body = JSON.stringify(body);
      return stub(env, code).fetch(target.toString(), init);
    }

    return env.ASSETS.fetch(request);
  },
};
