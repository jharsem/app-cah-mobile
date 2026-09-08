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
app.use(express.json());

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
  const room = game.createRoom();
  res.json({ ok: true, code: room.code });
});

app.all('/api/agent/:action', async (req, res) => {
  const body = req.body || {};
  const query = req.query || {};
  if (req.params.action === 'create') {
    const room = game.createRoom();
    const out = createHost(ctxFor(room), body.name);
    if (out.status !== 200) game.rooms.delete(room.code);
    return res.status(out.status).json(out.body);
  }
  const code = String(body.code || query.code || '').trim().toUpperCase();
  const room = game.getRoom(code);
  if (!room) return res.status(404).json({ ok: false, error: 'Room not found.' });
  const out = await handleAgent(ctxFor(room), '/' + req.params.action, { query, body });
  res.status(out.status).json(out.body);
});

// --- game socket -----------------------------------------------------------

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const code = String(url.searchParams.get('code') || '').trim().toUpperCase();
  const room = game.getRoom(code);
  if (!room) { ws.close(4004, 'Room not found'); return; }
  const ctx = ctxFor(room);
  const conn = { ws, playerId: null };
  connsByRoom.get(room.code).add(conn);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    if (msg === 'ping' || msg.ev === 'ping') return ws.send(JSON.stringify({ ev: 'pong' }));
    const res = handleEvent(ctx, conn, msg.ev, msg.data);
    if (msg.id) ws.send(JSON.stringify({ ack: msg.id, res }));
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
    if (!anyPresent && now - room.lastActivity > 6 * 3600e3) { game.rooms.delete(code); connsByRoom.delete(code); }
  }
}, 10 * 60e3);

server.listen(PORT, HOST, () => {
  console.log(`\n  CAH Mobile running`);
  console.log(`  Local:   http://localhost:${PORT}`);
  console.log(`  On LAN:  share http://<this-machine-ip>:${PORT} with players in the room\n`);
});
