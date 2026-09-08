/**
 * Autonomous agent player — joins a room by code and plays until game over.
 * Usage: node scripts/agent-player.js <CODE> <NAME> [BASE_URL] [--stay]
 *        node scripts/agent-player.js --create <NAME> [BASE_URL] [--stay]
 *   --stay (or STAY=1): stay seated after game over so the host can hit "Play again".
 *   --create: open a new room instead of joining one; the code is printed. The first human
 *             to join takes the host role over from this bot.
 *
 * Follows the lifecycle in AGENTS.md:
 *   wait → (playing & not czar) submit  |  (judging & czar) chooseWinner  → wait
 * Selection strategy: lightweight heuristic (random with a bias toward punchy
 * short cards) — swap in your own LLM call where marked.
 */
const STAY = process.argv.includes('--stay') || process.env.STAY === '1';
const CREATE = process.argv.includes('--create');
const args = process.argv.slice(2).filter(a => !a.startsWith('--'));
if (CREATE) args.unshift('');   // no code argument in --create mode
const BASE = (args[2] || process.env.BASE || 'http://localhost:3000').replace(/\/$/, '');
const CODE = (args[0] || process.env.CODE || '').toUpperCase();
let NAME = (args[1] || process.env.NAME || 'Agent').slice(0, 20);

const log = (...a) => console.log(new Date().toTimeString().slice(0, 8), `[${NAME}]`, ...a);

async function api(path, body) {
  const res = await fetch(BASE + path, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

const BLANK = '__blank__';

function pickCards(state) {
  // blank cards are for humans with a pen; this bot leaves them alone
  const hand = state.you.hand.filter(t => t !== BLANK);
  const need = state.pick || 1;
  // Heuristic: prefer cards 15–60 chars (punchy), else random.
  const scored = hand.map(t => {
    const len = t.length;
    const bias = len >= 12 && len <= 60 ? Math.random() * 0.6 : Math.random();
    return { t, bias };
  }).sort((a, b) => a.bias - b.bias);
  return scored.slice(0, need).map(x => x.t);
}

function judge(state) {
  // Heuristic: favor the submission whose first card is shortest (blunt = funny).
  const subs = state.submissions.slice()
    .sort((a, b) => a.picks[0].length - b.picks[0].length);
  return (Math.random() < 0.7 ? subs[0] : subs[Math.floor(Math.random() * subs.length)]).id;
}

async function join() {
  if (CREATE) {
    const { status, data } = await api('/api/agent/create', { name: NAME });
    if (!data.ok) throw new Error(`create failed (${status}): ${data.error}`);
    log(`opened room ${data.code} — share the code; the first human in becomes host`);
    return data;
  }
  for (let attempt = 1; attempt <= 5; attempt++) {
    const { status, data } = await api('/api/agent/join', { code: CODE, name: NAME });
    if (data.ok) return data;
    if (/taken/i.test(data.error || '')) {
      NAME = `${NAME.slice(0, 17)}_${attempt}`;
      log('name taken — retrying as', NAME);
      continue;
    }
    throw new Error(`join failed (${status}): ${data.error}`);
  }
  throw new Error('could not join: name variants exhausted');
}

(async () => {
  if (!CREATE && !/^[A-Z0-9]{4}$/.test(CODE)) throw new Error('usage: node scripts/agent-player.js <CODE> <NAME> [BASE] | --create <NAME> [BASE]');

  const me = await join();
  log(`joined room ${me.code} ✔  (pid=${me.playerId})`);
  const auth = `code=${me.code}&playerId=${me.playerId}&token=${me.token}`;
  let version = me.version;
  const authBody = { code: me.code, playerId: me.playerId, token: me.token };

  let idleMs = 0;
  for (let tick = 0; tick < 100000; tick++) {
    const { status, data } = await api(`/api/agent/wait?${auth}&version=${encodeURIComponent(version)}`);
    if (status !== 200 || !data.ok) {
      log('wait error', status, data.error, '— retrying in 3s');
      await new Promise(r => setTimeout(r, 3000));
      continue;
    }
    version = data.version;
    const s = data.state;
    const idleFor = Math.round(idleMs / 1000); idleMs = 0;

    if (s.phase === 'lobby') {
      log(`in lobby — ${s.players.length} players seated (${s.players.map(p => p.name).join(', ')}). Waiting for host to start…`);
    } else if (s.phase === 'playing') {
      if (s.you.isCzar) {
        log(`round ${s.round}: I'm Card Czar. Black: "${s.black.t}" — watching the submissions come in…`);
      } else if (!s.you.submitted) {
        const picks = pickCards(s);
        // 👇 swap this for an LLM call if you want smarter play
        const { status: st2, data: d2 } = await api('/api/agent/submit', { ...authBody, picks });
        if (st2 === 200) log(`round ${s.round}: played ${picks.length} → ${picks.map(p => `"${p}"`).join(' + ')}  |  black: "${s.black.t}"`);
        else log('submit failed:', d2.error);
      } else {
        log(`round ${s.round}: cards on the table, waiting for the Czar… (idle ${idleFor}s)`);
      }
    } else if (s.phase === 'judging' && s.settings.judging === 'vote') {
      if (!s.you.voted) {
        const others = s.submissions.filter(x => !x.mine);
        const pick = others.slice().sort((a, b) => a.picks[0].length - b.picks[0].length)[0];
        if (pick) {
          const { status: st2, data: d2 } = await api('/api/agent/vote', { ...authBody, submissionId: pick.id });
          if (st2 === 200) log(`round ${s.round}: voted for ${pick.picks.map(p => `"${p}"`).join(' + ')}`);
          else log('vote failed:', d2.error);
        }
      } else {
        log(`round ${s.round}: voted, waiting for the rest… (idle ${idleFor}s)`);
      }
    } else if (s.phase === 'judging') {
      if (s.you.isCzar) {
        const id = judge(s);
        const { status: st2, data: d2 } = await api('/api/agent/chooseWinner', { ...authBody, submissionId: id });
        if (st2 === 200) {
          const win = s.submissions.find(x => x.id === id);
          log(`round ${s.round}: I judged. Winner combo: ${win.picks.map(p => `"${p}"`).join(' + ')}`);
        } else log('chooseWinner failed:', d2.error);
      } else {
        log(`round ${s.round}: Czar is judging… 🤞 (idle ${idleFor}s)`);
      }
    } else if (s.phase === 'roundEnd') {
      if (s.hostId === me.playerId) {
        // I've been promoted to host (the human left): keep the table moving
        log(`round ${s.round}: I'm host now — dealing the next round in 4s`);
        await new Promise(r => setTimeout(r, 4000));
        await api('/api/agent/nextRound', authBody);
      }
      if (s.roundResult && s.roundResult.skipped) log(`round ${s.round}: skipped — no point`);
      else if (s.roundResult && s.roundResult.rando) log(`round ${s.round}: Rando Cardrissian won with ${s.roundResult.winningPicks.map(p => `"${p}"`).join(' + ')} — shame on us all`);
      else log(`round ${s.round}: point to ${s.roundResult.winnerName} for ${s.roundResult.winningPicks.map(p => `"${p}"`).join(' + ')}`);
    } else if (s.phase === 'gameover') {
      log('GAME OVER — final scores:', s.finalScores.map(p => `${p.name}:${p.score}`).join(', '));
      if (s.hostId === me.playerId) {
        log('I\'m host at game over — back to the lobby in 20s so the humans can regroup');
        await new Promise(r => setTimeout(r, 20000));
        await api('/api/agent/backToLobby', authBody);
      }
      if (STAY) {
        log('staying seated for a rematch…');
      } else {
        await api('/api/agent/leave', authBody);
        log('left the table. GG.');
        process.exit(0);
      }
    }
    idleMs = 0;
  }
  log('tick limit reached — leaving');
  await api('/api/agent/leave', authBody);
  process.exit(0);
})().catch(e => { log('FATAL:', e.message); process.exit(1); });
