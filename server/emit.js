/**
 * Emit bridge — lets both transports (Socket.IO handlers and the Agent API)
 * push personalized states to connected human clients.
 */
let io = null;
const game = require('./game');

function setIo(instance) { io = instance; }

function broadcastRoom(room) {
  if (!io) return;
  for (const p of room.players.values()) {
    if (p.socketId) io.to(p.socketId).emit('state', game.stateFor(room, p));
  }
}

function sendToPlayer(room, player) {
  if (!io || !player.socketId) return;
  io.to(player.socketId).emit('state', game.stateFor(room, player));
}

module.exports = { setIo, broadcastRoom, sendToPlayer };
