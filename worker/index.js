/**
 * Cloudflare Worker entry: static client from assets, pack catalog, room allocation,
 * and routing of every room-scoped request (agent API + WebSocket) to its Durable Object.
 */
import game from '../server/game.js';
import pkg from '../package.json';
export { RoomDO } from './room.js';

const API_HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { ...API_HEADERS, ...headers } });
const stub = (env, code) => env.ROOM.get(env.ROOM.idFromName(code));
const CODE_RE = /^[A-Z0-9]{4}$/;
const MAX_BODY = 8 * 1024; // the largest real request is a settings object of a few hundred bytes

async function allocateCode(env) {
  for (let i = 0; i < 20; i++) {
    const code = game.randomCode();
    const res = await stub(env, code).fetch('https://room/exists');
    if (res.status === 404) return code;
  }
  throw new Error('Could not allocate a room code');
}

/** A browser on another site sends its own Origin; tools and bots send none. Only the first is refused. */
export function crossSite(request, url) {
  const origin = request.headers.get('Origin');
  if (!origin) return false;
  try { return new URL(origin).host !== url.host; } catch (e) { return true; }
}

/** True when this client is over its budget. Limiters are optional bindings (absent in unit tests). */
async function limited(env, name, request) {
  const limiter = env[name];
  if (!limiter || typeof limiter.limit !== 'function') return false;
  const key = request.headers.get('cf-connecting-ip') || 'unknown';
  try { return !(await limiter.limit({ key })).success; } catch (e) { return false; }
}
const tooMany = () => json(429, { ok: false, error: 'Too many requests. Try again in a minute.' }, { 'retry-after': '60' });

const declaredTooBig = (request) => Number(request.headers.get('content-length') || 0) > MAX_BODY;

/** Small JSON object bodies only. Returns null when the body is over the cap. */
async function readBody(request) {
  if (declaredTooBig(request)) return null;
  const text = await request.text();
  if (text.length > MAX_BODY) return null;
  let body;
  try { body = JSON.parse(text); } catch (e) { body = null; }
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === '/ws') {
    if (method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { allow: 'GET' } });
    if (crossSite(request, url)) return new Response('Forbidden', { status: 403 });
    const code = String(url.searchParams.get('code') || '').trim().toUpperCase();
    if (!CODE_RE.test(code)) return new Response('Bad room code', { status: 400 });
    if (await limited(env, 'JOIN_LIMITER', request)) return new Response('Too many requests', { status: 429, headers: { 'retry-after': '60' } });
    return stub(env, code).fetch(new Request('https://room/ws', request));
  }

  if (path === '/api' || path.startsWith('/api/')) {
    if (method !== 'GET' && method !== 'POST') return json(405, { ok: false, error: 'Method not allowed.' }, { allow: 'GET, POST' });
    if (method === 'POST' && crossSite(request, url)) return json(403, { ok: false, error: 'Cross-site requests are not allowed.' });

    if (path === '/api/version' && method === 'GET') return json(200, { version: pkg.version }, { 'cache-control': 'no-cache' });
    if (path === '/api/packs' && method === 'GET') {
      return json(200, { groups: game.getGroupLabels(), packs: game.getAvailablePacks() }, { 'cache-control': 'public, max-age=86400' });
    }
    if (path === '/api/create') {
      if (method !== 'POST') return json(405, { ok: false, error: 'Method not allowed.' }, { allow: 'POST' });
      if (declaredTooBig(request)) return json(413, { ok: false, error: 'Request too large.' });
      if (await limited(env, 'CREATE_LIMITER', request)) return tooMany();
      const code = await allocateCode(env);
      const res = await stub(env, code).fetch('https://room/create', { method: 'POST', body: JSON.stringify({ code }) });
      return res.ok ? json(200, { ok: true, code }) : json(500, { ok: false, error: 'Could not create room.' });
    }
    if (path.startsWith('/api/agent/')) {
      const creating = path === '/api/agent/create';
      if (creating && method !== 'POST') return json(405, { ok: false, error: 'Method not allowed.' }, { allow: 'POST' });
      const body = method === 'POST' ? await readBody(request) : {};
      if (!body) return json(413, { ok: false, error: 'Request too large.' });
      if (await limited(env, creating ? 'CREATE_LIMITER' : 'AGENT_LIMITER', request)) return tooMany();
      let code;
      if (creating) { code = await allocateCode(env); body.code = code; }
      else {
        code = String(body.code || url.searchParams.get('code') || '').trim().toUpperCase();
        if (!CODE_RE.test(code)) return json(404, { ok: false, error: 'Room not found.' });
      }
      const target = new URL(request.url);
      target.protocol = 'https:'; target.host = 'room';
      const init = { method, headers: { 'content-type': 'application/json' } };
      if (method === 'POST') init.body = JSON.stringify(body);
      return stub(env, code).fetch(target.toString(), init);
    }
    return json(404, { ok: false, error: 'Not found.' });
  }

  // only /api/* and /ws run the Worker first; this is a fallback for anything else that lands here
  if (env.ASSETS && typeof env.ASSETS.fetch === 'function') return env.ASSETS.fetch(request);
  return new Response('Not found', { status: 404 });
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (e) {
      // never let an exception reach the platform's own error page (error code 1101)
      console.error('unhandled', request.method, new URL(request.url).pathname, e);
      return json(500, { ok: false, error: 'Something went wrong.' });
    }
  },
};
