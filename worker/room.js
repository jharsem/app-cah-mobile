/**
 * One Durable Object per room. Holds the game in memory, persists it to the object's
 * storage after every change, and owns the room's WebSockets via the hibernation API
 * (so idle rooms cost nothing while players keep their connections).
 */
import game from '../server/game.js';
import { handleEvent, handleClose } from '../server/protocol.js';
import { handleAgent, createHost } from '../server/agent-routes.js';

const IDLE_TTL = 6 * 3600e3;     // delete a room nobody has touched for 6 h, open sockets or not
const EMPTY_TTL = 10 * 60e3;     // delete a room that was created but never joined after 10 min
const REAP_EVERY = 3600e3;
const MAX_SOCKETS = 48;          // players (max 20) with a tab or two each, plus table screens
const MAX_MESSAGE = 2048;        // the longest real message is a few picked cards

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export class RoomDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.room = null;
    this.savedDeckGen = -1;
    // Keep-alive pings are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(() => this.load());
  }

  // ---------------------------------------------------------------- persistence

  async load() {
    const meta = await this.ctx.storage.get('meta');
    if (!meta) return;
    const decks = await this.ctx.storage.get('decks');
    this.room = game.deserialize(meta, decks && {
      white: Array.from(decks.white), black: Array.from(decks.black), discard: Array.from(decks.discard),
    });
    this.savedDeckGen = this.room.deckGen;
    // Sockets survive hibernation; the in-memory "connected" flags don't. Rebuild them.
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      const p = att && att.playerId && this.room.players.get(att.playerId);
      if (p) p.connected = true;
    }
  }

  async save() {
    if (!this.room) return;
    this.room.lastActivity = Date.now();
    const { meta, decks, deckGen } = game.serialize(this.room);
    const puts = { meta };
    if (deckGen !== this.savedDeckGen) {
      // Typed arrays: ~60 KB for every pack selected, well under the per-key limit.
      puts.decks = { white: Uint16Array.from(decks.white), black: Uint16Array.from(decks.black), discard: Uint16Array.from(decks.discard) };
      this.savedDeckGen = deckGen;
    }
    await this.ctx.storage.put(puts);
  }

  async destroy() {
    this.room = null;
    this.savedDeckGen = -1;
    for (const ws of this.ctx.getWebSockets()) { try { ws.close(1000, 'room closed'); } catch (e) { /* already gone */ } }
    await this.ctx.storage.deleteAll();
  }

  async alarm() {
    if (!this.room) return;
    const quietFor = Date.now() - this.room.lastActivity;
    const anyAgent = [...this.room.players.values()].some(p => p.agent && game.isPresent(p));
    if (!this.room.players.size && quietFor > EMPTY_TTL) return this.destroy();
    if (quietFor > IDLE_TTL && !anyAgent) return this.destroy();
    await this.ctx.storage.setAlarm(Date.now() + (this.room.players.size ? REAP_EVERY : EMPTY_TTL));
  }

  // ---------------------------------------------------------------- transport context

  socketsFor(playerId) {
    return this.ctx.getWebSockets().filter(ws => { const a = ws.deserializeAttachment(); return a && a.playerId === playerId; });
  }

  transportCtx() {
    const self = this;
    return {
      get room() { return self.room; },
      broadcast() {
        let publicState = null;
        for (const ws of self.ctx.getWebSockets()) {
          const att = ws.deserializeAttachment() || {};
          try {
            if (att.spectator) {
              publicState = publicState || JSON.stringify({ ev: 'state', data: game.stateFor(self.room, null) });
              ws.send(publicState);
              continue;
            }
            const p = att.playerId && self.room.players.get(att.playerId);
            if (p) ws.send(JSON.stringify({ ev: 'state', data: game.stateFor(self.room, p) }));
          } catch (e) { /* closing */ }
        }
      },
      sendTo(playerId, msg) { for (const ws of self.socketsFor(playerId)) { try { ws.send(JSON.stringify(msg)); } catch (e) { /* closing */ } } },
      disconnect(playerId) {
        for (const ws of self.socketsFor(playerId)) { ws.serializeAttachment({ playerId: null }); try { ws.close(1000, 'replaced'); } catch (e) { /* closing */ } }
      },
      attach(conn, player) { conn.playerId = player.id; conn.ws.serializeAttachment({ playerId: player.id }); },
      attachSpectator(conn) { conn.playerId = null; conn.spectator = true; conn.ws.serializeAttachment({ spectator: true }); },
      onRoomEmpty() { self.emptied = true; },
    };
  }

  async afterChange() {
    if (this.emptied) { this.emptied = false; return this.destroy(); }
    await this.save();
  }

  // ---------------------------------------------------------------- HTTP

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/exists') return this.room ? json(200, { ok: true }) : json(404, { ok: false });

    if (path === '/create') {
      if (this.room) return json(409, { ok: false, error: 'Room code already in use.' });
      const { code } = await request.json();
      this.room = game.newRoom(code);
      await this.save();
      await this.ctx.storage.setAlarm(Date.now() + EMPTY_TTL + 1000);
      return json(200, { ok: true, code });
    }

    if (path === '/ws') {
      if (!this.room) return new Response('Room not found', { status: 404 });
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
      if (this.ctx.getWebSockets().length >= MAX_SOCKETS) return new Response('Room is busy', { status: 503 });
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ playerId: null });
      return new Response(null, { status: 101, webSocket: client });
    }

    if (path.startsWith('/api/agent/')) {
      const action = path.slice('/api/agent'.length);
      const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
      const query = Object.fromEntries(url.searchParams);
      let out;
      if (action === '/create') {
        if (this.room) return json(409, { ok: false, error: 'Room code already in use.' });
        this.room = game.newRoom(body.code);
        await this.ctx.storage.setAlarm(Date.now() + REAP_EVERY);
        out = createHost(this.transportCtx(), body.name);
        if (out.status !== 200) { this.room = null; return json(out.status, out.body); }
      } else {
        if (!this.room) return json(404, { ok: false, error: 'Room not found.' });
        out = await handleAgent(this.transportCtx(), action, { query, body });
      }
      await this.afterChange();
      return json(out.status, out.body);
    }

    return json(404, { ok: false, error: 'Not found' });
  }

  // ---------------------------------------------------------------- WebSocket (hibernation API)

  async webSocketMessage(ws, raw) {
    if (!this.room) { ws.close(1000, 'room closed'); return; }
    if (typeof raw !== 'string') return;
    if (raw.length > MAX_MESSAGE) { ws.close(1009, 'message too large'); return; }
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const att = ws.deserializeAttachment() || {};
    const conn = { ws, playerId: att.playerId || null, spectator: !!att.spectator };
    const res = handleEvent(this.transportCtx(), conn, msg.ev, msg.data);
    if (!conn.spectator && conn.playerId !== att.playerId) ws.serializeAttachment({ playerId: conn.playerId });
    const ackId = typeof msg.id === 'number' || (typeof msg.id === 'string' && msg.id.length <= 64) ? msg.id : null;
    if (ackId) { try { ws.send(JSON.stringify({ ack: ackId, res })); } catch (e) { /* closing */ } }
    if (res && res.error) return; // a refused event changed nothing, so there is nothing to write
    await this.afterChange();
  }

  async webSocketClose(ws) {
    if (!this.room) return;
    const att = ws.deserializeAttachment() || {};
    if (att.playerId && this.socketsFor(att.playerId).length <= 1) {
      handleClose(this.transportCtx(), { ws, playerId: att.playerId });
      await this.save();
    }
  }

  async webSocketError(ws) { return this.webSocketClose(ws); }
}
