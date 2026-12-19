/**
 * Agent HTTP API shared by the Node server and the Cloudflare Durable Object.
 *
 * Each route is (ctx, req) → { status, body } where
 *   ctx: { room, broadcast(), onRoomEmpty() }
 *   req: { query, body }        parsed query string and JSON body
 *
 * Room creation is host-specific (Node registers in a map, the Worker picks a Durable Object),
 * so hosts create the room first and then call createHost() to seat the creating agent.
 */
const game = require('./game');
const { randomHex } = require('./rand');

const VERSION_TICK = 250;   // ms between version checks while long-polling
const WAIT_MAX = 25000;     // long-poll ceiling

const newToken = () => 'agt_' + randomHex(12);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function version(room) {
  return [
    room.round,
    room.phase,
    room.submissions.length,
    [...room.players.values()].filter(p => game.isPresent(p)).length,
    room.hostId,
    [...room.players.values()].map(p => p.score).join('.'),
    Object.keys(room.votes || {}).length,
    (room.revealed || []).length,
  ].join('|');
}

function payload(room, player) {
  return { ok: true, version: version(room), state: game.stateFor(room, player) };
}

function auth(room, playerId, token) {
  const player = room.players.get(String(playerId || ''));
  if (!player) return { error: 'You are not in that room.', status: 404 };
  // This API is for agent seats only: a browser player's id is public, so without a token check it would be a skeleton key.
  if (!player.agentToken || !game.safeEqual(token, player.agentToken)) {
    return { error: 'Bad token — rejoin to get a new one.', status: 403 };
  }
  if (player.agent) player.lastSeen = Date.now();
  return { player };
}

function seatAgent(player) {
  player.agent = true;
  player.connected = true;
  player.lastSeen = Date.now();
  player.agentToken = newToken();
}

/** Seat the agent that just created this (empty) room as its host. */
function createHost(ctx, name) {
  const room = ctx.room;
  name = game.cleanName(name);
  if (!name) return { status: 400, body: { ok: false, error: 'name is required' } };
  const player = game.addPlayer(room, name);
  room.hostId = player.id;
  seatAgent(player);
  return { status: 200, body: { ok: true, code: room.code, playerId: player.id, token: player.agentToken, ...payload(room, player) } };
}

const fail = (status, error) => ({ status, body: { ok: false, error } });

/** Wraps a route so the common auth dance happens once. */
function authed(fn, { host = false, orHostAway = false } = {}) {
  return async (ctx, req) => {
    const params = { ...req.query, ...req.body };
    const a = auth(ctx.room, params.playerId, params.token);
    if (a.error) return fail(a.status, a.error);
    if (host && ctx.room.hostId !== a.player.id) {
      if (!orHostAway || !game.canActAsHost(ctx.room, a.player.id)) return fail(403, 'Only the host can do that.');
    }
    return fn(ctx, req, a.player);
  };
}

const routes = {
  '/join': async (ctx, { body }) => {
    const room = ctx.room;
    const name = game.cleanName(body.name);
    if (!name) return fail(400, 'name is required');
    let player = game.playerByName(room, name);
    if (player) {
      // an agent may come back to its own seat with its token; a browser player's seat is never handed over by name
      if (!player.agentToken || !game.safeEqual(body.token, player.agentToken)) return fail(403, 'That name is taken in this room.');
    } else {
      if (room.players.size >= game.MAX_PLAYERS) return fail(403, 'This room is full.');
      player = game.addPlayer(room, name);
      if (!room.hostId) room.hostId = player.id;
    }
    seatAgent(player);
    ctx.broadcast();
    return { status: 200, body: { ok: true, code: room.code, playerId: player.id, token: player.agentToken, ...payload(room, player) } };
  },

  '/leave': authed(async (ctx, req, player) => {
    game.removePlayer(ctx.room, player.id);
    if (!ctx.room.players.size) ctx.onRoomEmpty(); else ctx.broadcast();
    return { status: 200, body: { ok: true } };
  }),

  '/state': authed(async (ctx, req, player) => ({ status: 200, body: payload(ctx.room, player) })),

  '/wait': authed(async (ctx, { query }, player) => {
    const since = String(query.version || '');
    const t0 = Date.now();
    while (version(ctx.room) === since && Date.now() - t0 < WAIT_MAX) await sleep(VERSION_TICK);
    return { status: 200, body: payload(ctx.room, player) };
  }),

  '/start': authed(async (ctx, { body }, player) => {
    if (ctx.room.players.size < 3) return fail(400, 'Need at least 3 players.');
    game.startGame(ctx.room, body.settings);
    ctx.broadcast();
    return { status: 200, body: payload(ctx.room, player) };
  }, { host: true }),

  '/settings': authed(async (ctx, { body }, player) => {
    const err = game.updateSettings(ctx.room, body.settings);
    if (err) return fail(400, err);
    ctx.broadcast();
    return { status: 200, body: payload(ctx.room, player) };
  }, { host: true }),

  '/submit': authed(async (ctx, { body }, player) => {
    if (!game.submitPicks(ctx.room, player.id, body.picks)) {
      return fail(400, 'Invalid submission (wrong count, not in hand, or already played).');
    }
    ctx.broadcast();
    return { status: 200, body: payload(ctx.room, player) };
  }),

  '/chooseWinner': authed(async (ctx, { body }, player) => {
    if (!game.chooseWinner(ctx.room, player.id, body.submissionId)) return fail(400, 'Could not pick that (not your call or bad id).');
    ctx.broadcast();
    return { status: 200, body: payload(ctx.room, player) };
  }),

  '/vote': authed(async (ctx, { body }, player) => {
    if (!game.castVote(ctx.room, player.id, body.submissionId)) return fail(400, 'Cannot vote for that (not voting mode, not judging, or your own card).');
    ctx.broadcast();
    return { status: 200, body: payload(ctx.room, player) };
  }),

  '/revealPile': authed(async (ctx, { body }, player) => {
    if (!game.revealPile(ctx.room, player.id, body.submissionId)) return fail(400, 'Only the Czar can flip piles during judging.');
    ctx.broadcast();
    return { status: 200, body: payload(ctx.room, player) };
  }),

  '/redrawHand': authed(async (ctx, req, player) => {
    if (!game.redrawHand(ctx.room, player.id)) return fail(400, 'Need a point to trade and no card played yet this round.');
    ctx.broadcast();
    return { status: 200, body: payload(ctx.room, player) };
  }),

  '/timeUp': authed(async (ctx, req, player) => {
    if (game.timeUp(ctx.room)) ctx.broadcast();
    return { status: 200, body: payload(ctx.room, player) };
  }),

  '/skipWaiting': authed(async (ctx, req, player) => {
    if (!game.skipWaiting(ctx.room)) return fail(400, 'Nothing on the table yet (or not in the playing phase).');
    ctx.broadcast();
    return { status: 200, body: payload(ctx.room, player) };
  }, { host: true }),

  '/skipRound': authed(async (ctx, req, player) => {
    if (!game.skipRound(ctx.room)) return fail(400, 'No round in progress to skip.');
    ctx.broadcast();
    return { status: 200, body: payload(ctx.room, player) };
  }, { host: true }),

  '/playAgain': authed(async (ctx, req, player) => {
    if (!game.playAgain(ctx.room)) return fail(400, 'Not at game over, or fewer than 3 players seated.');
    ctx.broadcast();
    return { status: 200, body: payload(ctx.room, player) };
  }, { host: true, orHostAway: true }),

  '/nextRound': authed(async (ctx, req, player) => {
    if (!game.nextRound(ctx.room)) return fail(400, 'Cannot advance right now.');
    ctx.broadcast();
    return { status: 200, body: payload(ctx.room, player) };
  }, { host: true, orHostAway: true }),

  '/backToLobby': authed(async (ctx, req, player) => {
    game.backToLobby(ctx.room);
    ctx.broadcast();
    return { status: 200, body: payload(ctx.room, player) };
  }, { host: true, orHostAway: true }),
};

/** Dispatch a request whose path is relative to /api/agent (e.g. '/state'). */
async function handleAgent(ctx, path, req) {
  const route = typeof path === 'string' && Object.prototype.hasOwnProperty.call(routes, path) ? routes[path] : null;
  if (!route) return fail(404, 'Unknown endpoint.');
  return route(ctx, { query: req.query || {}, body: req.body || {} });
}

module.exports = { handleAgent, createHost, version, ROUTES: Object.keys(routes) };
