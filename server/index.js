/**
 * CAH Mobile — Node server entry (LAN play / self-hosting).
 * Express for static files + HTTP APIs, `ws` for the game socket.
 * The same game engine, socket protocol and agent routes also run on Cloudflare (see worker/).
 */
const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');

const game = require('./game');
const { handleEvent, handleClose } = require('./protocol');
const { handleAgent, createHost } = require('./agent-routes');

const app = express();
const server = http.createServer(app);
app.disable('x-powered-by');
app.use(express.json({ limit: '8kb' })); // the largest real request is a settings object of a few hundred bytes

const MAX_SOCKETS = 48;      // per room: players (max 20) with a tab or two each, plus table screens
const MAX_MESSAGE = 2048;    // the longest real socket message is a few picked cards
const EMPTY_TTL = 10 * 60e3; // a room that was created but never joined is dropped after this long

/** A browser on another site sends its own Origin; tools and bots send none. Only the first is refused. */
function crossSite(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try { return new URL(origin).host !== req.headers.host; } catch (e) { return true; }
}

/** Fixed-window request budget per client address. */
function limiter(limit, windowMs = 60e3) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req) => {
    const key = req.socket.remoteAddress || 'unknown';
    const n = (hits.get(key) || 0) + 1;
    hits.set(key, n);
    return n > limit;
  };
}
const createLimited = limiter(10);
const joinLimited = limiter(60);
const agentLimited = limiter(300);
const tooMany = (res) => res.set('Retry-After', '60').status(429).json({ ok: false, error: 'Too many requests. Try again in a minute.' });

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' ws: wss: https://fonts.googleapis.com https://fonts.gstatic.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  });
  if (req.method === 'POST' && crossSite(req)) return res.status(403).json({ ok: false, error: 'Cross-site requests are not allowed.' });
  next();
});

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';

app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/api/version', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.json({ version: require('../package.json').version });
});

app.get('/api/packs', (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400');
  res.json({ groups: game.getGroupLabels(), packs: game.getAvailablePacks() });
});

// --- per-room transport context ------------------------------------------

/** code → Set<conn> */
const connsByRoom = new Map();

function ctxFor(room) {
  const conns = connsByRoom.get(room.code) || new Set();
  connsByRoom.set(room.code, conns);
  const forPlayer = (playerId) => [...conns].filter(c => c.playerId === playerId);
  return {
    room,
    broadcast() {
      room.lastActivity = Date.now();
      let publicState = null;
      for (const c of conns) {
        if (c.ws.readyState !== c.ws.OPEN) continue;
        if (c.spectator) {
          publicState = publicState || JSON.stringify({ ev: 'state', data: game.stateFor(room, null) });
          c.ws.send(publicState);
          continue;
        }
        const p = c.playerId && room.players.get(c.playerId);
        if (p) c.ws.send(JSON.stringify({ ev: 'state', data: game.stateFor(room, p) }));
      }
    },
    sendTo(playerId, msg) { for (const c of forPlayer(playerId)) c.ws.send(JSON.stringify(msg)); },
    disconnect(playerId) { for (const c of forPlayer(playerId)) { c.playerId = null; c.ws.close(1000, 'replaced'); } },
    attach(conn, player) { conn.playerId = player.id; conn.spectator = false; },
    attachSpectator(conn) { conn.playerId = null; conn.spectator = true; },
    onRoomEmpty() { game.rooms.delete(room.code); connsByRoom.delete(room.code); },
  };
}

// --- human room creation + agent API ---------------------------------------

app.post('/api/create', (req, res) => {
  if (createLimited(req)) return tooMany(res);
  const room = game.createRoom();
  res.json({ ok: true, code: room.code });
});

app.all('/api/agent/:action', async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed.' });
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const query = req.query || {};
  if (req.params.action === 'create') {
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed.' });
    if (createLimited(req)) return tooMany(res);
    const room = game.createRoom();
    const out = createHost(ctxFor(room), body.name);
    if (out.status !== 200) game.rooms.delete(room.code);
    return res.status(out.status).json(out.body);
  }
  if (agentLimited(req)) return tooMany(res);
  const code = String(body.code || query.code || '').trim().toUpperCase();
  const room = game.getRoom(code);
  if (!room) return res.status(404).json({ ok: false, error: 'Room not found.' });
  const out = await handleAgent(ctxFor(room), '/' + req.params.action, { query, body });
  res.status(out.status).json(out.body);
});

// --- game socket -----------------------------------------------------------

const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: MAX_MESSAGE,
  verifyClient: ({ req }, done) => {
    if (crossSite(req)) return done(false, 403, 'Forbidden');
    if (joinLimited(req)) return done(false, 429, 'Too many requests');
    done(true);
  },
});

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const code = String(url.searchParams.get('code') || '').trim().toUpperCase();
  const room = game.getRoom(code);
  if (!room) { ws.close(4004, 'Room not found'); return; }
  const ctx = ctxFor(room);
  if (connsByRoom.get(room.code).size >= MAX_SOCKETS) { ws.close(1013, 'Room is busy'); return; }
  const conn = { ws, playerId: null };
  connsByRoom.get(room.code).add(conn);
  ws.on('error', () => { /* oversized or malformed frame: the socket closes itself */ });

  ws.on('message', (raw) => {
    const text = raw.toString();
    if (text === 'ping') return ws.send('pong');
    let msg;
    try { msg = JSON.parse(text); } catch (e) { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    if (msg.ev === 'ping') return ws.send(JSON.stringify({ ev: 'pong' }));
    const res = handleEvent(ctx, conn, msg.ev, msg.data);
    const ackId = typeof msg.id === 'number' || (typeof msg.id === 'string' && msg.id.length <= 64) ? msg.id : null;
    if (ackId) ws.send(JSON.stringify({ ack: ackId, res }));
  });
  ws.on('close', () => {
    const conns = connsByRoom.get(room.code);
    if (conns) conns.delete(conn);
    if (game.getRoom(room.code)) handleClose(ctx, conn);
  });
});

// Reap stale rooms: nothing has happened for 6 hours and nobody (human or bot) is present
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of game.rooms) {
    const anyPresent = [...room.players.values()].some(p => game.isPresent(p));
    const neverJoined = !room.players.size && now - room.lastActivity > EMPTY_TTL;
    if (neverJoined || (!anyPresent && now - room.lastActivity > 6 * 3600e3)) { game.rooms.delete(code); connsByRoom.delete(code); }
  }
}, 10 * 60e3);

// Bad or oversized request bodies: answer in JSON, never with Express's stack-trace page.
app.use((err, req, res, next) => {
  const status = err && err.status >= 400 && err.status < 500 ? err.status : 500;
  res.status(status).json({ ok: false, error: status === 413 ? 'Request too large.' : status === 500 ? 'Something went wrong.' : 'Bad request.' });
});

server.listen(PORT, HOST, () => {
  console.log(`\n  CAH Mobile running`);
  console.log(`  Local:   http://localhost:${PORT}`);
  console.log(`  On LAN:  share http://<this-machine-ip>:${PORT} with players in the room\n`);
});
