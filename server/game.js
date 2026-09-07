/**
 * Game engine — rooms, players, deck management, round flow.
 * Pure state + pure-ish logic; transport lives in index.js.
 */
const crypto = require('crypto');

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
};

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no ambiguous 0/O/1/I

/** @type {Map<string, Room>} */
const rooms = new Map();

function newId() {
  return crypto.randomBytes(8).toString('hex');
}

function makeCode() {
  for (let i = 0; i < 50; i++) {
    let code = '';
    for (let j = 0; j < 4; j++) code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(code)) return code;
  }
  // vanishingly unlikely
  throw new Error('Could not allocate room code');
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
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

function createRoom(hostName) {
  const code = makeCode();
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
    lastActivity: Date.now(),
  };
  rooms.set(code, room);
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
  room.whiteDiscard.push(...p.hand);
  room.players.delete(playerId);
  // Keep the rotation pointer on the same player when someone earlier in the order leaves
  const orderIdx = room.czarOrder.indexOf(playerId);
  room.czarOrder = room.czarOrder.filter(id => id !== playerId);
  if (orderIdx !== -1 && orderIdx < room.czarIdx) room.czarIdx--;
  room.czarIdx = room.czarOrder.length ? room.czarIdx % room.czarOrder.length : 0;
  if (room.hostId === playerId) {
    // Promote first remaining connected player, else any
    const next = [...room.players.values()].find(x => x.connected) || room.players.values().next().value || null;
    room.hostId = next ? next.id : null;
  }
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
  return room.blackDeck.pop();
}

// ---------------------------------------------------------------- round flow

function currentCzarId(room) {
  return room.czarOrder[room.czarIdx % Math.max(1, room.czarOrder.length)] || null;
}

function advanceCzar(room) {
  if (!room.czarOrder.length) return;
  room.czarIdx = (room.czarIdx + 1) % room.czarOrder.length;
}

function startGame(room, settings) {
  if (settings) {
    room.settings = {
      packs: Array.isArray(settings.packs) ? settings.packs : [],
      scoreToWin: clampInt(settings.scoreToWin, 1, 50, DEFAULT_SETTINGS.scoreToWin),
      handSize: clampInt(settings.handSize, 4, 20, DEFAULT_SETTINGS.handSize),
      revealSubmissions: settings.revealSubmissions !== undefined ? !!settings.revealSubmissions : DEFAULT_SETTINGS.revealSubmissions,
    };
  }
  if (!room.settings.packs.length) {
    // fallback: base set
    room.settings.packs = cards.packs.filter(p => p.group === 'base').map(p => p.id);
  }
  buildDecks(room);
  room.round = 0;
  room.czarOrder = [...room.players.keys()];
  room.czarIdx = crypto.randomInt(Math.max(1, room.czarOrder.length));
  room.phase = 'lobby';
  for (const p of room.players.values()) { p.score = 0; p.hand = []; p.submitted = false; p.isCzar = false; }
  startRound(room);
}

function clampInt(v, min, max, dflt) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

function startRound(room) {
  room.round++;
  room.phase = 'playing';
  room.black = drawBlack(room);
  room.submissions = [];
  room.roundResult = null;

  const czarId = currentCzarId(room);
  for (const p of room.players.values()) {
    p.isCzar = p.id === czarId;
    p.submitted = false;
    const need = room.settings.handSize - p.hand.length;
    if (need > 0) p.hand.push(...drawWhite(room, need));
  }
}

function submitPicks(room, playerId, picks) {
  const player = room.players.get(playerId);
  if (!player || room.phase !== 'playing' || player.isCzar || player.submitted) return false;
  const need = room.black.p || 1;
  if (!Array.isArray(picks) || picks.length !== need) return false;
  // verify cards come from player's hand and remove them
  const hand = player.hand;
  const chosen = [];
  for (const t of picks) {
    const idx = hand.indexOf(t);
    if (idx === -1) return false;
    chosen.push(hand.splice(idx, 1)[0]);
  }
  room.submissions.push({ id: newId(), playerId, picks: chosen });
  player.submitted = true;
  shuffleSubmissionsForCzar(room);
  maybeAllSubmitted(room);
  return true;
}

function shuffleSubmissionsForCzar(room) {
  // Czar sees submissions anonymously, shuffled each time count changes
  room.submissions = shuffle(room.submissions);
}

function maybeAllSubmitted(room) {
  const eligible = [...room.players.values()].filter(p => !p.isCzar);
  if (eligible.length >= 1 && eligible.every(p => p.submitted)) {
    room.phase = 'judging';
  }
}

function chooseWinner(room, judgePlayerId, submissionId) {
  if (room.phase !== 'judging') return false;
  const czarId = currentCzarId(room);
  if (czarId !== judgePlayerId) return false;
  const sub = room.submissions.find(s => s.id === submissionId);
  if (!sub) return false;
  const winner = room.players.get(sub.playerId);
  if (!winner) return false;
  winner.score++;
  // the winning point ends the game straight away; otherwise show the round result
  room.phase = winner.score >= room.settings.scoreToWin ? 'gameover' : 'roundEnd';
  room.roundResult = {
    winnerName: winner.name,
    winnerPlayerId: winner.id,
    winningPicks: sub.picks,
    // the reveal: who played what, winner first
    submissions: [sub, ...room.submissions.filter(s => s !== sub)].map(s => {
      const p = room.players.get(s.playerId);
      return { playerName: p ? p.name : '?', picks: s.picks, winner: s === sub };
    }),
  };
  return true;
}

/** Host: stop waiting on stragglers and send what's on the table to the Czar. */
function skipWaiting(room) {
  if (room.phase !== 'playing' || !room.submissions.length) return false;
  room.phase = 'judging';
  return true;
}

/** Host: abandon the current round (nobody scores); played cards are discarded. */
function skipRound(room) {
  if (room.phase !== 'playing' && room.phase !== 'judging') return false;
  for (const s of room.submissions) room.whiteDiscard.push(...s.picks);
  room.submissions = [];
  room.roundResult = { skipped: true };
  room.phase = 'roundEnd';
  return true;
}

/** Host: rematch with the same settings and the same table. */
function playAgain(room) {
  if (room.phase !== 'gameover') return false;
  if (room.players.size < 3) { room.phase = 'lobby'; return false; }
  startGame(room);
  return true;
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
  const isCzar = player && player.id === czarId;
  const players = [...room.players.values()].map(p => ({
    id: p.id,
    name: p.name,
    score: p.score,
    connected: p.connected || !!p.agent,
    submitted: p.submitted,
    isCzar: p.id === czarId,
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
    },
    players,
    czarId,
    you: player ? {
      id: player.id,
      name: player.name,
      isCzar,
      hand: player.hand,
      submitted: player.submitted,
    } : null,
    black: room.black,
    pick: room.black ? (room.black.p || 1) : 1,
  };

  if (room.phase === 'playing') {
    base.submissionCount = room.submissions.length;
    base.expectedSubmissions = players.filter(p => !p.isCzar).length;
    base.mySubmission = player && room.submissions.find(s => s.playerId === player.id)
      ? { picks: room.submissions.find(s => s.playerId === player.id).picks } : null;
  }

  if (room.phase === 'judging') {
    // Czar always sees submissions; in table-read mode everyone does (still anonymized)
    if (isCzar || room.settings.revealSubmissions) {
      base.submissions = room.submissions.map(s => ({ id: s.id, picks: s.picks }));
    }
    base.judgeId = czarId;
  }

  if ((room.phase === 'roundEnd' || room.phase === 'gameover') && room.roundResult) {
    base.roundResult = room.roundResult;
  }

  if (room.phase === 'gameover') {
    base.finalScores = [...room.players.values()]
      .sort((a, b) => b.score - a.score)
      .map(p => ({ name: p.name, score: p.score }));
  }

  return base;
}

module.exports = {
  rooms,
  getAvailablePacks,
  getGroupLabels,
  createRoom,
  getRoom,
  addPlayer,
  removePlayer,
  startGame,
  submitPicks,
  chooseWinner,
  skipWaiting,
  skipRound,
  playAgain,
  nextRound,
  stateFor,
  currentCzarId,
};
