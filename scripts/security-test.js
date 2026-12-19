/**
 * Security regression test for the engine, socket protocol and agent API (no server needed):
 * seat takeover by name, the "constructor" dispatch leak, the agent API acting for browser players.
 *   npm run security-test
 */
const assert = require('node:assert/strict');
const game = require('../server/game');
const { handleEvent, handleClose, EVENTS } = require('../server/protocol');
const { handleAgent, createHost } = require('../server/agent-routes');

function table() {
  const room = game.newRoom('TEST');
  const conns = [];
  const ctx = {
    room,
    closed: [],
    broadcast() {},
    sendTo() {},
    disconnect(playerId) { for (const c of conns) if (c.playerId === playerId) { c.playerId = null; ctx.closed.push(c); } },
    attach(conn, player) { conn.playerId = player.id; },
    attachSpectator(conn) { conn.playerId = null; conn.spectator = true; },
    onRoomEmpty() {},
  };
  const connect = () => { const c = { playerId: null, spectator: false, sent: [], ws: { send: (m) => c.sent.push(JSON.parse(m)) } }; conns.push(c); return c; };
  const join = (name, token) => { const c = connect(); return { c, res: handleEvent(ctx, c, 'joinRoom', { name, token }) }; };
  return { room, ctx, connect, join };
}
const call = (ctx, path, body = {}, query = {}) => handleAgent(ctx, path, { body, query });

const tests = {
  'join issues a secret token that no state view contains'() {
    const { room, join } = table();
    const { res } = join('Ann');
    assert.equal(res.ok, true);
    assert.match(res.token, /^[0-9a-f]{32}$/);
    const ann = room.players.get(res.playerId);
    for (const view of [game.stateFor(room, ann), game.stateFor(room, null)]) assert.ok(!JSON.stringify(view).includes(res.token));
  },
  'a fresh socket cannot take a seated name without the token'() {
    const { room, ctx, join } = table();
    const host = join('Hosty');
    join('P1'); join('P2');
    for (const token of [undefined, '', 'nope', host.res.playerId, 'x'.repeat(32), { length: 32 }, true]) {
      const thief = join('hosty', token);
      assert.match(thief.res.error, /taken/);
      assert.equal(thief.c.playerId, null);
      for (const ev of ['startGame', 'updateSettings', 'kickPlayer', 'skipRound']) assert.ok(handleEvent(ctx, thief.c, ev, { scoreToWin: 1 }).error, ev);
    }
    assert.equal(room.hostId, host.res.playerId);
    assert.equal(ctx.closed.length, 0, 'the real host was not bumped off');
    assert.equal(room.phase, 'lobby');
  },
  'the name stays locked while its owner is disconnected'() {
    const { ctx, join } = table();
    const host = join('Hosty');
    handleClose(ctx, host.c);
    assert.match(join('Hosty').res.error, /taken/);
  },
  'the owner gets back on with the token and replaces the old socket'() {
    const { room, ctx, join } = table();
    const host = join('Hosty');
    const back = join('Hosty', host.res.token);
    assert.equal(back.res.playerId, host.res.playerId);
    assert.deepEqual(ctx.closed, [host.c]);
    assert.equal(room.players.size, 1);
  },
  'a seat saved before tokens existed cannot be claimed with no token'() {
    const { room, join } = table();
    const host = join('Hosty');
    delete room.players.get(host.res.playerId).seatToken;
    assert.match(join('Hosty').res.error, /taken/);
    assert.match(join('Hosty', '').res.error, /taken/);
  },
  'one socket holds one seat; the table is capped; names are cleaned'() {
    const { room, ctx, join } = table();
    const a = join('Ann');
    assert.match(handleEvent(ctx, a.c, 'joinRoom', { name: 'Bob' }).error, /already/);
    assert.equal(handleEvent(ctx, a.c, 'joinRoom', { name: 'Ann' }).ok, true);
    for (let i = 1; i < game.MAX_PLAYERS; i++) assert.equal(join('P' + i).res.ok, true);
    assert.match(join('One too many').res.error, /full/);
    assert.equal(room.players.size, game.MAX_PLAYERS);
    assert.equal(game.cleanName('  A\u0000nn\u202e\n '), 'A nn');
    assert.equal(game.cleanName({ toString: () => 'x' }), '');
    assert.equal(game.cleanName('x'.repeat(50)).length, game.MAX_NAME);
  },
  'only real events run, never Object.prototype members'() {
    const { ctx, join } = table();
    const { c } = join('Ann');
    for (const ev of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'isPrototypeOf', '', null, 7, {}, ['joinRoom']]) {
      assert.deepEqual(handleEvent(ctx, c, ev, {}), { error: 'Unknown event.' });
    }
    assert.ok(EVENTS.includes('joinRoom') && !EVENTS.includes('constructor'));
    for (const data of [null, 'str', 5, [1, 2], true]) for (const ev of ['submit', 'vote', 'chooseWinner', 'kickPlayer']) assert.ok(handleEvent(ctx, c, ev, data).error, ev);
  },
  'strangers and spectators cannot drive the round or see hands'() {
    const { room, ctx, connect, join } = table();
    const a = join('Ann'); join('Bob'); join('Cy'); join('Dee');
    assert.equal(handleEvent(ctx, a.c, 'startGame', {}).ok, true);
    assert.equal(room.phase, 'playing');
    const stranger = connect();
    const tv = connect();
    assert.equal(handleEvent(ctx, tv, 'spectate', {}).ok, true);
    const view = tv.sent[0].data;
    assert.equal(view.you, null);
    const hands = [...room.players.values()].flatMap(p => p.hand);
    assert.ok(hands.length > 0);
    assert.ok(!hands.some(card => JSON.stringify(view).includes(JSON.stringify(card))), 'no hand card in the table view');
    assert.ok(handleEvent(ctx, stranger, 'timeUp', {}).error);
    for (const ev of ['submit', 'chooseWinner', 'revealPile', 'vote', 'redrawHand', 'skipRound', 'skipWaiting', 'nextRound', 'backToLobby', 'kickPlayer', 'playAgain']) {
      assert.ok(handleEvent(ctx, stranger, ev, { picks: [hands[0]] }).error, 'stranger ' + ev);
      assert.ok(handleEvent(ctx, tv, ev, { picks: [hands[0]] }).error, 'tv ' + ev);
    }
    assert.equal(room.phase, 'playing');
    assert.ok(handleEvent(ctx, tv, 'joinRoom', { name: 'Eve' }).error);
    assert.ok(handleEvent(ctx, a.c, 'spectate', {}).error);
  },
  async 'the agent API cannot act for a browser player or take their seat'() {
    const { room, ctx, join } = table();
    const a = join('Ann'); join('Bob'); join('Cy');
    const id = a.res.playerId;
    for (const token of [undefined, '', 'undefined', a.res.token]) {
      for (const path of ['/state', '/start', '/leave', '/skipRound']) assert.equal((await call(ctx, path, { playerId: id, token }, { playerId: id, token })).status, 403, path);
    }
    assert.ok(room.players.has(id));
    assert.equal(room.phase, 'lobby');
    assert.equal((await call(ctx, '/join', { name: 'Ann' })).status, 403);
    handleClose(ctx, a.c);
    assert.equal((await call(ctx, '/join', { name: 'ann' })).status, 403);
    assert.equal((await call(ctx, '/join', { name: 'Ann', token: a.res.token })).status, 403);
  },
  async 'agents still work with their own token'() {
    const { ctx } = table();
    const host = createHost(ctx, 'HostBot');
    assert.equal(host.status, 200);
    const bot = await call(ctx, '/join', { name: 'Bot' });
    assert.match(bot.body.token, /^agt_/);
    assert.equal((await call(ctx, '/state', {}, { playerId: bot.body.playerId, token: bot.body.token })).status, 200);
    assert.equal((await call(ctx, '/state', {}, { playerId: bot.body.playerId, token: host.body.token })).status, 403);
    assert.equal((await call(ctx, '/join', { name: 'Bot' })).status, 403);
    assert.equal((await call(ctx, '/join', { name: 'Bot', token: bot.body.token })).status, 200);
    assert.equal((await call(ctx, 'constructor')).status, 404);
    assert.equal((await call(ctx, '__proto__')).status, 404);
  },
};

(async () => {
  let failed = 0;
  for (const [name, fn] of Object.entries(tests)) {
    try { await fn(); console.log('✔', name); } catch (e) { failed++; console.error('✘', name, '\n ', e.message); }
  }
  console.log(failed ? `\n${failed} failed` : `\nall ${Object.keys(tests).length} passed`);
  process.exit(failed ? 1 : 0);
})();
