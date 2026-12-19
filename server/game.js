/**
 * Game engine — rooms, players, deck management, round flow.
 * Pure state + pure-ish logic; transport lives in index.js.
 */
const { randomInt, randomHex } = require('./rand');

const cards = require('../data/cards.json');

const GROUP_LABELS = {
  base: 'Base Set',
  expansions: 'Expansions & Boxes',
  themed: 'Official Themed Packs',
  community: 'Community Packs',
};

const DEFAULT_SETTINGS = {
  packs: [],           // array of pack ids selected
  scoreToWin: 5,
  handSize: 10,
  revealSubmissions: false, // table-read mode: everyone sees anonymized answers during judging
  blankCards: 0,       // write-your-own white cards seeded into the deck (0–20)
  rando: false,        // Rando Cardrissian: a random card competes every round
  timerSeconds: 0,     // round timer (0 = off); the table auto-skips when it runs out
  judging: 'czar',     // 'czar' (rotating judge) or 'vote' (everyone votes, no Czar)
};

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no ambiguous 0/O/1/I

/** @type {Map<string, Room>} */
const rooms = new Map();

function newId() {
  return randomHex(8);
}

const MAX_PLAYERS = 20;
const MAX_NAME = 20;

/** Secret that proves a connection owns a seat. Returned once to the joiner, never part of any state view. */
const newSeatToken = () => randomHex(16);

/** Compare two secrets without bailing at the first differing character. Empty or non-string never matches. */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Display name: a plain string, control characters dropped, whitespace collapsed, capped. */
function cleanName(name) {
  if (typeof name !== 'string') return '';
  return name.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME).trim();
}

function randomCode() {
  let code = '';
  for (let j = 0; j < 4; j++) code += CODE_CHARS[randomInt(CODE_CHARS.length)];
  return code;
}

function makeCode() {
  for (let i = 0; i < 50; i++) {
    const code = randomCode();
    if (!rooms.has(code)) return code;
  }
  // vanishingly unlikely
  throw new Error('Could not allocate room code');
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function getAvailablePacks() {
  return cards.packs.map(p => ({ id: p.id, name: p.name, group: p.group, official: p.official, black: p.black.length, white: p.white.length }));
}

function getGroupLabels() {
  return GROUP_LABELS;
}

// ---------------------------------------------------------------- room utils

function getRoom(code) {
  return rooms.get(code);
}

/** Build a room object without registering it anywhere (the Durable Object host owns its own). */
function newRoom(code) {
  const room = {
    code,
    createdAt: Date.now(),
    hostId: null,
    players: new Map(),      // id -> Player
    phase: 'lobby',          // lobby | playing | judging | roundEnd | gameover
    settings: { ...DEFAULT_SETTINGS, packs: [] },
    round: 0,
    czarOrder: [],           // player ids in czar rotation
    czarIdx: 0,
    black: null,             // { t, p }
    submissions: [],         // [{ id, playerId, picks: [whiteText,...] }]
    roundResult: null,       // { winnerName, winningPicks, winnerPlayerId }
    whiteDeck: [],
    blackDeck: [],
    whiteDiscard: [],
    deckGen: 0,              // bumps whenever a deck changes; lets hosts persist decks only when needed
    votes: {},               // vote mode: playerId -> submissionId
    revealed: [],            // judging: submission ids the Czar has flipped face-up
    deadline: null,          // round timer expiry (ms epoch) or null
    roundStartedAt: 0,
    history: [],             // winning combos this game (for awards + greatest hits)
    randoWins: 0,
    lastActivity: Date.now(),
  };
  return room;
}

/** Node host: allocate a code and register the room in the in-memory map. */
function createRoom() {
  const room = newRoom(makeCode());
  rooms.set(room.code, room);
  return room;
}

function playerByName(room, name) {
  const lower = name.trim().toLowerCase();
  for (const p of room.players.values()) {
    if (p.name.toLowerCase() === lower) return p;
  }
  return null;
}

function addPlayer(room, name) {
  // Reconnect case: same name, allow re-attach (caller handles attaching socket id)
  const existing = playerByName(room, name);
  if (existing) return existing;

  const player = {
    id: newId(),
    seatToken: newSeatToken(),
    name: name.trim(),
    hand: [],                // array of white card texts
    score: 0,
    isCzar: false,
    submitted: false,
    connected: false,        // set true by transport once socket attaches
    socketId: null,
    joinRound: room.round,
  };
  room.players.set(player.id, player);
  // Joining mid-game: deal them in straight away so the round isn't waiting on an empty hand
  if (room.phase === 'playing' || room.phase === 'judging' || room.phase === 'roundEnd') {
    player.hand = drawWhite(room, room.settings.handSize);
  }
  return player;
}

function removePlayer(room, playerId) {
  const p = room.players.get(playerId);
  if (!p) return;
  const midRound = room.phase === 'playing' || room.phase === 'judging';
  const wasCzar = midRound && currentCzarId(room) === playerId;
  // Return hand to discard so cards aren't lost
  discard(room, p.hand);
  room.players.delete(playerId);
  // Keep the rotation pointer on the same player when someone earlier in the order leaves
  const orderIdx = room.czarOrder.indexOf(playerId);
  room.czarOrder = room.czarOrder.filter(id => id !== playerId);
  if (orderIdx !== -1 && orderIdx < room.czarIdx) room.czarIdx--;
  room.czarIdx = room.czarOrder.length ? room.czarIdx % room.czarOrder.length : 0;
  if (room.hostId === playerId) room.hostId = pickHost(room);
  // If it was this player's submissions, drop them
  room.submissions = room.submissions.filter(s => s.playerId !== playerId);
  if (!midRound) return;
  if (!room.czarOrder.length) { room.phase = 'lobby'; return; }
  if (wasCzar) {
    // The pointer now sits on the next player in rotation: they judge this round.
    const czarId = currentCzarId(room);
    for (const q of room.players.values()) q.isCzar = q.id === czarId;
    const czar = room.players.get(czarId);
    const own = room.submissions.find(s => s.playerId === czarId);
    if (own) {
      // give the new czar their cards back; they no longer answer this round
      czar.hand.push(...own.picks);
      czar.submitted = false;
      room.submissions = room.submissions.filter(s => s !== own);
    }
    room.phase = 'playing';
  }
  // The leaver may have been the last one everyone was waiting on
  if (room.phase === 'playing') maybeAllSubmitted(room);
}

const AGENT_TIMEOUT = 90e3;   // an agent that hasn't called the API for this long counts as away

/** Is this player reachable right now? Humans by socket, agents by recent API activity. */
function isPresent(p) {
  if (p.agent) return p.connected && Date.now() - (p.lastSeen || 0) < AGENT_TIMEOUT;
  return !!p.connected;
}

/** Who should hold the host role: a present human, then a present bot, then anyone. */
function pickHost(room) {
  const ps = [...room.players.values()];
  const next = ps.find(p => !p.agent && isPresent(p)) || ps.find(p => isPresent(p)) || ps[0] || null;
  return next ? next.id : null;
}

/** Can this player act as host? The host, or anyone present while the host is away. */
function canActAsHost(room, playerId) {
  if (room.hostId === playerId) return true;
  const host = room.players.get(room.hostId);
  const me = room.players.get(playerId);
  return !!me && isPresent(me) && (!host || !isPresent(host));
}

// ---------------------------------------------------------------- decks

function buildDecks(room) {
  const blackSet = new Map();
  const whiteSet = new Set();
  for (const id of room.settings.packs) {
    const pack = cards.packs[id];
    if (!pack) continue;
    for (const c of pack.black) blackSet.set(c.t + '\u0000' + c.p, c);
    for (const t of pack.white) whiteSet.add(t);
  }
  room.blackDeck = shuffle([...blackSet.values()]);
  room.whiteDeck = shuffle([...whiteSet]);
  room.whiteDiscard = [];
  room.deckGen++;
}

function discard(room, texts) {
  if (!texts.length) return;
  room.whiteDiscard.push(...texts);
  room.deckGen++;
}

function drawWhite(room, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    if (!room.whiteDeck.length) {
      room.whiteDeck = shuffle(room.whiteDiscard);
      room.whiteDiscard = [];
      if (!room.whiteDeck.length) break; // totally out of cards
    }
    out.push(room.whiteDeck.pop());
  }
  if (out.length) room.deckGen++;
  return out;
}

function drawBlack(room) {
  if (!room.blackDeck.length) {
    // reshuffle: recreate from selected packs (black cards are never in hands)
    const blackSet = new Map();
    for (const id of room.settings.packs) {
      const pack = cards.packs[id];
      if (!pack) continue;
      for (const c of pack.black) blackSet.set(c.t + '\u0000' + c.p, c);
    }
    room.blackDeck = shuffle([...blackSet.values()]);
  }
  room.deckGen++;
  return room.blackDeck.pop();
}

// ---------------------------------------------------------------- round flow

const BLANK = '__blank__';            // a hand card the player writes themselves; played as "__blank__:text"
const RANDO_ID = 'rando';
const RANDO_NAME = 'Rando Cardrissian';
const MAX_WRITTEN = 80;

function currentCzarId(room) {
  if (room.settings.judging === 'vote') return null;
  return room.czarOrder[room.czarIdx % Math.max(1, room.czarOrder.length)] || null;
}

function advanceCzar(room) {
  if (!room.czarOrder.length) return;
  room.czarIdx = (room.czarIdx + 1) % room.czarOrder.length;
}

function nameOf(room, playerId) {
  if (playerId === RANDO_ID) return RANDO_NAME;
  const p = room.players.get(playerId);
  return p ? p.name : '?';
}

function setDeadline(room) {
  room.deadline = room.settings.timerSeconds > 0 ? Date.now() + room.settings.timerSeconds * 1000 : null;
}

/** Validate and apply a settings object. reset=true starts from defaults (unspecified keys revert). */
function applySettings(room, s, reset) {
  s = s || {};
  const out = reset ? { ...DEFAULT_SETTINGS, packs: [] } : { ...room.settings };
  if (Array.isArray(s.packs)) {
    const valid = new Set(cards.packs.map(p => p.id));
    out.packs = [...new Set(s.packs.map(Number).filter(n => valid.has(n)))];
  }
  if (s.scoreToWin !== undefined) out.scoreToWin = clampInt(s.scoreToWin, 1, 50, DEFAULT_SETTINGS.scoreToWin);
  if (s.handSize !== undefined) out.handSize = clampInt(s.handSize, 4, 20, DEFAULT_SETTINGS.handSize);
  if (s.revealSubmissions !== undefined) out.revealSubmissions = !!s.revealSubmissions;
  if (s.blankCards !== undefined) out.blankCards = clampInt(s.blankCards, 0, 20, DEFAULT_SETTINGS.blankCards);
  if (s.rando !== undefined) out.rando = !!s.rando;
  if (s.timerSeconds !== undefined) {
    const t = clampInt(s.timerSeconds, 0, 300, DEFAULT_SETTINGS.timerSeconds);
    out.timerSeconds = t > 0 ? Math.max(15, t) : 0;
  }
  if (s.judging !== undefined) out.judging = s.judging === 'vote' ? 'vote' : 'czar';
  room.settings = out;
}

function startGame(room, settings) {
  if (settings) applySettings(room, settings, true);
  if (!room.settings.packs.length) {
    // fallback: base set
    room.settings.packs = cards.packs.filter(p => p.group === 'base').map(p => p.id);
  }
  buildDecks(room);
  if (room.settings.blankCards > 0) {
    room.whiteDeck = shuffle([...room.whiteDeck, ...Array(room.settings.blankCards).fill(BLANK)]);
  }
  room.round = 0;
  room.czarOrder = [...room.players.keys()];
  room.czarIdx = randomInt(Math.max(1, room.czarOrder.length));
  room.phase = 'lobby';
  room.submissions = [];
  room.history = [];
  room.randoWins = 0;
  for (const p of room.players.values()) {
    p.score = 0; p.hand = []; p.submitted = false; p.isCzar = false;
    p.stats = { submitMs: 0, submits: 0, blankWins: 0, redraws: 0 };
  }
  startRound(room);
}

function clampInt(v, min, max, dflt) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

/** Draw for Rando: he never plays a blank card (they go back to the discard pile). */
function drawWhiteNoBlank(room, n) {
  const out = [];
  for (let tries = 0; out.length < n && tries < 10; tries++) {
    for (const t of drawWhite(room, n - out.length)) {
      if (t === BLANK) discard(room, [t]); else out.push(t);
    }
  }
  return out;
}

function startRound(room) {
  // last round's played cards go back to the discard pile (written blanks included)
  discard(room, room.submissions.flatMap(s => s.picks));
  room.round++;
  room.phase = 'playing';
  room.black = drawBlack(room);
  room.submissions = [];
  room.roundResult = null;
  room.votes = {};
  room.revealed = [];
  room.roundStartedAt = Date.now();

  const czarId = currentCzarId(room);
  for (const p of room.players.values()) {
    p.isCzar = p.id === czarId;
    p.submitted = false;
    const need = room.settings.handSize - p.hand.length;
    if (need > 0) p.hand.push(...drawWhite(room, need));
  }
  if (room.settings.rando) {
    const need = room.black.p || 1;
    const picks = drawWhiteNoBlank(room, need);
    if (picks.length === need) room.submissions.push({ id: newId(), playerId: RANDO_ID, picks });
  }
  setDeadline(room);
}

function submitPicks(room, playerId, picks) {
  const player = room.players.get(playerId);
  if (!player || room.phase !== 'playing' || player.isCzar || player.submitted) return false;
  const need = room.black.p || 1;
  if (!Array.isArray(picks) || picks.length !== need) return false;
  // validate against a copy of the hand so a bad pick leaves the hand untouched
  const hand = player.hand.slice();
  const chosen = [];
  let written = false;
  for (const raw of picks) {
    if (typeof raw !== 'string') return false;
    if (raw.startsWith(BLANK)) {
      const text = raw.slice(BLANK.length).replace(/^:/, '').trim().slice(0, MAX_WRITTEN);
      const bi = hand.indexOf(BLANK);
      if (!text || bi === -1) return false;
      hand.splice(bi, 1);
      chosen.push(text);
      written = true;
      continue;
    }
    const idx = hand.indexOf(raw);
    if (idx === -1) return false;
    chosen.push(hand.splice(idx, 1)[0]);
  }
  player.hand = hand;
  room.submissions.push({ id: newId(), playerId, picks: chosen, written });
  player.submitted = true;
  if (player.stats) { player.stats.submitMs += Date.now() - room.roundStartedAt; player.stats.submits++; }
  shuffleSubmissionsForCzar(room);
  maybeAllSubmitted(room);
  return true;
}

function shuffleSubmissionsForCzar(room) {
  // Czar sees submissions anonymously, shuffled each time count changes
  room.submissions = shuffle(room.submissions);
}

function humanSubmissions(room) {
  return room.submissions.filter(s => s.playerId !== RANDO_ID);
}

function maybeAllSubmitted(room) {
  const eligible = [...room.players.values()].filter(p => !p.isCzar);
  if (eligible.length >= 1 && eligible.every(p => p.submitted)) {
    room.phase = 'judging';
    setDeadline(room);
  }
}

/** Award the round to a submission (Czar's pick or vote tally). */
function awardWinner(room, sub, voteCounts) {
  const rando = sub.playerId === RANDO_ID;
  const winner = rando ? null : room.players.get(sub.playerId);
  if (!rando && !winner) return false;
  const czarId = currentCzarId(room);
  if (winner) {
    winner.score++;
    if (sub.written && winner.stats) winner.stats.blankWins++;
  } else {
    room.randoWins++;
  }
  room.history.push({
    round: room.round, black: room.black, picks: sub.picks,
    winnerName: nameOf(room, sub.playerId), winnerId: sub.playerId, czarId,
    ms: Date.now() - room.roundStartedAt, rando, written: !!sub.written,
  });
  // the winning point ends the game straight away; otherwise show the round result
  room.phase = winner && winner.score >= room.settings.scoreToWin ? 'gameover' : 'roundEnd';
  const rest = room.submissions.filter(s => s !== sub);
  if (voteCounts) rest.sort((a, b) => (voteCounts[b.id] || 0) - (voteCounts[a.id] || 0));
  room.roundResult = {
    winnerName: nameOf(room, sub.playerId),
    winnerPlayerId: sub.playerId,
    winningPicks: sub.picks,
    rando,
    // the reveal: who played what, winner first
    submissions: [sub, ...rest].map(s => ({
      playerName: nameOf(room, s.playerId), picks: s.picks, winner: s === sub, written: !!s.written,
      ...(voteCounts ? { votes: voteCounts[s.id] || 0 } : {}),
    })),
  };
  room.deadline = null;
  return true;
}

function chooseWinner(room, judgePlayerId, submissionId) {
  if (room.phase !== 'judging' || room.settings.judging === 'vote') return false;
  if (currentCzarId(room) !== judgePlayerId) return false;
  const sub = room.submissions.find(s => s.id === submissionId);
  if (!sub) return false;
  return awardWinner(room, sub);
}

/** Czar flips a pile face-up for the whole table (and the TV). */
function revealPile(room, playerId, submissionId) {
  if (room.phase !== 'judging' || currentCzarId(room) !== playerId) return false;
  if (!room.submissions.some(s => s.id === submissionId)) return false;
  if (!room.revealed.includes(submissionId)) room.revealed.push(submissionId);
  return true;
}

/** Voting mode: one vote per player, never for your own card. Tallies once everyone has voted. */
function castVote(room, playerId, submissionId) {
  if (room.phase !== 'judging' || room.settings.judging !== 'vote') return false;
  const player = room.players.get(playerId);
  const sub = room.submissions.find(s => s.id === submissionId);
  if (!player || !sub || sub.playerId === playerId) return false;
  room.votes[playerId] = submissionId;
  const everyone = [...room.players.keys()].every(id => room.votes[id]);
  if (everyone) tallyVotes(room);
  return true;
}

function tallyVotes(room) {
  const counts = {};
  for (const id of Object.keys(room.votes)) {
    if (!room.players.has(id)) continue;
    counts[room.votes[id]] = (counts[room.votes[id]] || 0) + 1;
  }
  const subs = room.submissions.filter(s => counts[s.id]);
  if (!subs.length) return false;
  const top = Math.max(...subs.map(s => counts[s.id]));
  const tied = subs.filter(s => counts[s.id] === top);
  return awardWinner(room, tied[randomInt(tied.length)], counts);
}

/** Host: stop waiting on stragglers — send the table to the Czar, or tally the votes so far. */
function skipWaiting(room) {
  if (room.phase === 'playing') {
    if (!humanSubmissions(room).length) return false;
    room.phase = 'judging';
    setDeadline(room);
    return true;
  }
  if (room.phase === 'judging' && room.settings.judging === 'vote') return tallyVotes(room);
  return false;
}

/** Host: abandon the current round (nobody scores); played cards are discarded. */
function skipRound(room) {
  if (room.phase !== 'playing' && room.phase !== 'judging') return false;
  discard(room, room.submissions.flatMap(s => s.picks));
  room.submissions = [];
  room.votes = {};
  room.roundResult = { skipped: true };
  room.phase = 'roundEnd';
  room.deadline = null;
  return true;
}

/** Any client may report that the round timer ran out; the server checks its own clock. */
function timeUp(room) {
  if (!room.deadline || Date.now() < room.deadline - 1500) return false;
  if (room.phase === 'playing') return skipWaiting(room) || skipRound(room);
  if (room.phase === 'judging') return skipWaiting(room) || skipRound(room);
  return false;
}

/** House rule: trade a point for a fresh hand (before you've played this round). */
function redrawHand(room, playerId) {
  const player = room.players.get(playerId);
  if (!player || room.phase !== 'playing' || player.isCzar || player.submitted || player.score < 1) return false;
  player.score--;
  discard(room, player.hand);
  player.hand = drawWhite(room, room.settings.handSize);
  if (player.stats) player.stats.redraws++;
  return true;
}

/** Host: rematch with the same settings and the same table. */
function playAgain(room) {
  if (room.phase !== 'gameover') return false;
  if (room.players.size < 3) { room.phase = 'lobby'; return false; }
  startGame(room);
  return true;
}

/** Host: drop back to the lobby (keeps players and scores on screen until the next start). */
function backToLobby(room) {
  discard(room, room.submissions.flatMap(s => s.picks));
  room.phase = 'lobby';
  room.black = null;
  room.roundResult = null;
  room.submissions = [];
  room.deadline = null;
  for (const p of room.players.values()) { discard(room, p.hand); p.hand = []; p.submitted = false; p.isCzar = false; }
  return true;
}

/** Host: change settings while in the lobby. Returns an error string or null. */
function updateSettings(room, s) {
  if (room.phase !== 'lobby') return 'Settings can only change in the lobby.';
  applySettings(room, s, false);
  return null;
}

// ---------------------------------------------------------------- awards

function computeAwards(room) {
  const ps = [...room.players.values()];
  const awards = [];
  const avg = p => (p.stats && p.stats.submits >= 2) ? p.stats.submitMs / p.stats.submits : null;
  const timed = ps.filter(p => avg(p) !== null);
  if (timed.length >= 2) {
    const fast = timed.reduce((a, b) => (avg(a) <= avg(b) ? a : b));
    const slow = timed.reduce((a, b) => (avg(a) >= avg(b) ? a : b));
    if (fast !== slow) {
      awards.push({ title: 'Quick draw', name: fast.name, detail: (avg(fast) / 1000).toFixed(1) + 's to play, on average' });
      awards.push({ title: 'Slowpoke', name: slow.name, detail: (avg(slow) / 1000).toFixed(1) + 's to play, on average' });
    }
  }
  const champ = ps.slice().sort((a, b) => b.score - a.score)[0];
  if (champ) {
    const given = {};
    for (const h of room.history) if (h.winnerId === champ.id && h.czarId && h.czarId !== champ.id) given[h.czarId] = (given[h.czarId] || 0) + 1;
    const [kingId, n] = Object.entries(given).sort((a, b) => b[1] - a[1])[0] || [];
    if (n >= 2) awards.push({ title: 'Kingmaker', name: nameOf(room, kingId), detail: 'handed ' + champ.name + ' ' + n + ' of their points' });
  }
  const wordsmith = ps.filter(p => p.stats && p.stats.blankWins > 0).sort((a, b) => b.stats.blankWins - a.stats.blankWins)[0];
  if (wordsmith) awards.push({ title: 'Wordsmith', name: wordsmith.name, detail: 'won ' + wordsmith.stats.blankWins + ' round' + (wordsmith.stats.blankWins === 1 ? '' : 's') + ' with a card they wrote' });
  if (room.randoWins > 0) awards.push({ title: 'Beaten by a random card', name: 'Everyone', detail: RANDO_NAME + ' took ' + room.randoWins + ' round' + (room.randoWins === 1 ? '' : 's') });
  const dry = ps.filter(p => p.score === 0 && p.stats && p.stats.submits >= 3).sort((a, b) => b.stats.submits - a.stats.submits)[0];
  if (dry) awards.push({ title: 'Participation trophy', name: dry.name, detail: dry.stats.submits + ' cards played, zero points' });
  const redrawer = ps.filter(p => p.stats && p.stats.redraws > 0).sort((a, b) => b.stats.redraws - a.stats.redraws)[0];
  if (redrawer) awards.push({ title: 'Fresh start', name: redrawer.name, detail: 'traded ' + redrawer.stats.redraws + ' point' + (redrawer.stats.redraws === 1 ? '' : 's') + ' for a new hand' });
  return awards;
}

// ---------------------------------------------------------------- persistence (Durable Object host)

const TRANSIENT = new Set(['connected', 'socketId', 'conn']);

/**
 * Split a room into a small "meta" blob (written on every change) and a "decks" blob
 * (written only when deckGen moves). Decks are stored as indices into the selected packs'
 * card lists, which is ~20x smaller than the card text.
 */
function serialize(room) {
  const idx = deckIndex(room.settings.packs);
  const players = [...room.players.values()].map(p => {
    const o = {};
    for (const k of Object.keys(p)) if (!TRANSIENT.has(k)) o[k] = p[k];
    return o;
  });
  const meta = {};
  for (const k of Object.keys(room)) {
    if (k === 'players' || k === 'whiteDeck' || k === 'blackDeck' || k === 'whiteDiscard') continue;
    meta[k] = room[k];
  }
  meta.players = players;
  const extra = [];
  const base = idx.white.size;
  const enc = t => { const i = idx.white.get(t); return i !== undefined ? i : base + (extra.push(t) - 1); };
  const decks = {
    white: room.whiteDeck.map(enc),
    black: room.blackDeck.map(c => idx.black.get(c.t + '\u0000' + c.p)),
    discard: room.whiteDiscard.map(enc),
    extra,
  };
  return { meta, decks, deckGen: room.deckGen };
}

function deserialize(meta, decks) {
  const room = newRoom(meta.code);
  for (const k of Object.keys(meta)) if (k !== 'players') room[k] = meta[k];
  room.players = new Map();
  for (const p of meta.players) room.players.set(p.id, { ...p, connected: false, socketId: null });
  if (decks) {
    const lists = deckLists(room.settings.packs);
    const extra = decks.extra || [];
    const dec = i => (i < lists.white.length ? lists.white[i] : extra[i - lists.white.length]);
    room.whiteDeck = decks.white.map(dec).filter(t => t !== undefined);
    room.blackDeck = decks.black.map(i => lists.black[i]).filter(c => c !== undefined);
    room.whiteDiscard = decks.discard.map(dec).filter(t => t !== undefined);
  }
  return room;
}

const deckListCache = new Map();
/** Ordered, de-duplicated card lists for a pack selection (same order buildDecks uses). */
function deckLists(packIds) {
  const key = packIds.join(',');
  if (deckListCache.has(key)) return deckListCache.get(key);
  const blackSet = new Map();
  const whiteSet = new Set();
  for (const id of packIds) {
    const pack = cards.packs[id];
    if (!pack) continue;
    for (const c of pack.black) blackSet.set(c.t + '\u0000' + c.p, c);
    for (const t of pack.white) whiteSet.add(t);
  }
  const lists = { white: [...whiteSet], black: [...blackSet.values()] };
  deckListCache.set(key, lists);
  return lists;
}
function deckIndex(packIds) {
  const lists = deckLists(packIds);
  if (!lists.index) {
    lists.index = {
      white: new Map(lists.white.map((t, i) => [t, i])),
      black: new Map(lists.black.map((c, i) => [c.t + '\u0000' + c.p, i])),
    };
  }
  return lists.index;
}

function nextRound(room) {
  if (room.phase !== 'roundEnd' && room.phase !== 'gameover') return false;
  const winners = [...room.players.values()].filter(p => p.score >= room.settings.scoreToWin);
  if (winners.length) {
    room.phase = 'gameover';
    return true;
  }
  // require at least 3 to continue (1 czar + 2 players)
  if (room.players.size < 3) {
    room.phase = 'lobby';
    return true;
  }
  // drop players who joined mid-round into czar rotation
  for (const p of room.players.values()) {
    if (!room.czarOrder.includes(p.id)) room.czarOrder.push(p.id);
  }
  room.czarOrder = room.czarOrder.filter(id => room.players.has(id));
  advanceCzar(room);
  startRound(room);
  return true;
}

// ---------------------------------------------------------------- views

/**
 * Personalized room state for a socket (hides hidden info).
 */
function stateFor(room, player) {
  const czarId = currentCzarId(room);
  const isCzar = !!player && player.id === czarId;
  const vote = room.settings.judging === 'vote';
  const players = [...room.players.values()].map(p => ({
    id: p.id,
    name: p.name,
    score: p.score,
    connected: isPresent(p),
    agent: !!p.agent,
    submitted: p.submitted,
    isCzar: p.id === czarId,
    voted: vote && room.phase === 'judging' ? !!room.votes[p.id] : undefined,
  }));

  const base = {
    code: room.code,
    phase: room.phase,
    round: room.round,
    hostId: room.hostId,
    settings: {
      scoreToWin: room.settings.scoreToWin,
      handSize: room.settings.handSize,
      packsSelected: room.settings.packs.length,
      revealSubmissions: !!room.settings.revealSubmissions,
      blankCards: room.settings.blankCards || 0,
      rando: !!room.settings.rando,
      timerSeconds: room.settings.timerSeconds || 0,
      judging: room.settings.judging || 'czar',
    },
    players,
    czarId,
    hostAway: !!room.hostId && !isPresent(room.players.get(room.hostId) || {}),
    deadline: room.deadline || null,
    serverNow: Date.now(),
    you: player ? {
      id: player.id,
      name: player.name,
      isCzar,
      hand: player.hand,
      submitted: player.submitted,
      voted: vote ? !!room.votes[player.id] : false,
      canRedraw: room.phase === 'playing' && !isCzar && !player.submitted && player.score >= 1,
    } : null,
    black: room.black,
    pick: room.black ? (room.black.p || 1) : 1,
  };

  if (room.phase === 'playing') {
    base.submissionCount = humanSubmissions(room).length;
    base.expectedSubmissions = players.filter(p => !p.isCzar).length;
    const mine = player && room.submissions.find(s => s.playerId === player.id);
    base.mySubmission = mine ? { picks: mine.picks } : null;
  }

  if (room.phase === 'judging') {
    // Piles are anonymous. The Czar sees every face; everyone else sees the ones the Czar has
    // flipped (all of them in table-read or voting mode). Spectators follow the flips too.
    const seeAll = isCzar || vote || room.settings.revealSubmissions;
    base.submissions = room.submissions.map(s => {
      const revealed = seeAll || room.revealed.includes(s.id);
      const o = { id: s.id, revealed };
      if (revealed) o.picks = s.picks;
      if (vote && player && s.playerId === player.id) o.mine = true;
      return o;
    });
    base.judgeId = czarId;
    if (vote) {
      base.voteCount = Object.keys(room.votes).filter(id => room.players.has(id)).length;
      base.expectedVotes = room.players.size;
    }
  }

  if ((room.phase === 'roundEnd' || room.phase === 'gameover') && room.roundResult) {
    base.roundResult = room.roundResult;
  }

  if (room.phase === 'gameover') {
    base.finalScores = [...room.players.values()]
      .sort((a, b) => b.score - a.score)
      .map(p => ({ name: p.name, score: p.score }));
    base.awards = computeAwards(room);
    base.hits = room.history.map(h => ({ black: h.black, picks: h.picks, winnerName: h.winnerName, rando: h.rando }));
  }

  return base;
}

module.exports = {
  rooms,
  getAvailablePacks,
  getGroupLabels,
  createRoom,
  newRoom,
  randomCode,
  getRoom,
  playerByName,
  cleanName,
  safeEqual,
  MAX_PLAYERS,
  MAX_NAME,
  isPresent,
  pickHost,
  canActAsHost,
  backToLobby,
  updateSettings,
  serialize,
  deserialize,
  addPlayer,
  removePlayer,
  startGame,
  submitPicks,
  chooseWinner,
  revealPile,
  castVote,
  skipWaiting,
  skipRound,
  timeUp,
  redrawHand,
  playAgain,
  nextRound,
  stateFor,
  currentCzarId,
  BLANK,
  RANDO_ID,
  RANDO_NAME,
};
