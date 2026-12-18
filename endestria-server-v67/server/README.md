# Endestria Server — level 2 (small real server)

One shared world, always online once deployed. Players open the game,
press **F8**, paste the server URL, click **Connect to server**.
No room code, no host — the server is the host.

What the server owns: presence/movement/party frames, party chat,
monster HP + death + respawn (60s), character save sync per hero name.
What still runs on each player's computer: monster AI and positions,
loot, quests. Friends-scale: tens of players, not thousands.

Zero dependencies — plain Node 18+. Nothing to install.

## Run locally (test)

```
cd endestria-game/server
node server.js            # listens on :8787 (PORT env to change)
node test-server.js       # two-client automated test
```

In game F8 panel, server URL: `ws://localhost:8787`

## Put it online free — Render (recommended first)

The one step only Fredie can do: create the free account and click deploy.

1. Make a free account at render.com (sign in with GitHub or email).
2. Put this `server/` folder in a GitHub repo (or use Render's
   "deploy from Git" with the repo that holds it).
3. Render dashboard → **New → Web Service** → pick the repo.
   - Root directory: `server` (if the repo root is endestria-game)
   - Runtime: Node · Build command: *(leave / echo)* ·
     Start command: `node server.js` · Plan: **Free**
   - A `render.yaml` is included, so Render can also auto-detect it.
4. Deploy. Render gives a URL like `https://endestria-server.onrender.com`.
5. In game F8, server URL: `wss://endestria-server.onrender.com`
   (https → wss, same address). Share that URL with players.

Free-tier caveats, honestly:
- The free service **sleeps after ~15 min idle**; first connect then
  takes ~30–60s to wake. Fine for friends, annoying for strangers.
- Disk is **ephemeral**: character saves in `data/saves.json` are lost
  on redeploy/restart. Local browser save still works as before;
  server save is a sync copy, not yet the only copy.
- Free hours are capped monthly; one small service fits.

## Railway alternative

railway.app → New Project → Deploy from GitHub repo → root `server`,
start `node server.js`. Railway gives a `*.up.railway.app` URL;
use `wss://` + that host in F8. Trial credit first, then ~$5/mo
hobby plan — check current pricing before committing.

## VPS (when it outgrows free, ~$5/mo)

Any small VPS (Hetzner, DigitalOcean, Vultr…):
```
# on the VPS, with Node 18+ installed
git clone <your repo> && cd endestria-game/server
PORT=8787 node server.js          # or under pm2/systemd to keep it up
```
Put it behind a domain + HTTPS (Caddy is easiest: automatic certs,
reverse-proxy to localhost:8787, WebSockets pass through).
Players then use `wss://your-domain`. Saves persist on real disk.

## Endpoints

- `GET /` — health: `{ok, players, monstersTracked, uptimeSec}`
- `GET /world` — snapshot of players/monsters/chat
- `GET /save?name=Dexter` · `POST /save {name, save}` — save sync
- WebSocket on the same port: `hello/state/chat/dmg/save/ping/bye`

## Security notes (friends-scale, know the limits)

- No accounts/passwords yet: anyone with the URL can join, and save
  sync is keyed by hero name only. Don't share the URL publicly yet.
- Damage and movement are sanity-clamped server-side, but a modified
  client can still lie. Real anti-cheat + accounts are a later step.
