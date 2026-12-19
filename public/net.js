/**
 * Tiny WebSocket client with Socket.IO-style emit/ack + on(), so app.js reads the same
 * against the Node server and the Cloudflare Worker. Also loadable from Node for tests.
 *
 *   const socket = createSocket();              // browser: same origin
 *   const socket = createSocket('http://…');    // Node tests
 *   socket.emit('joinRoom', {code, name}, res => …)
 *   socket.on('state', s => …)
 *
 * Events with special handling: createRoom (POST /api/create then join), joinRoom (opens
 * the room socket), spectate (opens it as a TV), leaveRoom (closes it). 'kicked' from the
 * server stops reconnecting.
 */
(function (root) {
  function createSocket(base) {
    const origin = base || root.location.origin;
    const wsOrigin = origin.replace(/^http/, 'ws');
    const handlers = {};
    const pending = new Map();
    let ws = null, code = null, nextId = 1, wantOpen = false, openedOnce = false, backoff = 500;
    let queue = [], pingTimer = null;

    const fire = (ev, data) => (handlers[ev] || []).forEach(fn => fn(data));
    const failPending = (msg) => { for (const cb of pending.values()) cb({ error: msg }); pending.clear(); };

    function open() {
      ws = new WebSocket(`${wsOrigin}/ws?code=${encodeURIComponent(code)}`);
      ws.onopen = () => {
        openedOnce = true; backoff = 500;
        for (const raw of queue) ws.send(raw); queue = [];
        clearInterval(pingTimer);
        pingTimer = setInterval(() => { if (ws && ws.readyState === 1) ws.send('ping'); }, 20000);
        fire('connect');
      };
      ws.onmessage = (e) => {
        if (e.data === 'pong') return;
        let m; try { m = JSON.parse(e.data); } catch (err) { return; }
        if (m.ack) { const cb = pending.get(m.ack); pending.delete(m.ack); if (cb) cb(m.res); }
        else if (m.ev === 'kicked') { wantOpen = false; fire('kicked'); }
        else if (m.ev) fire(m.ev, m.data);
      };
      ws.onclose = () => {
        clearInterval(pingTimer);
        if (!openedOnce) { wantOpen = false; failPending('Room not found. Check the code.'); queue = []; return; }
        failPending('Connection lost.');
        fire('disconnect');
        if (wantOpen) { setTimeout(() => { if (wantOpen) open(); }, backoff); backoff = Math.min(backoff * 2, 8000); }
      };
      ws.onerror = () => { /* onclose follows */ };
    }

    function connect(c) {
      if (ws && code === c && ws.readyState <= 1) return;
      if (ws) { wantOpen = false; ws.onclose = null; ws.close(); }
      code = c; wantOpen = true; openedOnce = false;
      open();
    }

    function send(ev, data, ack) {
      const id = nextId++;
      if (ack) pending.set(id, ack);
      const raw = JSON.stringify({ id, ev, data });
      if (ws && ws.readyState === 1) ws.send(raw);
      else if (ws && ws.readyState === 0) queue.push(raw);
      else if (ack) { pending.delete(id); ack({ error: 'Not connected.' }); }
    }

    const api = {
      on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); },
      get connected() { return !!ws && ws.readyState === 1; },
      emit(ev, data, ack) {
        ack = ack || (() => {});
        data = data || {};
        if (ev === 'createRoom') {
          fetch(`${origin}/api/create`, { method: 'POST' }).then(r => r.json()).then(r => {
            if (!r.ok) return ack({ error: r.error || 'Could not create room.' });
            connect(r.code);
            send('joinRoom', { name: data.name }, res => ack(res.error ? res : { ok: true, code: r.code, playerId: res.playerId, token: res.token }));
          }).catch(() => ack({ error: 'Could not create room.' }));
          return;
        }
        if (ev === 'joinRoom') {
          const c = String(data.code || '').trim().toUpperCase();
          connect(c);
          send('joinRoom', { name: data.name, token: data.token }, res => {
            if (res.error && !(ws && ws.readyState === 1)) { /* socket already gone */ }
            ack(res);
          });
          return;
        }
        if (ev === 'spectate') {
          connect(String(data.code || '').trim().toUpperCase());
          send('spectate', {}, ack);
          return;
        }
        if (ev === 'leaveRoom') {
          send('leaveRoom', {}, res => { wantOpen = false; if (ws) ws.close(); ack(res); });
          return;
        }
        send(ev, data, ack);
      },
      close() { wantOpen = false; if (ws) ws.close(); },
    };
    return api;
  }
  root.createSocket = createSocket;
  if (typeof module !== 'undefined' && module.exports) module.exports = createSocket;
})(typeof window !== 'undefined' ? window : globalThis);
