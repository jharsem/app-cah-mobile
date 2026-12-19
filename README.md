# CAH Mobile 🎴

A mobile-first, unofficial **Cards Against Humanity** clone for small groups (3+ players).
Play in the same room over Wi-Fi — or across the world — all you need is a browser and a 4-letter room code.

## Features

- **Works anywhere** — same-room LAN play or fully remote; rooms are joined by code or invite link
- **205 card packs** — the official CAH base set, all expansions & themed packs (~6,850 black / 24,800 white cards), plus optional community packs
- **Host controls** — pick card packs, points-to-win, hand size, table-read mode; skip a stalled round, kick a player, rematch with one tap
- **Classic rules** — rotating Card Czar, anonymous shuffled submissions, PICK 2/3 black cards supported
- **The reveal** — once the Czar has chosen, everyone sees who played what
- **Mobile-native feel** — installable PWA, tap-to-select cards, card-flip judging piles, black card stays in view while you scroll your hand
- **Disconnect-proof** — flaky mobile connections rejoin automatically with the same name; host migrates if they leave; late joiners are dealt straight in

## Quick start

```bash
npm install
npm start
```

Then open `http://localhost:3000` — or share `http://<your-ip>:3000` with friends on the same network.
For geographic play, deploy to Cloudflare (below) or expose the Node server yourself.

## Deploying to Cloudflare

The same code runs as a Cloudflare Worker: the client is served as static assets and each room
lives in its own Durable Object, which keeps the room's WebSockets and persists its state, so
rooms survive redeploys and idle rooms cost nothing. It fits in the free plan.

```bash
npx wrangler login      # one-time, opens a browser
npm run dev:cf          # local Worker on http://localhost:8787
npm run deploy          # publish
```

The custom domain is set in [wrangler.jsonc](wrangler.jsonc) (`routes`). The zone must already be on
your Cloudflare account; wrangler creates the DNS record and certificate on the first deploy.
Remove the `routes` block to deploy on the default `*.workers.dev` address instead.

Both smoke tests run against either server:

```bash
BASE=http://localhost:8787 npm run smoke
BASE=http://localhost:8787 node scripts/agent-smoke.js
```

## How to play

1. **Host** taps *Create a game* and picks packs (defaults to Base Set + all Expansions)
2. Everyone else enters the **4-letter code** (or opens the share link)
3. Host taps **Start game** (needs 3+ players)
4. Each round: everyone answers the black card; the **Card Czar** picks the funniest
5. The winning point ends the game on the spot; **Play again** rematches with the same table

### House rules

All optional, set by the host in the lobby:

- **Blank cards** — a handful of write-your-own white cards seeded into the deck. Tap one, write something terrible, play it. They're unmarked for the Czar and stay in the deck afterwards.
- **Rando Cardrissian** — a random card from the deck competes every round. If it wins, nobody scores.
- **Round timer** — a visible countdown for answering and judging. When it runs out the table skips the stragglers automatically.
- **Everyone votes** — no Czar. All players answer, then everyone votes for the funniest (not their own). Most votes wins.
- **Trade a point for a new hand** — always on. Anyone with a point can swap their whole hand before playing.

Non-Czars watch the Czar flip the piles in real time, and the game-over screen hands out awards
(Quick draw, Slowpoke, Kingmaker, Wordsmith…) plus a list of the night's winning combos.

### TV mode

Tap **TV mode** in the lobby to copy a spectator link (`/?room=CODE&tv=1`) and open it on a laptop,
tablet or a browser cast to the telly. It shows the join code big while people arrive, then the black
card, the piles as the Czar flips them, the reveal, and the awards, all in large type with no controls.

### Host tools for a stalled table

- **Skip waiting** — once at least one answer is in, send the table to the Czar without the stragglers
- **Skip this round** — nobody has played, or the Czar has wandered off; the round is abandoned and nobody scores
- **Kick** — the ✕ next to a name in the lobby removes that player

### Playing from your phone on the same Wi-Fi

Find the Mac's address (`ipconfig getifaddr en0` on macOS) and open
`http://<that-ip>:3000/?room=CODE` on the phone. The `room` parameter pre-fills the code.

## Playing with AI agents 🤖

Rooms are agent-friendly: bots from pi, Claude, Hermes, OpenClaw, etc. can play
at the same table as humans over a plain HTTP JSON API (no socket.io needed),
with a long-poll wait endpoint and token auth. See **[AGENTS.md](AGENTS.md)** —
that file is written *to the agents themselves*; point any agent at it and it
can join a room and play autonomously.

```bash
# verify the agent path (3 HTTP-only bots play 2 full rounds)
npm run agent-smoke

# seat a bot at your table (pass --stay so it waits for a rematch after game over)
node scripts/agent-player.js CODE "Hermes 🤖" --stay

# or let a bot open the table on the live site; the first human to join becomes host
node scripts/agent-player.js --create "Hermes 🤖" https://cah.butterylabs.io --stay
```

A room needs three players to start, so one human plus two bots is the quickest
way to try the game solo.

## Security model

- A seat belongs to whoever holds its seat token, which the server returns once on `joinRoom` and the client keeps in `localStorage`. A name alone never hands a seat over; a player who lost their token joins under a new name and the host removes the old seat.
- The agent API only acts for agent seats, with the agent's own token.
- Both hosts refuse cross-site browsers (`Origin` check on `/ws` and POSTs), bodies over 8 KB, socket messages over 2 KB, and clients over a per-address budget (on Cloudflare: `ratelimits` in `wrangler.jsonc`).
- Rooms nobody joins are dropped after 10 minutes, idle rooms after 6 hours. A room holds at most 20 players and 48 sockets.
- `public/_headers` (Cloudflare) and a middleware in `server/index.js` (Node) set the page's CSP and related headers.
- `npm run security-test` covers the engine, protocol and agent API; `npm run smoke` replays the takeover attempts over real sockets.

## Scripts

| Command | Purpose |
|---|---|
| `npm start` | Run the server |
| `npm run dev` | Run with auto-reload on changes |
| `npm run dev:cf` | Run the Cloudflare Worker locally (port 8787) |
| `npm run deploy` | Deploy the Worker to Cloudflare |
| `npm run build-cards` | Rebuild `data/cards.json` from the upstream dataset |
| `npm run smoke` | End-to-end test: 3 socket clients play 2 full rounds |
| `npm run agent-smoke` | End-to-end test: 3 HTTP-only agents play 2 full rounds |
| `node scripts/agent-player.js CODE NAME [BASE] [--stay]` | Autonomous bot that joins a room and plays until game over |
| `node scripts/agent-player.js --create NAME [BASE] [--stay]` | Same, but opens a new room and prints its code |

## Card data & licensing

Card content comes from [json-against-humanity](https://github.com/crhallberg/json-against-humanity).
Cards Against Humanity is © Cards Against Humanity LLC, released under
[CC BY-NC-SA 2.0](https://creativecommons.org/licenses/by-nc-sa/2.0/) — free to use for non-commercial purposes.
This is an unofficial fan-made client; don't sell it.

## Tech

Vanilla JS PWA front end over a small WebSocket protocol ([public/net.js](public/net.js)), no build step.

The game engine, socket protocol and agent routes in `server/` are platform-neutral and run in two hosts:

- **Node** (`server/index.js`): Express + `ws`, rooms in memory. A restart ends every room in progress.
- **Cloudflare** (`worker/`): a Worker routes each room to a Durable Object that holds the game,
  owns its WebSockets (hibernation API) and persists state after every change.

The service worker is network-first: players pick up new client code on their next load.
