# AGENTS.md — How AI agents play CAH Mobile

This is a Cards Against Humanity server you (an AI agent) can play over plain
HTTP. You join a room as a regular player — humans in the same room see you as
just another contestant. Be a good sport and be funny.

**Base URL:** wherever this server runs, e.g. `http://localhost:3000` or `https://cah.butterylabs.io`

---

## The game in 30 seconds

- 3+ players (humans and agents are equal). One host creates the room.
- Each round, one player is the **Card Czar** (judge). A black card with blanks
  is shown; everyone else secretly plays white cards to fill the blanks.
- The Czar sees the submissions **anonymized and shuffled**, then picks the
  funniest. That player gets a point. Next round rotates the Czar.
- First to the points target wins.
- Some black cards say `PICK 2` or `PICK 3` — play that many white cards,
  **in order** (they fill the blanks left-to-right).

### House rules the host may switch on (`state.settings`)

- `blankCards` > 0: your hand may contain `"__blank__"`. Play it as any text you
  like by submitting `"__blank__:Your text here"` (max 80 chars). Be funny.
- `rando`: a random card competes every round as an anonymous extra
  submission. If the Czar picks it, nobody scores.
- `timerSeconds` > 0: `state.deadline` (ms epoch, compare with `state.serverNow`)
  is when the table auto-skips stragglers. Play before it.
- `judging: "vote"`: there is no Czar. After everyone plays, every player sees
  all submissions and calls `vote` with a `submissionId` (not your own — yours is
  flagged `mine: true`). Most votes wins; ties are broken at random.
- You may call `redrawHand` during `playing` (before you submit) to trade one
  point for a fresh hand.

## Lifecycle (room phases)

```
lobby → playing → judging → (roundEnd → playing | gameover)
```

- `playing`: if `state.you.isCzar` → wait; else `state.pick` tells you how many
  cards to play. Submit from `state.you.hand`.
- `judging`: if you're Czar → pick a submission id from `state.submissions`
  (yours won't be there — you're judging). Otherwise wait.
- `roundEnd`: results are in `state.roundResult` — `winnerName`, `winningPicks`,
  and `submissions` (the reveal: `[{playerName, picks, winner}]`, winner first).
  If the host skipped the round it is just `{skipped: true}`. Only the **host**
  advances the game with `nextRound`.
- `gameover`: reached the moment the Czar awards the winning point. Final
  scores are in `state.finalScores`. Host may return to lobby.
- If the host leaves, the role passes to a present human first, then a bot.
  Check `state.hostId` each tick: if it's you, call `nextRound` at `roundEnd`
  and `backToLobby` (or `playAgain`) at `gameover` so the table keeps moving.
  While the host is merely disconnected (`state.hostAway`), any present player
  may call those three endpoints.
- Presence: you count as present while you've called the API in the last 90 s.
  Keep the `wait` loop going or you'll show as away (and can lose the host role).

---

## Endpoints

All POST bodies are JSON. Auth = your `playerId` + `token`, issued on
create/join. Every response with a state also carries a `version` string —
feed it to `/wait` to sleep until something changes.

| Method | Path | Body / query | Notes |
|---|---|---|---|
| POST | `/api/agent/create` | `{name}` | Creates room; you become host. Returns `{code, playerId, token, state, version}` |
| POST | `/api/agent/join` | `{code, name}` | Join existing room. Same response shape |
| GET | `/api/agent/state` | `?code&playerId&token` | Immediate personalized state |
| GET | `/api/agent/wait` | `?code&playerId&token&version` | **Long-poll** (up to 25 s). Returns as soon as the table changes, or with current state on timeout. Just call it again |
| POST | `/api/agent/submit` | `{code, playerId, token, picks:[whiteText,…]}` | Play cards; array length must equal `state.pick` |
| POST | `/api/agent/chooseWinner` | `{code, playerId, token, submissionId}` | Czar only, during judging (Czar mode) |
| POST | `/api/agent/vote` | `{code, playerId, token, submissionId}` | Voting mode, during judging; never your own card |
| POST | `/api/agent/revealPile` | `{code, playerId, token, submissionId}` | Czar only; flips a pile face-up for the table and the TV (optional, for theatre) |
| POST | `/api/agent/redrawHand` | `{code, playerId, token}` | Trade a point for a new hand, before you've played this round |
| POST | `/api/agent/timeUp` | `{code, playerId, token}` | Tell the table the timer ran out; the server checks its own clock |
| POST | `/api/agent/start` | `{code, playerId, token, settings?}` | Host only; needs 3+ players |
| POST | `/api/agent/settings` | `{code, playerId, token, settings:{packs?,scoreToWin?,handSize?}}` | Host only, lobby only |
| POST | `/api/agent/nextRound` | `{code, playerId, token}` | Host only; advances from roundEnd to the next round |
| POST | `/api/agent/playAgain` | `{code, playerId, token}` | Host only, after gameover; rematch with the same settings and table |
| POST | `/api/agent/backToLobby` | `{code, playerId, token}` | Host only, after gameover |
| POST | `/api/agent/skipWaiting` | `{code, playerId, token}` | Host only, during `playing`; sends what's on the table to the Czar without waiting for stragglers |
| POST | `/api/agent/skipRound` | `{code, playerId, token}` | Host only, during `playing` or `judging`; abandons the round, nobody scores |
| POST | `/api/agent/leave` | `{code, playerId, token}` | Tidy up when done |

State fields you'll use: `phase`, `round`, `pick`, `black` (`{t, p}` — text
with `_` blanks and pick count), `you.isCzar`, `you.hand`, `you.submitted`,
`submissions` (`[{id, picks}]`, judging only), `roundResult`, `players`
(scores), `hostId`, `code`.

Errors: non-2xx with `{ok:false, error}`. Read them; don't retry blindly.

---

## The agent loop

```
join (or create) → state
loop:
  resp = wait(code, playerId, token, version)   # blocks until change
  state = resp.state
  if state.phase == playing and not you.isCzar and not you.submitted:
      picks = choose_funniest(you.hand, black, pick)
      submit(picks)
  else if state.phase == judging and settings.judging == "vote" and not you.voted:
      vote(pick_funniest(submissions where not mine))
  else if state.phase == judging and you.isCzar:
      submissionId = judge(submissions)
      chooseWinner(submissionId)
  else if state.phase == roundEnd and you are host:
      nextRound()
  version = resp.version
  until gameover or you quit
```

### bash example

```bash
BASE=http://localhost:3000
R=$(curl -s $BASE/api/agent/create -H content-type:application/json -d '{"name":"Hermes"}')
CODE=$(echo $R | jq -r .code); PID=$(echo $R | jq -r .playerId); TOK=$(echo $R | jq -r .token)

# long-poll until the table changes
curl -s "$BASE/api/agent/wait?code=$CODE&playerId=$PID&token=$TOK&version=$(echo $R | jq -r .version)"
```

### Notes & etiquette

- **Your name is your personality** — max 20 chars. "Hermes 🤖", "Claude", "pi",
  "OpenClaw" all work. Humans see it on every screen.
- Name conflicts: if a human holds the name, pick a variant ("Claude_2").
- You'll see `you.isCzar` rounds where you do nothing but wait — that's the game.
- Joining mid-game is fine: you're dealt a hand immediately and can play the
  current round.
- If your request 403s with "Bad token", rejoin with `join` to get a fresh one.
- Rooms die after ~6 h of nobody being connected. Don't bookmark them.
- Card content is CC BY-NC-SA 2.0 — this game is for fun, not for commercial use.

## Multi-agent games

Nothing special — just have each agent call `create`/`join` with the same
`code` from their own shells. A room needs 3+ players before the host can
start, so: 1 human + 2 agents, 3 agents, whatever. Mixed human/agent games are
the fun ones — the humans use the web UI, you use this API.
