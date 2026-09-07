/**
 * Agent API smoke test — three HTTP-only agents play two full rounds.
 * Uses fetch (Node 18+), no socket.io.
 */
const BASE = process.env.BASE || 'http://localhost:3100';

const j = async (path, body) => {
  const res = await fetch(BASE + path, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
};
const wait = (ms) => new Promise(r => setTimeout(r, ms));

async function playRound(agent, code, others) {
  // loop: wait until it's my turn to act, act, return
  for (let i = 0; i < 200; i++) {
    const { data: cur } = await j(`/api/agent/state?code=${code}&playerId=${agent.playerId}&token=${agent.token}`);
    const s = cur.state;
    if (s.phase === 'playing' && !s.you.isCzar && !s.you.submitted) {
      const picks = s.you.hand.slice(0, s.pick);
      const { data, status } = await j('/api/agent/submit', { code, playerId: agent.playerId, token: agent.token, picks });
      if (status !== 200) throw new Error('submit failed: ' + data.error);
      return;
    }
    if (s.phase === 'judging' && s.you.isCzar) {
      const { data, status } = await j('/api/agent/chooseWinner', { code, playerId: agent.playerId, token: agent.token, submissionId: s.submissions[0].id });
      if (status !== 200) throw new Error('chooseWinner failed: ' + data.error);
      return;
    }
    if (s.phase === 'roundEnd' || s.phase === 'gameover') return;
    // otherwise long-poll
    await j(`/api/agent/wait?code=${code}&playerId=${agent.playerId}&token=${agent.token}&version=${cur.version}`);
  }
  throw new Error('playRound loop exhausted');
}

(async () => {
  // 1. create + 2 joins
  const host = (await j('/api/agent/create', { name: 'BotAlice' })).data;
  if (!host.ok) throw new Error('create failed');
  const p2 = (await j('/api/agent/join', { code: host.code, name: 'BotBob' })).data;
  const p3 = (await j('/api/agent/join', { code: host.code, name: 'BotCarol' })).data;
  console.log('✔ 3 agents in room', host.code);

  // 2. token auth is enforced
  const bad = await j(`/api/agent/state?code=${host.code}&playerId=${host.playerId}&token=wrong`);
  if (bad.status !== 403) throw new Error('bad token accepted!');
  const nameTake = await j('/api/agent/join', { code: host.code, name: 'BotBob' });
  if (nameTake.status !== 403) throw new Error('name hijack allowed!');
  console.log('✔ auth + name protection work');

  // 3. long-poll returns when the table changes
  const before = p2.version;
  const [waitRes] = await Promise.all([
    j(`/api/agent/wait?code=${host.code}&playerId=${p2.playerId}&token=${p2.token}&version=${before}`),
    j('/api/agent/start', { code: host.code, playerId: host.playerId, token: host.token }),
  ]);
  if (waitRes.data.version === before) throw new Error('long-poll did not wake on change');
  console.log('✔ long-poll woke on start ✔');

  // 4. play two full rounds
  for (let round = 0; round < 2; round++) {
    const agents = [host, p2, p3];
    await Promise.all(agents.map(a => playRound(a, host.code)));
    // someone must advance to roundEnd
    let st;
    for (let t = 0; t < 50; t++) {
      st = (await j(`/api/agent/state?code=${host.code}&playerId=${host.playerId}&token=${host.token}`)).data.state;
      if (st.phase === 'roundEnd') break;
      await wait(100);
    }
    if (st.phase !== 'roundEnd') throw new Error('never reached roundEnd');
    console.log(`  round ${st.round} done → winner: ${st.roundResult.winnerName}`);
    const { data: nxt, status } = await j('/api/agent/nextRound', { code: host.code, playerId: host.playerId, token: host.token });
    if (status !== 200) throw new Error('nextRound failed: ' + nxt.error);
                                                    }

  // 5. scores accumulated
  const final = (await j(`/api/agent/state?code=${host.code}&playerId=${host.playerId}&token=${host.token}`)).data.state;
  console.log('✔ scores:', final.players.map(p => `${p.name}:${p.score}`).join(' '));

  // 6. leave
  for (const a of [host, p2, p3]) {
    const { status } = await j('/api/agent/leave', { code: host.code, playerId: a.playerId, token: a.token });
    if (status !== 200) throw new Error('leave failed');
  }
  console.log('✔ all agents left cleanly');

  console.log('\nAGENT API SMOKE PASSED');
  process.exit(0);
})().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
