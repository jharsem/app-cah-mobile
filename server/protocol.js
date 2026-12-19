/**
 * WebSocket event handling shared by the Node server and the Cloudflare Durable Object.
 *
 * Wire format (JSON):
 *   client → server  { id, ev, data }
 *   server → client  { ack: id, res }        reply to a request
 *                    { ev, data }            push (ev = 'state' | 'kicked')
 *
 * The host platform supplies a `ctx`:
 *   room                     the game room this connection belongs to
 *   broadcast()              send a personalized state to every attached human connection
 *   sendTo(playerId, msg)    push a message to that player's connection(s)
 *   disconnect(playerId)     close that player's connection(s)
 *   attach(conn, player)     bind a connection to a player (persist across hibernation if needed)
 *   attachSpectator(conn)    mark a connection as a TV/spectator (gets the public state)
 *   onRoomEmpty()            last player left; the host may discard the room
 *
 * A `conn` carries `playerId` (null until joinRoom succeeds) or `spectator: true`.
 */
const game = require('./game');

function hostOnly(ctx, conn, { orHostAway = false } = {}) {
  const player = ctx.room.players.get(conn.playerId);
  if (!player) return { error: 'Not in a room.' };
  if (ctx.room.hostId !== player.id) {
    if (!orHostAway || !game.canActAsHost(ctx.room, player.id)) return { error: 'Only the host can do that.' };
  }
  return { player };
}

const handlers = {
  /**
   * Take a seat. A new name gets a new seat and a secret seat token; coming back to an existing seat
   * (reconnect, page reload, phone that switched networks) needs that token. The name alone never
   * hands a seat over.
   */
  joinRoom(ctx, conn, { name, token } = {}) {
    const room = ctx.room;
    name = game.cleanName(name);
    if (!name) return { error: 'Please enter a name.' };
    if (conn.spectator) return { error: 'This screen is watching the table. Reload to join as a player.' };
    const current = conn.playerId ? room.players.get(conn.playerId) : null;
    let player = game.playerByName(room, name);
    if (current && player !== current) return { error: 'You are already in this room.' };
    if (player && player !== current) {
      if (player.agentToken) return { error: 'That name is taken by an agent in this room.' };
      if (!game.safeEqual(token, player.seatToken)) return { error: 'That name is taken in this room. Pick another name.' };
      if (player.connected) ctx.disconnect(player.id);
    }
    if (!player) {
      if (room.players.size >= game.MAX_PLAYERS) return { error: 'This room is full.' };
      player = game.addPlayer(room, name);
    }
    player.connected = true;
    // no host, or a bot holding the role while a human is here: the human takes it
    const host = room.hostId && room.players.get(room.hostId);
    if (!host || host.agent) room.hostId = player.id;
    ctx.attach(conn, player);
    ctx.broadcast();
    return { ok: true, code: room.code, playerId: player.id, token: player.seatToken };
  },

  /** TV mode: watch the table without a seat. Gets the public view only (no hands). */
  spectate(ctx, conn) {
    if (conn.playerId) return { error: 'You are already seated in this room.' };
    ctx.attachSpectator(conn);
    try { conn.ws.send(JSON.stringify({ ev: 'state', data: game.stateFor(ctx.room, null) })); } catch (e) { /* closing */ }
    return { ok: true, code: ctx.room.code };
  },

  updateSettings(ctx, conn, data) {
    const h = hostOnly(ctx, conn); if (h.error) return h;
    const err = game.updateSettings(ctx.room, data);
    if (err) return { error: err };
    ctx.broadcast();
    return { ok: true };
  },

  startGame(ctx, conn, data) {
    const h = hostOnly(ctx, conn); if (h.error) return h;
    if (ctx.room.players.size < 3) return { error: 'You need at least 3 players.' };
    game.startGame(ctx.room, data && data.settings);
    ctx.broadcast();
    return { ok: true };
  },

  submit(ctx, conn, { picks } = {}) {
    const player = ctx.room.players.get(conn.playerId);
    if (!player) return { error: 'Not in a room.' };
    if (!game.submitPicks(ctx.room, player.id, picks)) return { error: 'Invalid submission.' };
    ctx.broadcast();
    return { ok: true };
  },

  chooseWinner(ctx, conn, { submissionId } = {}) {
    const player = ctx.room.players.get(conn.playerId);
    if (!player) return { error: 'Not in a room.' };
    if (!game.chooseWinner(ctx.room, player.id, submissionId)) return { error: 'Could not pick that.' };
    ctx.broadcast();
    return { ok: true };
  },

  /** Czar flips a pile so the table and the TV can follow along. */
  revealPile(ctx, conn, { submissionId } = {}) {
    if (!game.revealPile(ctx.room, conn.playerId, submissionId)) return { error: 'Not your call.' };
    ctx.broadcast();
    return { ok: true };
  },

  vote(ctx, conn, { submissionId } = {}) {
    if (!game.castVote(ctx.room, conn.playerId, submissionId)) return { error: 'You cannot vote for that.' };
    ctx.broadcast();
    return { ok: true };
  },

  redrawHand(ctx, conn) {
    if (!game.redrawHand(ctx.room, conn.playerId)) return { error: 'You need a point to trade, and no card played yet.' };
    ctx.broadcast();
    return { ok: true };
  },

  /** Any client may say the timer ran out; the engine checks the deadline itself. */
  timeUp(ctx, conn) {
    if (!conn.spectator && !ctx.room.players.has(conn.playerId)) return { error: 'Not in a room.' };
    if (!game.timeUp(ctx.room)) return { ok: true, ignored: true };
    ctx.broadcast();
    return { ok: true };
  },

  skipWaiting(ctx, conn) {
    const h = hostOnly(ctx, conn); if (h.error) return h;
    if (!game.skipWaiting(ctx.room)) return { error: 'Nothing on the table yet.' };
    ctx.broadcast();
    return { ok: true };
  },

  skipRound(ctx, conn) {
    const h = hostOnly(ctx, conn); if (h.error) return h;
    if (!game.skipRound(ctx.room)) return { error: 'No round to skip.' };
    ctx.broadcast();
    return { ok: true };
  },

  playAgain(ctx, conn) {
    const h = hostOnly(ctx, conn, { orHostAway: true }); if (h.error) return h;
    if (!game.playAgain(ctx.room)) return { error: 'Need at least 3 players for a rematch.' };
    ctx.broadcast();
    return { ok: true };
  },

  kickPlayer(ctx, conn, { playerId } = {}) {
    const h = hostOnly(ctx, conn); if (h.error) return h;
    const room = ctx.room;
    const target = room.players.get(String(playerId || ''));
    if (!target) return { error: 'Player not found.' };
    if (target.id === h.player.id) return { error: 'You cannot kick yourself.' };
    ctx.sendTo(target.id, { ev: 'kicked' });
    ctx.disconnect(target.id);
    game.removePlayer(room, target.id);
    if (room.players.size < 3 && room.phase !== 'lobby' && room.phase !== 'gameover') room.phase = 'lobby';
    ctx.broadcast();
    return { ok: true };
  },

  nextRound(ctx, conn) {
    const h = hostOnly(ctx, conn, { orHostAway: true }); if (h.error) return h;
    if (!game.nextRound(ctx.room)) return { error: 'Cannot advance.' };
    ctx.broadcast();
    return { ok: true };
  },

  backToLobby(ctx, conn) {
    const h = hostOnly(ctx, conn, { orHostAway: true }); if (h.error) return h;
    game.backToLobby(ctx.room);
    ctx.broadcast();
    return { ok: true };
  },

  leaveRoom(ctx, conn) {
    const room = ctx.room;
    const player = room.players.get(conn.playerId);
    if (player) {
      game.removePlayer(room, player.id);
      if (room.players.size < 3 && (room.phase === 'playing' || room.phase === 'judging')) room.phase = 'lobby';
      conn.playerId = null;
      if (!room.players.size) ctx.onRoomEmpty();
      else ctx.broadcast();
    }
    return { ok: true };
  },
};

// No prototype: the lookup must only ever find the events above, never Object.prototype members like "constructor".
const HANDLERS = Object.assign(Object.create(null), handlers);

/** Handle one client request. Always returns a result object for the ack. */
function handleEvent(ctx, conn, ev, data) {
  const fn = typeof ev === 'string' && Object.prototype.hasOwnProperty.call(HANDLERS, ev) ? HANDLERS[ev] : null;
  if (typeof fn !== 'function') return { error: 'Unknown event.' };
  if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
  try {
    return fn(ctx, conn, data) || { ok: true };
  } catch (e) {
    console.error('handler error', ev, e);
    return { error: 'Something went wrong.' };
  }
}

/** A connection dropped (network, tab closed). The player keeps their seat for a rejoin. */
function handleClose(ctx, conn) {
  const player = conn.playerId && ctx.room.players.get(conn.playerId);
  if (!player) return;
  player.connected = false;
  ctx.broadcast();
}

module.exports = { handleEvent, handleClose, EVENTS: Object.keys(HANDLERS) };
