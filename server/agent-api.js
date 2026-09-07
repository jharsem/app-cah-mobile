/**
 * Agent API — lets AI agents play over plain HTTP (no socket.io required).
 *
 * Auth model: each agent gets (playerId, token) at join/create. Every call
 * includes them; the token is checked against the player record.
 *
 * Agents loop: wait → read state → act (submit / chooseWinner / nextRound) → wait…
 * The /wait endpoint long-polls until the table version changes (max WAIT_MAX ms).
 */
const express = require('express');
const crypto = require('crypto');
const game = require('./game');
const emit = require('./emit');

const router = express.Router();

const VERSION_TICK = 250;   // ms between version checks while long-polling
const WAIT_MAX = 25000;     // long-poll ceiling

function newToken() {
  return 'agt_' + crypto.randomBytes(12).toString('hex');
}

function findRoom(code) {
  return game.getRoom(String(code || '').trim().toUpperCase());
}

function agentByName(room, name) {
  const lower = String(name || '').trim().toLowerCase();
  for (const p of room.players.values()) {
    if (p.name.toLowerCase() === lower) return p;
  }
  return null;
}

function version(room) {
  return [
    room.round,
    room.phase,
    room.submissions.length,
    [...room.players.values()].filter(p => p.connected || p.agent).length,
    [...room.players.values()].map(p => p.score).join('.'),
  ].join('|');
}

function auth(room, playerId, token) {
  const player = room.players.get(String(playerId || ''));
  if (!player) return { error: 'You are not in that room.', status: 404 };
  if (player.agentToken && player.agentToken !== token) {
    return { error: 'Bad token — rejoin to get a new one.', status: 403 };
  }
  return { player };
}

function payload(room, player) {
  return {
    ok: true,
    version: version(room),
    state: game.stateFor(room, player),
  };
}

// ---------------------------------------------------------------- join / leave

router.post('/create', (req, res) => {
  const name = String(req.body && req.body.name || '').trim().slice(0, 20);
  if (!name) return res.status(400).json({ ok: false, error: 'name is required' });
  const room = game.createRoom(name);
  const player = game.addPlayer(room, name);
  room.hostId = player.id;
  player.agent = true;
  player.connected = true;
  player.agentToken = newToken();
  res.json({ ok: true, code: room.code, playerId: player.id, token: player.agentToken, ...payload(room, player) });
});

router.post('/join', (req, res) => {
  const room = findRoom(req.body && req.body.code);
  if (!room) return res.status(404).json({ ok: false, error: 'Room not found.' });
  const name = String(req.body && req.body.name || '').trim().slice(0, 20);
  if (!name) return res.status(400).json({ ok: false, error: 'name is required' });
  const givenToken = req.body && req.body.token;

  let player = agentByName(room, name);
  if (player) {
    if (player.agentToken) {
      if (givenToken !== player.agentToken) {
        return res.status(403).json({ ok: false, error: 'That name is taken in this room (agent token mismatch).' });
      }
      // correct token — rejoin
    } else if (player.connected) {
      return res.status(403).json({ ok: false, error: 'That name is taken in this room.' });
    }
    player.agent = true;
    player.connected = true;
    player.agentToken = newToken();
  } else {
    player = game.addPlayer(room, name);
    player.agent = true;
    player.connected = true;
    player.agentToken = newToken();
  }
  emit.broadcastRoom(room);
  res.json({ ok: true, code: room.code, playerId: player.id, token: player.agentToken, ...payload(room, player) });
});

router.post('/leave', (req, res) => {
  const room = findRoom(req.body && req.body.code);
  if (!room) return res.status(404).json({ ok: false, error: 'Room not found.' });
  const a = auth(room, req.body && req.body.playerId, req.body && req.body.token);
  if (a.error) return res.status(a.status).json({ ok: false, error: a.error });
  game.removePlayer(room, a.player.id);
  if (!room.players.size) game.rooms.delete(room.code);
  else emit.broadcastRoom(room);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- read

router.get('/state', (req, res) => {
  const room = findRoom(req.query.code);
  if (!room) return res.status(404).json({ ok: false, error: 'Room not found.' });
  const a = auth(room, req.query.playerId, req.query.token);
  if (a.error) return res.status(a.status).json({ ok: false, error: a.error });
  res.json(payload(room, a.player));
});

router.get('/wait', (req, res) => {
  const room = findRoom(req.query.code);
  if (!room) return res.status(404).json({ ok: false, error: 'Room not found.' });
  const a = auth(room, req.query.playerId, req.query.token);
  if (a.error) return res.status(a.status).json({ ok: false, error: a.error });
  const since = String(req.query.version || '');
  const t0 = Date.now();
  const timer = setInterval(() => {
    const changed = version(room) !== since;
    if (changed || Date.now() - t0 > WAIT_MAX) {
      clearInterval(timer);
      res.json(payload(room, a.player));
    }
  }, VERSION_TICK);
  req.on('close', () => clearInterval(timer));
});

// ---------------------------------------------------------------- actions

router.post('/start', (req, res) => {
  const room = findRoom(req.body && req.body.code);
  if (!room) return res.status(404).json({ ok: false, error: 'Room not found.' });
  const a = auth(room, req.body.playerId, req.body.token);
  if (a.error) return res.status(a.status).json({ ok: false, error: a.error });
  if (room.hostId !== a.player.id) return res.status(403).json({ ok: false, error: 'Only the host can start.' });
  if (room.players.size < 3) return res.status(400).json({ ok: false, error: 'Need at least 3 players.' });
  game.startGame(room, req.body.settings);
  emit.broadcastRoom(room);
  res.json(payload(room, a.player));
});

router.post('/settings', (req, res) => {
  const room = findRoom(req.body && req.body.code);
  if (!room) return res.status(404).json({ ok: false, error: 'Room not found.' });
  const a = auth(room, req.body.playerId, req.body.token);
  if (a.error) return res.status(a.status).json({ ok: false, error: a.error });
  if (room.hostId !== a.player.id) return res.status(403).json({ ok: false, error: 'Only the host can change settings.' });
  if (room.phase !== 'lobby') return res.status(400).json({ ok: false, error: 'Settings can only change in the lobby.' });
  const s = req.body.settings || {};
  if (Array.isArray(s.packs)) {
    const valid = game.getAvailablePacks().map(p => p.id);
    room.settings.packs = [...new Set(s.packs.map(Number).filter(n => valid.includes(n)))];
  }
  if (s.scoreToWin !== undefined) room.settings.scoreToWin = Math.max(1, Math.min(50, parseInt(s.scoreToWin, 10) || 5));
  if (s.handSize !== undefined) room.settings.handSize = Math.max(4, Math.min(20, parseInt(s.handSize, 10) || 10));
  if (s.revealSubmissions !== undefined) room.settings.revealSubmissions = !!s.revealSubmissions;
  emit.broadcastRoom(room);
  res.json(payload(room, a.player));
});

router.post('/submit', (req, res) => {
  const room = findRoom(req.body && req.body.code);
  if (!room) return res.status(404).json({ ok: false, error: 'Room not found.' });
  const a = auth(room, req.body.playerId, req.body.token);
  if (a.error) return res.status(a.status).json({ ok: false, error: a.error });
  const ok = game.submitPicks(room, a.player.id, req.body.picks);
  if (!ok) {
    return res.status(400).json({ ok: false, error: 'Invalid submission (wrong count, not in hand, or already played).' });
  }
  emit.broadcastRoom(room);
  res.json(payload(room, a.player));
});

router.post('/chooseWinner', (req, res) => {
  const room = findRoom(req.body && req.body.code);
  if (!room) return res.status(404).json({ ok: false, error: 'Room not found.' });
  const a = auth(room, req.body.playerId, req.body.token);
  if (a.error) return res.status(a.status).json({ ok: false, error: a.error });
  const ok = game.chooseWinner(room, a.player.id, req.body.submissionId);
  if (!ok) return res.status(400).json({ ok: false, error: 'Could not pick that (not your call or bad id).' });
  emit.broadcastRoom(room);
  res.json(payload(room, a.player));
});

router.post('/nextRound', (req, res) => {
  const room = findRoom(req.body && req.body.code);
  if (!room) return res.status(404).json({ ok: false, error: 'Room not found.' });
  const a = auth(room, req.body.playerId, req.body.token);
  if (a.error) return res.status(a.status).json({ ok: false, error: a.error });
  if (room.hostId !== a.player.id) return res.status(403).json({ ok: false, error: 'Only the host can continue.' });
  const ok = game.nextRound(room);
  if (!ok) return res.status(400).json({ ok: false, error: 'Cannot advance right now.' });
  emit.broadcastRoom(room);
  res.json(payload(room, a.player));
});

function hostAction(path, fn, failMsg) {
  router.post(path, (req, res) => {
    const room = findRoom(req.body && req.body.code);
    if (!room) return res.status(404).json({ ok: false, error: 'Room not found.' });
    const a = auth(room, req.body.playerId, req.body.token);
    if (a.error) return res.status(a.status).json({ ok: false, error: a.error });
    if (room.hostId !== a.player.id) return res.status(403).json({ ok: false, error: 'Only the host can do that.' });
    if (!fn(room)) return res.status(400).json({ ok: false, error: failMsg });
    emit.broadcastRoom(room);
    res.json(payload(room, a.player));
  });
}
hostAction('/skipWaiting', game.skipWaiting, 'Nothing on the table yet (or not in the playing phase).');
hostAction('/skipRound', game.skipRound, 'No round in progress to skip.');
hostAction('/playAgain', game.playAgain, 'Not at game over, or fewer than 3 players seated.');

router.post('/backToLobby', (req, res) => {
  const room = findRoom(req.body && req.body.code);
  if (!room) return res.status(404).json({ ok: false, error: 'Room not found.' });
  const a = auth(room, req.body.playerId, req.body.token);
  if (a.error) return res.status(a.status).json({ ok: false, error: a.error });
  if (room.hostId !== a.player.id) return res.status(403).json({ ok: false, error: 'Only the host can do that.' });
  room.phase = 'lobby';
  room.black = null;
  room.roundResult = null;
  for (const p of room.players.values()) { p.hand = []; p.submitted = false; }
  emit.broadcastRoom(room);
  res.json(payload(room, a.player));
});

module.exports = router;
