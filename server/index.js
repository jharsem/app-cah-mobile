/**
 * CAH Mobile — server entry.
 * Express (static client + REST bits) + Socket.IO (real-time game).
 */
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const game = require('./game');
const emit = require('./emit');
const agentApi = require('./agent-api');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true },
  pingInterval: 10000,
  pingTimeout: 20000,
});
emit.setIo(io);
app.use(express.json());
app.use('/api/agent', agentApi);

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';

app.use(express.static(path.join(__dirname, '..', 'public')));

// Small REST helper so clients can prefetch pack catalog (big payload, cached by browser)
const catalogCache = {};
app.get('/api/packs', (req, res) => {
  const body = {
    groups: game.getGroupLabels(),
    packs: game.getAvailablePacks(),
  };
  res.set('Cache-Control', 'public, max-age=86400');
  res.json(body);
});

// --- socket wiring -----------------------------------------------------

/**
 * socket.data: { roomId, playerId }
 * On disconnect we keep the player in the room (connected=false) so they can
 * rejoin with the same name/code — crucial for flaky mobile connections.
 */
io.on('connection', (socket) => {
  socket.data.roomCode = null;
  socket.data.playerId = null;

  function roomAndPlayer() {
    const room = game.getRoom(socket.data.roomCode);
    if (!room) return {};
    const player = room.players.get(socket.data.playerId);
    return { room, player };
  }

  function broadcast(room) {
    emit.broadcastRoom(room);
  }

  function joinSocketRoom(room, player) {
    socket.data.roomCode = room.code;
    socket.data.playerId = player ? player.id : null;
    socket.join(room.code);
    if (player) {
      player.connected = true;
      player.socketId = socket.id;
    }
  }

  function sendState() {
    const { room, player } = roomAndPlayer();
    if (room) socket.emit('state', game.stateFor(room, player));
  }

  socket.on('createRoom', ({ name } = {}, ack) => {
    try {
      name = String(name || '').trim().slice(0, 20);
      if (!name) return ack && ack({ error: 'Please enter a name.' });
      const room = game.createRoom(name);
      const player = game.addPlayer(room, name);
      player.socketId = socket.id;
      player.connected = true;
      room.hostId = player.id;
      joinSocketRoom(room, player);
      ack && ack({ ok: true, code: room.code });
      sendState();
    } catch (e) {
      ack && ack({ error: 'Could not create room.' });
    }
  });

  socket.on('joinRoom', ({ code, name } = {}, ack) => {
    try {
      code = String(code || '').trim().toUpperCase().slice(0, 6);
      name = String(name || '').trim().slice(0, 20);
      const room = game.getRoom(code);
      if (!room) return ack && ack({ error: 'Room not found. Check the code.' });
      if (!name) return ack && ack({ error: 'Please enter a name.' });

      const existing = [...room.players.values()].find(p => p.name.toLowerCase() === name.toLowerCase());
      if (existing && existing.connected) {
        return ack && ack({ error: 'That name is already taken in this room.' });
      }
      const player = game.addPlayer(room, name);
      joinSocketRoom(room, player);
      ack && ack({ ok: true, code: room.code });
      broadcast(room);
    } catch (e) {
      ack && ack({ error: 'Could not join room.' });
    }
  });

  socket.on('updateSettings', ({ packs, scoreToWin, handSize, revealSubmissions } = {}, ack) => {
    const { room, player } = roomAndPlayer();
    if (!room || !player || room.hostId !== player.id) return ack && ack({ error: 'Only the host can change settings.' });
    if (room.phase !== 'lobby') return ack && ack({ error: 'Settings can only change in the lobby.' });
    if (Array.isArray(packs)) {
      room.settings.packs = [...new Set(packs.map(Number).filter(n => game.getAvailablePacks().some(p => p.id === n)))];
    }
    if (scoreToWin !== undefined) room.settings.scoreToWin = Math.max(1, Math.min(50, parseInt(scoreToWin, 10) || 5));
    if (handSize !== undefined) room.settings.handSize = Math.max(4, Math.min(20, parseInt(handSize, 10) || 10));
    if (revealSubmissions !== undefined) room.settings.revealSubmissions = !!revealSubmissions;
    ack && ack({ ok: true });
    broadcast(room);
  });

  socket.on('startGame', (data, ack) => {
    const { room, player } = roomAndPlayer();
    if (!room || !player || room.hostId !== player.id) return ack && ack({ error: 'Only the host can start.' });
    if (room.players.size < 3) return ack && ack({ error: 'You need at least 3 players.' });
    game.startGame(room, data && data.settings);
    ack && ack({ ok: true });
    broadcast(room);
  });

  socket.on('submit', ({ picks } = {}, ack) => {
    const { room, player } = roomAndPlayer();
    if (!room || !player) return ack && ack({ error: 'Not in a room.' });
    const ok = game.submitPicks(room, player.id, picks);
    if (!ok) return ack && ack({ error: 'Invalid submission.' });
    ack && ack({ ok: true });
    broadcast(room);
  });

  socket.on('chooseWinner', ({ submissionId } = {}, ack) => {
    const { room, player } = roomAndPlayer();
    if (!room || !player) return ack && ack({ error: 'Not in a room.' });
    const ok = game.chooseWinner(room, player.id, submissionId);
    if (!ok) return ack && ack({ error: 'Could not pick that.' });
    ack && ack({ ok: true });
    broadcast(room);
  });

  function hostAction(name, fn) {
    socket.on(name, (data, ack) => {
      const { room, player } = roomAndPlayer();
      if (!room || !player || room.hostId !== player.id) return ack && ack({ error: 'Only the host can do that.' });
      const err = fn(room, player, data || {});
      if (err) return ack && ack({ error: err });
      ack && ack({ ok: true });
      broadcast(room);
    });
  }

  hostAction('skipWaiting', (room) => game.skipWaiting(room) ? null : 'Nothing on the table yet.');
  hostAction('skipRound', (room) => game.skipRound(room) ? null : 'No round to skip.');
  hostAction('playAgain', (room) => game.playAgain(room) ? null : 'Need at least 3 players for a rematch.');
  hostAction('kickPlayer', (room, host, { playerId }) => {
    const target = room.players.get(String(playerId || ''));
    if (!target) return 'Player not found.';
    if (target.id === host.id) return 'You cannot kick yourself.';
    if (target.socketId) {
      const s = io.sockets.sockets.get(target.socketId);
      if (s) {
        s.emit('kicked');
        s.leave(room.code);
        s.data.roomCode = null;
        s.data.playerId = null;
      }
    }
    game.removePlayer(room, target.id);
    if (room.players.size < 3 && room.phase !== 'lobby' && room.phase !== 'gameover') room.phase = 'lobby';
    return null;
  });

  socket.on('nextRound', (data, ack) => {
    const { room, player } = roomAndPlayer();
    if (!room || !player || room.hostId !== player.id) return ack && ack({ error: 'Only the host can continue.' });
    const ok = game.nextRound(room);
    if (!ok) return ack && ack({ error: 'Cannot advance.' });
    ack && ack({ ok: true });
    broadcast(room);
  });

  socket.on('backToLobby', (data, ack) => {
    const { room, player } = roomAndPlayer();
    if (!room || !player || room.hostId !== player.id) return ack && ack({ error: 'Only the host can do that.' });
    room.phase = 'lobby';
    room.black = null;
    room.roundResult = null;
    for (const p of room.players.values()) { p.hand = []; p.submitted = false; }
    ack && ack({ ok: true });
    broadcast(room);
  });

  socket.on('leaveRoom', (data, ack) => {
    const { room, player } = roomAndPlayer();
    if (room && player) {
      if (room.phase === 'playing' || room.phase === 'judging') {
        // dropping a player mid-round ends the round back to lobby to keep things simple
        game.removePlayer(room, player.id);
        if (room.players.size < 3 && room.phase !== 'lobby') {
          room.phase = 'lobby';
        }
      } else {
        game.removePlayer(room, player.id);
      }
      socket.leave(room.code);
      socket.data.roomCode = null;
      socket.data.playerId = null;
      broadcast(room);
      if (!room.players.size) game.rooms.delete(room.code);
    }
    ack && ack({ ok: true });
  });

  socket.on('disconnect', () => {
    const { room, player } = roomAndPlayer();
    if (room && player) {
      player.connected = false;
      player.socketId = null;
      broadcast(room);
      // Reap room much later if empty+disconnected (cleanup sweep below)
    }
  });
});

// Reap stale rooms (no connected players for 6 hours)
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of game.rooms) {
    const anyConnected = [...room.players.values()].some(p => p.connected);
    if (!anyConnected && now - room.createdAt > 6 * 3600e3) game.rooms.delete(code);
  }
}, 10 * 60e3);

server.listen(PORT, HOST, () => {
  console.log(`\n  CAH Mobile running`);
  console.log(`  Local:   http://localhost:${PORT}`);
  console.log(`  On LAN:  share http://<this-machine-ip>:${PORT} with players in the room\n`);
});
