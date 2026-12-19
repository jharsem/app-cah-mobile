/* CAH Mobile — client */
(() => {
  const $ = (sel) => document.querySelector(sel);
  const socket = createSocket();
  let state = null;
  let selected = [];          // ordered pick tokens (card text, or __blank__:text for a written card)
  let openedPiles = new Set(); // submission ids the czar revealed
  const BLANK = '__blank__';
  let blankTexts = {};        // hand index -> text written on a blank card
  let blankRound = -1;
  const isTV = new URLSearchParams(location.search).get('tv') === '1';
  if (isTV) document.body.classList.add('tv');
  let clockOffset = 0;        // serverNow - Date.now()
  let timeUpSentFor = null;   // deadline we've already reported as expired

  // ---------------- helpers ----------------
  const show = (id) => {
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    $(id).classList.add('active');
  };
  const esc = (s) => s.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  let toastTimer = null;
  function toast(msg, isErr) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.toggle('err', !!isErr);
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 2600);
  }

  function initials(name) { return name.slice(0, 2).toUpperCase(); }

  /** Render black card text; fills array (ordered white texts) replaces blanks. */
  function blackCardHTML(black, fills) {
    if (!black) return '';
    const pick = black.p || 1;
    const hasBlanks = /_/.test(black.t);
    let body;
    if (hasBlanks) {
      let i = 0;
      body = esc(black.t).replace(/_+/g, () => {
        const f = fills && fills[i];
        // a card dropped into a blank loses its trailing full stop (CAH house style)
        const txt = f ? esc(f.replace(/\.$/, '')) : '_';
        i++;
        return `<span class="blank${f ? ' filled' : ''}">${txt || '_'}</span>`;
      });
      if (i < pick && fills) {
        // more picks than blanks: append the rest
        for (; i < pick; i++) body += `<div class="blank filled">${esc(fills[i] || '')}</div>`;
      }
    } else {
      body = esc(black.t) + (fills ? fills.map(f => `<div class="blank filled">${esc(f)}</div>`).join('') : '');
    }
    return `<div class="black-card${pick > 1 ? ' has-pick' : ''}"><div class="blanks">${body}</div>${pick > 1 ? `<span class="pick">PICK ${pick}</span>` : ''}</div>`;
  }

  // ---------------- pack picker ----------------
  let packs = [];
  let groups = {};
  async function loadPacks() {
    try {
      const res = await fetch('/api/packs');
      const data = await res.json();
      packs = data.packs;
      groups = data.groups;
 renderPackList();
      updatePackSummary();
    } catch (e) { /* ignore */ }
  }

  function selectedPackIds() { return state ? [] : []; }

  function packGroupsOrder() { return ['base', 'expansions', 'themed', 'community']; }

  function renderPackList() {
    const q = ($('#pack-search').value || '').toLowerCase();
    const showCommunity = $('#show-community').checked;
    const sel = currentPackSelection;
    const list = $('#pack-list');
    let html = '';
    for (const g of packGroupsOrder()) {
      const inGroup = packs.filter(p => p.group === g && (!q || p.name.toLowerCase().includes(q)));
      if (!inGroup.length) continue;
      if (g === 'community' && !showCommunity) continue;
      html += `<div class="pack-group">${esc(groups[g] || g)}</div>`;
      for (const p of inGroup) {
        html += `<label class="pack-item">
          <input type="checkbox" data-pack="${p.id}" ${sel.has(p.id) ? 'checked' : ''} />
          <span class="nm">${esc(p.name)}</span>
          <span class="cnt">${p.black}● ${p.white}○</span>
        </label>`;
      }
    }
    if (!html) html = '<div class="hint">No packs match.</div>';
    list.innerHTML = html;
    list.querySelectorAll('input[data-pack]').forEach(cb => {
      cb.addEventListener('change', () => {
        const id = Number(cb.dataset.pack);
        if (cb.checked) sel.add(id); else sel.delete(id);
        updatePackCount();
      });
    });
  }

  let currentPackSelection = new Set();

  function updatePackCount() {
    $('#pack-count').textContent = currentPackSelection.size;
  }

  function updatePackSummary() {
    if (!packs.length) return;
    const names = [...currentPackSelection].map(id => (packs.find(p => p.id === id) || {}).name).filter(Boolean);
    const el = $('#pack-summary');
    if (!names.length) { el.textContent = 'No packs selected — base set will be used.'; return; }
    el.textContent = names.length > 6
      ? names.slice(0, 6).join(', ') + ` +${names.length - 6} more`
      : names.join(', ');
  }

  // ---------------- rendering ----------------
  function render() {
    if (!state) return;
    $('#round-banner').classList.toggle('hidden', !state.black && state.phase !== 'gameover');
    if (state.phase === 'lobby') renderLobby();
    else renderGame();
  }

  function renderLobby() {
    show('#view-lobby');
    $('#lobby-code').textContent = state.code;
    $('#lobby-code2').textContent = state.code;
    const isHost = state.you && state.hostId === state.you.id;

    const ul = $('#lobby-players');
    ul.innerHTML = state.players.map(p => `
      <li>
        <span class="avatar">${esc(initials(p.name))}</span>
        <span class="nm">${esc(p.name)}${state.you && p.id === state.you.id ? ' <span class="tag">(you)</span>' : ''}</span>
        ${p.id === state.hostId ? '<span class="tag host">Host</span>' : ''}
        <span class="dot ${p.connected ? '' : 'off'}"></span>
        ${isHost && p.id !== state.you.id ? `<button class="kick" data-kick="${p.id}" title="Remove player">✕</button>` : ''}
      </li>`).join('');
    ul.querySelectorAll('[data-kick]').forEach(btn => btn.addEventListener('click', () => {
      socket.emit('kickPlayer', { playerId: btn.dataset.kick }, (res) => { if (res && res.error) toast(res.error, true); });
    }));
    $('#player-count').textContent = state.players.length;
    $('#lobby-rules').textContent = rulesSummary(state.settings);

    if (isTV) {
      // the TV shows the code big and stays out of the way
      $('#host-settings').classList.add('hidden');
      $('#house-rules').classList.add('hidden');
      $('#btn-start').classList.add('hidden');
      $('#lobby-wait').classList.remove('hidden');
      $('#lobby-wait').innerHTML = `<div class="tv-join"><div class="url">${esc(location.host)}</div><div class="code">${esc(state.code)}</div><div class="url">Join with this code — waiting for the host to start</div></div>`;
      return;
    }

    $('#host-settings').classList.toggle('hidden', !isHost);
    $('#house-rules').classList.toggle('hidden', !isHost);
    $('#btn-start').classList.toggle('hidden', !isHost);
    $('#btn-start').disabled = state.players.length < 3;
    $('#btn-start').textContent = state.players.length < 3 ? 'Need 3+ players' : 'Start game';
    $('#lobby-wait').classList.toggle('hidden', isHost);

    if (isHost) {
      $('#set-score').value = state.settings.scoreToWin;
      $('#set-hand').value = state.settings.handSize;
      $('#set-reveal').checked = !!state.settings.revealSubmissions;
      $('#set-blanks').value = state.settings.blankCards || 0;
      $('#set-rando').checked = !!state.settings.rando;
      $('#set-timer').value = String(state.settings.timerSeconds || 0);
      $('#set-judging').value = state.settings.judging || 'czar';
      if (currentPackSelection.size === 0 && !packSelectionSynced) syncPackSelection();
    }
  }

  function rulesSummary(s) {
    const bits = [`First to ${s.scoreToWin}`, `${s.handSize} cards in hand`];
    bits.push(s.judging === 'vote' ? 'Everyone votes' : 'Rotating Card Czar');
    if (s.timerSeconds) bits.push(`${s.timerSeconds}s timer`);
    if (s.blankCards) bits.push(`${s.blankCards} blank card${s.blankCards === 1 ? '' : 's'}`);
    if (s.rando) bits.push('Rando Cardrissian');
    if (s.revealSubmissions) bits.push('Table-read');
    return bits.join(' · ');
  }

  function settingsFromForm() {
    return {
      packs: [...currentPackSelection],
      scoreToWin: parseInt($('#set-score').value, 10) || 5,
      handSize: parseInt($('#set-hand').value, 10) || 10,
      revealSubmissions: $('#set-reveal').checked,
      blankCards: parseInt($('#set-blanks').value, 10) || 0,
      rando: $('#set-rando').checked,
      timerSeconds: parseInt($('#set-timer').value, 10) || 0,
      judging: $('#set-judging').value,
    };
  }

  let packSelectionSynced = false;
  function syncPackSelection() {
    packSelectionSynced = true;
    // lobby state only exposes a count; the authoritative list lives server-side.
    // Default sensible selection if host hasn't picked yet:
    if (currentPackSelection.size === 0) {
      const base = packs.filter(p => p.group === 'base');
      const exp = packs.filter(p => p.group === 'expansions');
      base.forEach(p => currentPackSelection.add(p.id));
      exp.forEach(p => currentPackSelection.add(p.id));
      renderPackList();
      updatePackCount();
      updatePackSummary();
      pushSettings();
    }
  }

  function pushSettings() {
    if (!state || !state.you || state.hostId !== state.you.id) return;
    socket.emit('updateSettings', settingsFromForm());
  }

  function scoreStrip() {
    const voting = state.phase === 'judging' && state.settings.judging === 'vote';
    return `<div class="scores-strip">` + state.players.map(p => `
      <span class="score-pill ${p.isCzar ? 'czar' : ''}">
        ${p.isCzar ? '<span class="star">★</span> ' : ''}${esc(p.name)} <b>${p.score}</b>${(voting ? p.voted : p.submitted) ? ' ✓' : ''}${p.connected ? '' : ' ⚠'}
      </span>`).join('') + (state.settings.rando ? '<span class="score-pill rando">🎲 Rando</span>' : '') + `</div>`;
  }

  // ---------------- round timer ----------------
  let timerInterval = null;
  function renderTimer() {
    let el = $('#timer');
    if (!el) { $('#game-status').insertAdjacentHTML('beforebegin', '<div id="timer" class="timer"></div>'); el = $('#timer'); }
    clearInterval(timerInterval);
    const tick = () => {
      if (!state || !state.deadline || (state.phase !== 'playing' && state.phase !== 'judging')) { el.textContent = ''; clearInterval(timerInterval); return; }
      const left = Math.max(0, Math.round((state.deadline - (Date.now() + clockOffset)) / 1000));
      el.textContent = `⏱ ${left}s`;
      el.classList.toggle('low', left <= 10);
      if (left === 0 && timeUpSentFor !== state.deadline && state.you) {
        timeUpSentFor = state.deadline;
        socket.emit('timeUp', {}, () => {});
      }
    };
    tick();
    timerInterval = setInterval(tick, 500);
  }

  function renderGame() {
    show('#view-game');
    $('#game-code').textContent = state.code;
    const me = state.you && state.players.find(p => p.id === state.you.id);
    $('#score-chip').textContent = `★ ${me ? me.score : 0}`;
    $('#round-banner').textContent = `Round ${state.round} • First to ${state.settings.scoreToWin}`;
    renderTimer();

    if (state.phase === 'gameover') return renderGameOver();
    if (state.phase === 'roundEnd') return renderRoundEnd();
    if (state.phase === 'judging') return renderJudging();
    if (state.phase === 'playing') return renderPlaying();

    // fallback
    $('#black-card-area').innerHTML = '';
    $('#game-status').textContent = '';
    $('#play-area').innerHTML = '';
    $('#submission-area').innerHTML = scoreStrip();
  }

  const amCzar = () => state.you && state.you.isCzar;
  const amHost = () => state.you && state.hostId === state.you.id;

  /** Host-only escape hatches for a stalled table. Returns HTML; call bindHostControls() after inserting. */
  function hostControlsHTML() {
    if (!amHost()) return '';
    if (state.phase === 'playing') {
      const waiting = state.expectedSubmissions - state.submissionCount;
      if (waiting <= 0) return '';
      return state.submissionCount > 0
        ? `<div class="host-controls"><button class="btn ghost" data-host="skipWaiting">Skip waiting (${waiting} still to play)</button></div>`
        : `<div class="host-controls"><button class="btn ghost" data-host="skipRound">Skip this round</button></div>`;
    }
    if (state.phase === 'judging' && state.settings.judging === 'vote') {
      const waiting = state.expectedVotes - state.voteCount;
      if (waiting <= 0) return '';
      return state.voteCount > 0
        ? `<div class="host-controls"><button class="btn ghost" data-host="skipWaiting">Count the votes now (${waiting} still to vote)</button></div>`
        : `<div class="host-controls"><button class="btn ghost" data-host="skipRound">Skip this round</button></div>`;
    }
    if (state.phase === 'judging' && !amCzar()) {
      return `<div class="host-controls"><button class="btn ghost" data-host="skipRound">Czar asleep? Skip this round</button></div>`;
    }
    return '';
  }
  function bindHostControls() {
    document.querySelectorAll('[data-host]').forEach(btn => btn.addEventListener('click', () => {
      socket.emit(btn.dataset.host, {}, (res) => { if (res && res.error) toast(res.error, true); });
    }));
  }

  /** The reveal: every answer with its author, winner first. */
  function revealHTML(r) {
    if (!r || !r.submissions) return '';
    return `<div class="reveal">${r.submissions.map(s => `
      <div class="reveal-row ${s.winner ? 'win' : ''} ${s.playerName === 'Rando Cardrissian' ? 'rando' : ''}">
        <div class="who">${s.winner ? '🏆 ' : ''}${s.playerName === 'Rando Cardrissian' ? '🎲 ' : ''}${esc(s.playerName)}
          ${s.votes !== undefined ? `<span class="votes">${s.votes} vote${s.votes === 1 ? '' : 's'}</span>` : ''}</div>
        <div class="cards">${s.picks.map(t => `<div class="white-card ${s.written ? 'written' : ''}">${esc(t)}</div>`).join('')}</div>
      </div>`).join('')}</div>`;
  }

  function renderPlaying() {
    $('#submission-area').innerHTML = scoreStrip();
    const czar = amCzar();
    $('#view-game').classList.toggle('compact', !!state.you && !czar && !state.mySubmission);

    if (czar || !state.you) {
      $('#black-card-area').innerHTML = blackCardHTML(state.black);
      $('#game-status').textContent = czar
        ? 'You are the Card Czar this round. Wait for everyone to play…'
        : `Waiting for answers… ${state.submissionCount}/${state.expectedSubmissions} played`;
      const waiting = state.players.filter(p => !p.isCzar);
      $('#play-area').innerHTML = `
        <div class="panel slim">
          <h2>Submissions</h2>
          <ul class="player-list">${waiting.map(p => `
            <li><span class="avatar">${esc(initials(p.name))}</span>
            <span class="nm">${esc(p.name)}</span>
            ${p.submitted ? '<span class="tag host">played ✓</span>' : '<span class="tag">thinking…</span>'}</li>`).join('')}
          </ul>
        </div>${hostControlsHTML()}`;
      bindHostControls();
      return;
    }

    // I am a player: select cards
    $('#black-card-area').innerHTML = blackCardHTML(state.black);
    if (state.mySubmission) {
      $('#game-status').textContent = 'Nice. Waiting for the rest…';
      $('#play-area').innerHTML = `<div class="submitted-face">${state.mySubmission.picks.map(t =>
        `<div class="white-card">${esc(t)}</div>`).join('')}</div>
        <div class="hint center">You played ${state.mySubmission.picks.length} card${state.mySubmission.picks.length > 1 ? 's' : ''}. Hang tight.</div>
        ${hostControlsHTML()}`;
      bindHostControls();
      return;
    }

    const pick = state.pick || 1;
    $('#game-status').textContent = state.black.t && /_/.test(state.black.t)
      ? `Pick ${pick} card${pick > 1 ? 's (in order)' : ''} to fill the blank${pick > 1 ? 's' : ''}.`
      : `Pick ${pick} card${pick > 1 ? 's (in order)' : ''} as the answer.`;

    const hand = state.you.hand;
    if (blankRound !== state.round) { blankTexts = {}; blankRound = state.round; }
    // the pick token for a hand slot: the card text, or the written text for a blank card
    const tokenFor = (i) => hand[i] === BLANK ? (blankTexts[i] ? BLANK + ':' + blankTexts[i] : null) : hand[i];
    selected = selected.filter(tok => hand.some((t, i) => tokenFor(i) === tok));

    const cardHTML = (t, i) => {
      if (t !== BLANK) return `<div class="white-card" data-i="${i}">${esc(t)}</div>`;
      return blankTexts[i]
        ? `<div class="white-card blank-card written" data-i="${i}">${esc(blankTexts[i])}<span class="pencil">✏️</span><button class="edit" data-edit="${i}" title="Edit">✎</button></div>`
        : `<div class="white-card blank-card" data-i="${i}">✏️ Write your own</div>`;
    };
    $('#play-area').innerHTML = `
      <div class="hand">${hand.map(cardHTML).join('')}</div>
      <button id="btn-submit" class="btn primary" disabled>
        Play ${selected.length ? `(${selected.length}/${pick})` : ''}
      </button>
      ${state.you.canRedraw ? '<div class="redraw"><button class="btn ghost" id="btn-redraw">Trade a point for a new hand</button></div>' : ''}
      ${hostControlsHTML()}`;
    bindHostControls();

    function refreshSelection() {
      document.querySelectorAll('#play-area .hand .white-card').forEach(c => {
        const o = selected.indexOf(tokenFor(Number(c.dataset.i)));
        c.classList.toggle('selected', o >= 0);
        c.classList.toggle('ordered', pick > 1 && o >= 0);
        if (pick > 1 && o >= 0) c.dataset.order = String(o + 1);
        else c.removeAttribute('data-order');
      });
      const btn = $('#btn-submit');
      btn.disabled = selected.length !== pick;
      btn.textContent = selected.length === pick
        ? `Play ${pick > 1 ? pick + ' cards' : 'card'}`
        : `Play (${selected.length}/${pick})`;
    }
    function toggle(i) {
      const tok = tokenFor(i);
      if (!tok) return;
      const idx = selected.indexOf(tok);
      if (idx >= 0) selected.splice(idx, 1);
      else { if (selected.length >= pick) selected.shift(); selected.push(tok); }
      refreshSelection();
    }

    function onCardClick(el, e) {
      const i = Number(el.dataset.i);
      if (hand[i] === BLANK && (e.target.closest('[data-edit]') || !blankTexts[i])) {
        openBlankEditor(blankTexts[i] || '', (text) => {
          const old = tokenFor(i);
          const wasSelected = !!old && selected.includes(old);
          if (wasSelected) selected.splice(selected.indexOf(old), 1);
          blankTexts[i] = text;
          el.outerHTML = cardHTML(BLANK, i);
          const fresh = document.querySelector(`#play-area .hand .white-card[data-i="${i}"]`);
          fresh.addEventListener('click', (ev) => onCardClick(fresh, ev));
          if (!wasSelected && selected.length >= pick) selected.shift();
          selected.push(tokenFor(i));
          refreshSelection();
        });
        return;
      }
      toggle(i);
    }
    document.querySelectorAll('#play-area .hand .white-card').forEach(el => el.addEventListener('click', (e) => onCardClick(el, e)));
    refreshSelection();

    $('#btn-submit').addEventListener('click', () => {
      if (selected.length !== pick) return;
      socket.emit('submit', { picks: selected.slice() }, (res) => {
        if (res && res.error) toast(res.error, true);
        else { selected = []; }
      });
    });
    const redraw = $('#btn-redraw');
    if (redraw) redraw.addEventListener('click', () => {
      if (!confirm('Trade one point for a fresh hand?')) return;
      socket.emit('redrawHand', {}, (res) => {
        if (res && res.error) toast(res.error, true);
        else { selected = []; blankTexts = {}; }
      });
    });
  }

  // ---------------- blank card editor ----------------
  let blankDone = null;
  function openBlankEditor(initial, done) {
    blankDone = done;
    const ta = $('#blank-text');
    ta.value = initial;
    $('#blank-count').textContent = String(initial.length);
    $('#blank-modal').classList.remove('hidden');
    setTimeout(() => ta.focus(), 50);
  }
  $('#blank-text').addEventListener('input', () => { $('#blank-count').textContent = String($('#blank-text').value.length); });
  document.querySelector('[data-action="blank-cancel"]').addEventListener('click', () => { $('#blank-modal').classList.add('hidden'); blankDone = null; });
  document.querySelector('[data-action="blank-done"]').addEventListener('click', () => {
    const text = $('#blank-text').value.trim().slice(0, 80);
    if (!text) { toast('Write something first.', true); return; }
    $('#blank-modal').classList.add('hidden');
    const cb = blankDone; blankDone = null;
    if (cb) cb(text);
  });

  function renderJudging() {
    $('#view-game').classList.remove('compact');
    $('#submission-area').innerHTML = scoreStrip();
    $('#black-card-area').innerHTML = blackCardHTML(state.black);
    const pileFace = (s) => s.picks.map(t => esc(t)).join('<br/><br/>');

    if (state.settings.judging === 'vote') {
      const me = state.you;
      const canVote = me && !me.voted;
      $('#game-status').textContent = me
        ? (me.voted ? `Vote cast. ${state.voteCount}/${state.expectedVotes} voted…` : 'Vote for the funniest — not your own.')
        : `Everyone votes… ${state.voteCount}/${state.expectedVotes} in`;
      $('#play-area').innerHTML = `<div class="piles">${state.submissions.map(s => `
        <div class="pile open static ${s.mine ? 'mine' : ''}" data-sid="${s.id}">
          ${s.mine ? '<div class="tag-mine">yours</div>' : ''}
          <div class="back">${pileFace(s)}</div>
          ${canVote && !s.mine ? '<button class="btn primary vote">Vote</button>' : ''}
        </div>`).join('')}</div>${hostControlsHTML()}`;
      bindHostControls();
      document.querySelectorAll('.pile .vote').forEach(btn => btn.addEventListener('click', () => {
        const sid = btn.closest('.pile').dataset.sid;
        socket.emit('vote', { submissionId: sid }, (res) => { if (res && res.error) toast(res.error, true); });
      }));
      return;
    }

    if (amCzar()) {
      $('#game-status').textContent = 'Pick the funniest combination.';
      // piles the Czar has already flipped stay open (with their button) across re-renders
      $('#play-area').innerHTML = `<div class="piles">${state.submissions.map(s => {
        const isOpen = openedPiles.has(s.id);
        return `<div class="pile ${isOpen ? 'open' : ''}" data-sid="${s.id}">
          <div class="back">${pileFace(s)}</div>
          ${isOpen ? '<button class="btn primary choose">Choose this</button>' : ''}
        </div>`;
      }).join('')}</div>`;

      const bindChoose = (el, sid) => el.querySelector('.choose').addEventListener('click', (ev) => {
        ev.stopPropagation();
        socket.emit('chooseWinner', { submissionId: sid }, (res) => {
          if (res && res.error) toast(res.error, true);
          else openedPiles.clear();
        });
      });
      document.querySelectorAll('.pile').forEach(el => {
        const sid = el.dataset.sid;
        if (openedPiles.has(sid)) bindChoose(el, sid);
        el.addEventListener('click', (e) => {
          if (e.target.closest('.choose')) return;
          if (openedPiles.has(sid)) return; // already open; must use button
          openedPiles.add(sid);
          socket.emit('revealPile', { submissionId: sid }, () => {});
          el.classList.add('open');
          el.insertAdjacentHTML('beforeend', `<button class="btn primary choose">Choose this</button>`);
          bindChoose(el, sid);
        });
      });
    } else {
      // everyone else follows the Czar's flips (all face-up in table-read mode)
      const subs = state.submissions || [];
      const open = subs.filter(s => s.revealed).length;
      $('#game-status').textContent = open === subs.length
        ? 'All cards are on the table — the Card Czar is picking…'
        : `The Card Czar is flipping the cards… ${open}/${subs.length}`;
      $('#play-area').innerHTML = `<div class="piles">${subs.map(s =>
        `<div class="pile static ${s.revealed ? 'open' : 'closed'}"><div class="back">${s.revealed ? pileFace(s) : ''}</div></div>`).join('')}</div>${hostControlsHTML()}`;
      bindHostControls();
    }
  }

  function renderRoundEnd() {
    const r = state.roundResult;
    $('#view-game').classList.remove('compact');
    $('#submission-area').innerHTML = scoreStrip();
    if (r && r.skipped) {
      $('#black-card-area').innerHTML = blackCardHTML(state.black);
      $('#game-status').innerHTML = `<div class="winner-banner"><div class="line">Round skipped</div><div class="who">No point awarded</div></div>`;
    } else {
      $('#black-card-area').innerHTML = blackCardHTML(state.black, r ? r.winningPicks : []);
      if (r && r.rando) {
        $('#game-status').innerHTML = `<div class="winner-banner"><div class="line">🎲 Rando Cardrissian wins</div>
          <div class="who">Everyone goes home in shame</div></div>`;
      } else if (r) {
        $('#game-status').innerHTML = `<div class="winner-banner"><div class="line">Point goes to</div>
          <div class="who">${esc(r.winnerName)}</div></div>`;
      }
    }
    const isHost = amHost() || (state.hostAway && !!state.you);
    $('#play-area').innerHTML = revealHTML(r) + (isHost
      ? `${state.hostAway && !amHost() ? '<div class="hint center">The host is away — anyone can deal the next round.</div>' : ''}
         <button id="btn-next" class="btn primary big">Next round →</button>`
      : (state.you ? `<div class="hint center">Waiting for the host to deal the next round…</div>` : ''));
    if (isHost) $('#btn-next').addEventListener('click', () => {
      socket.emit('nextRound', {}, (res) => { if (res && res.error) toast(res.error, true); });
    });
  }

  function renderGameOver() {
    const r = state.roundResult;
    $('#black-card-area').innerHTML = r && state.black
      ? blackCardHTML(state.black, r.winningPicks)
      : `<div class="black-card">Game over!</div>`;
    $('#round-banner').classList.remove('hidden');
    $('#game-status').innerHTML = `<div class="winner-banner"><div class="line">Game over — the winner is</div>
      <div class="who">🏆 ${esc(state.finalScores[0].name)}</div></div>`;
    $('#view-game').classList.remove('compact');
    $('#submission-area').innerHTML = scoreStrip();
    const isHost = amHost() || (state.hostAway && !!state.you);
    const awards = (state.awards || []).map(a => `<div class="award"><div class="t">${esc(a.title)}</div><div class="n">${esc(a.name)}</div><div class="d">${esc(a.detail)}</div></div>`).join('');
    const hits = (state.hits || []).map(h => {
      let q = esc(h.black.t);
      const picks = h.picks.map(p => `<span class="a">${esc(p.replace(/\.$/, ''))}</span>`);
      if (/_/.test(h.black.t)) { let i = 0; q = q.replace(/_+/g, () => picks[i++] || '_'); if (i < picks.length) q += ' ' + picks.slice(i).join(' / '); }
      else q += ' ' + picks.join(' / ');
      return `<div class="hit"><div class="q">${q}</div><div class="w">${h.rando ? '🎲 ' : ''}${esc(h.winnerName)}</div></div>`;
    }).join('');
    $('#play-area').innerHTML = `
      ${revealHTML(r)}
      ${awards ? `<div class="panel slim"><h2>Awards</h2><div class="awards">${awards}</div></div>` : ''}
      ${hits ? `<div class="panel slim" style="margin-top:12px"><h2>Tonight's greatest hits</h2><div class="hits">${hits}</div></div>` : ''}
      <div class="panel slim" style="margin-top:12px"><h2>Final scores</h2>
        <ul class="player-list">${state.finalScores.map((p, i) => `
          <li><span class="avatar">${i + 1}</span>
          <span class="nm">${esc(p.name)}</span>
          <span class="tag host">${p.score} point${p.score === 1 ? '' : 's'}</span></li>`).join('')}
        </ul>
      </div>
      ${isHost ? `${state.hostAway && !amHost() ? '<div class="hint center" style="margin-top:12px">The host is away — anyone can continue.</div>' : ''}
                  <button id="btn-again" class="btn primary big" style="margin-top:12px;">Play again</button>
                  <button id="btn-lobby" class="btn big" style="margin-top:10px;">Back to lobby</button>`
               : (state.you ? '<div class="hint center">Waiting for the host…</div>' : '')}`;
    if (isHost) {
      $('#btn-again').addEventListener('click', () => {
        socket.emit('playAgain', {}, (res) => { if (res && res.error) toast(res.error, true); });
      });
      $('#btn-lobby').addEventListener('click', () => {
        socket.emit('backToLobby', {}, (res) => { if (res && res.error) toast(res.error, true); });
      });
    }
  }

  // ---------------- socket wiring ----------------
  socket.on('state', (s) => {
    const prevPhase = state && state.phase;
    state = s;
    if (s.serverNow) clockOffset = s.serverNow - Date.now();
    if (prevPhase !== s.phase) {
      selected = [];
      openedPiles.clear();
      if (s.phase === 'playing' && s.you && !s.you.isCzar && !s.you.submitted) {
        // reset selection on a fresh hand
      }
    }
    render();
  });

  socket.on('connect_error', () => toast('Connection lost — reconnecting…', true));
  socket.on('kicked', () => {
    clearSession();
    state = null;
    show('#view-home');
    showHomeError('The host removed you from the game.');
  });

  // ---------------- session persistence (survives reloads & reconnects) ----------------
  let session = null;
  try { session = JSON.parse(localStorage.getItem('cah_session') || 'null'); } catch (e) { session = null; }
  // token is the seat's secret from the server: it is what lets this phone back onto its seat
  function saveSession(code, name, token) {
    session = { code, name, token };
    localStorage.setItem('cah_session', JSON.stringify(session));
  }
  function clearSession() {
    session = null;
    localStorage.removeItem('cah_session');
  }

  function rejoin(reason) {
    if (!session || !session.code || !session.name) return;
    socket.emit('joinRoom', { code: session.code, name: session.name, token: session.token }, (res) => {
      if (res && res.error) {
        clearSession();
        if (reason === 'load') show('#view-home');
      } else {
        saveSession(session.code, session.name, res.token);
        loadPacks();
        if (reason === 'reconnect') toast('Reconnected!');
      }
    });
  }

  function spectate(reason) {
    const code = (new URLSearchParams(location.search).get('room') || '').toUpperCase().slice(0, 4);
    if (!code) return;
    socket.emit('spectate', { code }, (res) => {
      if (res && res.error) { showHomeError(res.error); show('#view-home'); }
      else if (reason === 'reconnect') toast('Reconnected!');
    });
  }

  // page reloaded mid-game → drop back into the room (or back onto the TV)
  if (isTV) spectate('load');
  else if (session) rejoin('load');

  socket.on('connect', () => {
    if (!state) return;
    if (isTV) spectate('reconnect');
    else if (session) rejoin('reconnect');
  });
  socket.on('disconnect', () => {
    if (state) toast('Connection lost — reconnecting…', true);
  });

  fetch('/api/version').then(r => r.json()).then(v => { if (v.version) $('#app-version').textContent = 'v' + v.version; }).catch(() => {});

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
  }

  // ---------------- home screen ----------------
  const savedName = localStorage.getItem('cah_name') || '';
  $('#name-input').value = savedName;
  const urlRoom = new URLSearchParams(location.search).get('room');
  if (urlRoom) {
    $('#code-input').value = urlRoom.toUpperCase().slice(0, 4);
    $('#name-input').focus();
  }

  function getHomeName() {
    const n = $('#name-input').value.trim();
    if (!n) { showHomeError('Please enter your name first.'); return null; }
    localStorage.setItem('cah_name', n);
    return n;
  }
  function showHomeError(msg) {
    const el = $('#home-error');
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  $('#btn-create').addEventListener('click', () => {
    const n = getHomeName(); if (!n) return;
    socket.emit('createRoom', { name: n }, (res) => {
      if (res && res.error) return showHomeError(res.error);
      saveSession(res.code, n, res.token);
      currentPackSelection = new Set();
      packSelectionSynced = false;
      loadPacks().then(() => syncPackSelection());
    });
  });

  $('#btn-join').addEventListener('click', () => {
    const n = getHomeName(); if (!n) return;
    const code = $('#code-input').value.trim().toUpperCase();
    if (code.length !== 4) return showHomeError('Room code is 4 characters.');
    // typing the same code and name again on this phone is a return to our own seat
    const token = session && session.code === code && String(session.name || '').toLowerCase() === n.toLowerCase() ? session.token : undefined;
    socket.emit('joinRoom', { code, name: n, token }, (res) => {
      if (res && res.error) return showHomeError(res.error);
      saveSession(code, n, res.token);
      currentPackSelection = new Set();
      packSelectionSynced = false;
      loadPacks();
    });
  });

  $('#code-input').addEventListener('keydown', e => { if (e.key === 'Enter') $('#btn-join').click(); });
  $('#name-input').addEventListener('keydown', e => { if (e.key === 'Enter') $('#btn-create').click(); });

  // ---------------- lobby actions ----------------
  document.querySelector('[data-action="share"]').addEventListener('click', async () => {
    const url = `${location.origin}/?room=${state.code}`;
    const text = `Join my Cards Against Humanity game! Code: ${state.code} — ${url}`;
    if (navigator.share) {
      try { await navigator.share({ title: 'CAH Mobile', text, url }); return; } catch (e) { /* cancelled */ }
    }
    try { await navigator.clipboard.writeText(url); toast('Invite link copied!'); }
    catch (e) { toast(`Share this code: ${state.code}`); }
  });

  document.querySelector('[data-action="tv"]').addEventListener('click', async () => {
    const url = `${location.origin}/?room=${state.code}&tv=1`;
    try { await navigator.clipboard.writeText(url); toast('TV link copied — open it on the big screen'); }
    catch (e) { toast(url); }
    if (!/Mobi|Android/i.test(navigator.userAgent)) window.open(url, '_blank');
  });

  $('#btn-packs').addEventListener('click', () => {
    renderPackList();
    $('#pack-modal').classList.remove('hidden');
  });
  document.querySelector('[data-action="close-packs"]').addEventListener('click', () => {
    $('#pack-modal').classList.add('hidden');
    updatePackSummary();
    pushSettings();
  });
  $('#pack-search').addEventListener('input', renderPackList);
  $('#show-community').addEventListener('change', renderPackList_Outside);

  function renderPackList_Outside() { renderPackList(); }

  $('#set-score').addEventListener('change', pushSettings);
  $('#set-hand').addEventListener('change', pushSettings);
  ['#set-reveal', '#set-blanks', '#set-rando', '#set-timer', '#set-judging'].forEach(sel => $(sel).addEventListener('change', pushSettings));

  $('#btn-start').addEventListener('click', () => {
    socket.emit('startGame', { settings: settingsFromForm() }, (res) => { if (res && res.error) toast(res.error, true); });
  });

  // leave buttons (lobby + game)
  document.querySelectorAll('[data-action="leave"]').forEach(btn => {
    btn.addEventListener('click', () => {
      socket.emit('leaveRoom', {}, () => {
        clearSession();
        state = null;
        show('#view-home');
      });
    });
  });
})();
