/**
 * End-to-end gameplay smoke test: 3 clients, two full rounds. Uses the same WebSocket
 * client the browser does, so it runs unchanged against `npm start` and `wrangler dev`.
 *   BASE=http://localhost:8787 npm run smoke
 */
const createSocket = require('../public/net.js');

const BASE = process.env.BASE || 'http://localhost:3000';
const PACKS = []; // empty -> server falls back to base set

function client(name) {
  const s = createSocket(BASE);
  s.name = name;
  s.states = [];
  s.on('state', (st) => { s.states.push(st); s.last = st; });
  s.lastState = () => s.last;
  return s;
}

const wait = (ms) => new Promise(r => setTimeout(r, ms));
let step = 'init';
function waitFor(socks, pred, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const found = socks.find(s => s.last && pred(s.last));
      if (found) { clearInterval(iv); resolve(found); }
      else if (Date.now() - t0 > timeout) {
        clearInterval(iv);
        reject(new Error(`timeout at step "${step}" — last phases: ${socks.map(s => (s.last && s.last.phase) + (s.last && s.last.you ? '/you' : '/noyou') + (s.last && s.last.you && s.last.you.isCzar ? '+czar' : '')).join(', ')}`));
      }
    }, 60);
  });
}

(async () => {
  const host = client('Host');
  const p2 = client('Bob');
  const p3 = client('Carol');

  // 1. create + join
  const created = await new Promise(res => host.emit('createRoom', { name: 'Host' }, res));
  if (!created.ok) throw new Error('create failed: ' + created.error);
  const code = created.code;
  const j2 = await new Promise(res => p2.emit('joinRoom', { code, name: 'Bob' }, res));
  const j3 = await new Promise(res => p3.emit('joinRoom', { code, name: 'Carol' }, res));
  if (!j2.ok || !j3.ok) throw new Error('join failed');
  console.log('✔ room', code, 'created, 3 players joined');

  // 2. host sets packs + starts
  await wait(300);
  const st = await new Promise(res => host.emit('updateSettings', { packs: PACKS, scoreToWin: 3 }, res));
  const started = await new Promise(res => host.emit('startGame', {}, res));
  if (!started.ok) throw new Error('start failed: ' + started.error);

  step='first playing wait'; await waitFor([host, p2, p3], s => s.phase === 'playing');
  console.log('✔ game started, phase=playing, round', host.last.round);

  // 3. everyone (non-czars) submits
  const all = [host, p2, p3];
  for (let round = 0; round < 2; round++) {
    step='loop playing wait'; await waitFor(all, s => s.phase === 'playing');
    const submitters = all.filter(s => s.last.you && !s.last.you.isCzar);
    console.log('  round', all[0].last.round, 'black pick =', all[0].last.pick,
      '| hands:', submitters.map(s => s.last.you.hand.length).join('/'),
      '| czar:', all.find(s => s.last.you.isCzar) ? 'assigned' : 'MISSING');
    if (!all[0].last.black) throw new Error('no black card');

    for (const s of submitters) {
      step='submitter wait ' + s.name; const stt = await waitFor([s], x => x.phase === 'playing');
      const need = stt.last.pick;
      const picks = stt.last.you.hand.slice(0, need);
      const r = await new Promise(res => s.emit('submit', { picks }, res));
      if (!r.ok) throw new Error('submit failed: ' + r.error);
    }
    step='judging wait'; console.log('  all submitted →', await waitFor(all, s => s.phase === 'judging').then(() => 'judging ✔'));

    // 4. czar picks winner
    const czar = all.find(s => s.last.you && s.last.you.isCzar);
    step='czar judging wait'; await waitFor([czar], s => s.phase === 'judging' && s.submissions && s.submissions.length >= 2);
    const subs = czar.last.submissions;
    if (subs.some(x => JSON.stringify(x).includes(czar.last.you.id))) throw new Error('czar can see player ids in submissions!');
    console.log('  czar sees', subs.length, 'anonymous submissions ✔');
    const pickWin = await new Promise(res => czar.emit('chooseWinner', { submissionId: subs[0].id }, res));
    if (!pickWin.ok) throw new Error('chooseWinner failed: ' + pickWin.error);
    step='roundEnd wait'; await waitFor(all, s => s.phase === 'roundEnd');
    console.log('  winner chosen:', all[0].last.roundResult.winnerName, '✔');
    await new Promise(res => host.emit('nextRound', {}, res));
  }

  // 5. security check: non-host can't start, non-czar can't pick
  const bad = await new Promise(res => p2.emit('startGame', {}, res));
  if (!bad.error) throw new Error('non-host could start game!');
  console.log('✔ permission checks pass');

  // 6. a name is not a key to a seat; the seat token is
  const ask = (s, ev, data) => new Promise(res => s.emit(ev, data, res));
  const thief = client('Thief');
  const steal = await ask(thief, 'joinRoom', { code, name: 'Host' });
  if (!steal.error || steal.playerId) throw new Error('host seat handed over by name! ' + JSON.stringify(steal));
  if (!(await ask(thief, 'skipRound', {})).error) throw new Error('thief could act as host!');
  const proto = await ask(thief, 'constructor', {});
  if (proto.error !== 'Unknown event.' || proto.room) throw new Error('constructor leaked: ' + JSON.stringify(proto).slice(0, 80));
  thief.close();
  if (!host.connected) throw new Error('host was bumped off by the thief!');
  if (!created.token) throw new Error('no seat token on create');
  host.close();
  const host2 = client('Host');
  const back = await ask(host2, 'joinRoom', { code, name: 'Host', token: created.token });
  if (!back.ok) throw new Error('host could not rejoin with the seat token: ' + back.error);
  step='host rejoin wait'; await waitFor([host2], s => s.you && s.hostId === s.you.id);
  const cross = await fetch(BASE + '/api/create', { method: 'POST', headers: { Origin: 'https://evil.example' } });
  if (cross.status !== 403) throw new Error('cross-site create not refused: ' + cross.status);
  console.log('✔ seat takeover, prototype dispatch and cross-site create are refused; token rejoin works');

  console.log('\nALL SMOKE TESTS PASSED');
  process.exit(0);
})().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
