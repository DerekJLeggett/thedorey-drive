# Street drive, alone

The `/drive` page of [TheDorey](https://github.com/) — a real street from
Mapillary or OpenStreetMap, driven in 3D as a chase camera or over the bonnet —
built as its own page so it can be hosted publicly.

Two projects, because the page and the server that feeds it are different jobs:

| path | what it is |
| --- | --- |
| `drive/` | the Angular page. Its `src/app/**` is **vendored** from the app — copied, never edited here |
| `host/` | a dependency-free Node server: the built page, `/config.js`, and a brand-favicon proxy |
| `deploy/` | the service definitions `deploy.mjs` installs — a systemd unit and a Caddyfile |

## Building the page

```bash
cd drive
node sync.mjs      # re-vendor src/app + styles from TheDorey's checkout
npm install
npm run build      # → drive/dist/drive/browser
```

`sync.mjs` walks the page's real import graph from `components/drive/drive.component.ts`
into a sibling TheDorey checkout (`../../frontend`), copies every file it reaches,
and rewrites `src/main.ts`'s one import to the vendored path. Its output is
committed so this project builds without that checkout; re-run it after pulling
the app, and read its warnings: a relative import it cannot find is printed and
skipped, which is a build error waiting to happen.

`npm start` serves the page on <http://localhost:4300> (the app's dev server uses
4200, and both may run at once).

## Hosting it

```bash
cd host
PORT=8090 DRIVE_DIST=../drive/dist/drive/browser node server.mjs
```

It serves `INDEX`-less routes as the same page (every path is the drive), gives a
hashed bundle an immutable cache header and everything else `no-cache`, and
answers four things besides files:

- `GET /health` → `{ok, dist, traffic, room}` — whether the build is there and
  what this host was configured with.
- `GET /config.js` → the globals the page reads (`__THEDOREY_DRIVE_API__`,
  `__THEDOREY_DRIVE_ROOM__`). An empty string means "not configured", which is
  what the page treats as absent.
- `GET /api/logo?url=…` → Google's favicon service, and only that host and path
  (anything else is a 403). It exists because a browser's cross-origin fetch of
  that service is refused — measured 2026-12-06, the first roam from a browser
  logged `…/s2/favicons… blocked by CORS policy` — so a brand logo in the inset
  legend would be a broken image on every page. The shell could fetch it itself;
  a page cannot.
- `GET /room/status` → who is in the hosted room before joining it
  (`{room, players, route, tick}`, no resume token). The socket itself is
  `GET /room`, below.
- `GET /leaderboard` → a plain page of who played, for how long, and what they
  scored; `?by=time|points|best|laps` picks the ordering. `GET
  /leaderboard.json` is the same rows for anything that would rather draw its
  own, and `GET /stats` is this browser's own row by cookie.

Environment: `PORT` (8090), `HOST` (127.0.0.1), `DRIVE_DIST`, `AZ511_API_KEY`,
`DRIVE_TRAFFIC_API`, `DRIVE_ROOM_URL`, `DRIVE_ROOM` (default on; `0` turns the
hosted room off), `DRIVE_STATS` (default on; `0` keeps no record at all) and
`DRIVE_STATS_FILE` (default `host/data/stats.json`).

`npm test` in `host/` runs the AZ 511 shaping, room-physics and WebSocket tests
(`node --test`, no dependencies; the room cases open a loopback socket).

### Traffic (AZ 511) is built in, when a key is set

With `AZ511_API_KEY` in the environment the host reads Arizona DOT's API
itself and serves the four reads the page asks for — `/api/az511/status`,
`/events`, `/signs`, `/alerts` — shaping each row the way the desktop shell
does (`az511.mjs` is a literal port of `src-tauri/src/az511.rs`: the same
phrases count as a whole-road closure, a stamp is seconds → milliseconds, an
event with no coordinate is dropped rather than pinned at 0,0). The key is a
**query parameter** in that API, which is exactly why the browser must not
hold it; here it never leaves the server, and no error message can print the
address it lives in.

Ten calls a minute is the allowance, so each feed is cached five minutes. A
refusal answers a non-2xx with `{error: "…"}`, in the page's own shape.

With no key the status route still answers `{configured: false, note: "…"}` and
the page says the feed is not configured — which is true, and it never
pretends the roads are clear.

### A room is built in, unless you point at another

`room.mjs` is a free-for-all **literal port of the desktop shell's
`multiplayer.rs`**: the same speed integration (20 / -42 / -7 mph per second, a
120 mph driving ceiling and 180 flying), the same arcade steering (3.2/s on,
6/s centring, 58°/s of yaw easing with speed, up to 20° of slip), the same
checkpoint laps (+3) and paintballs (60 m/s at 3°, 34 damage, a wreck worth 5,
respawn after 3 s), and the same 15 s grace window that makes a reload a resume
rather than a second car. It speaks the wire the page already does —
`{kind:'join', name, resumeToken, route, mode}`, an input every 33 ms carrying
`seq` (and `wall`, below), and `{kind:'hello', playerId, resumeToken, world}`
then a `snapshot` every 50 ms — so the hosted page and the shell's room are one
page.

The route travels ONCE, in that `hello`. It is up to 400 points and is fixed
once the room has one, so repeating it in every snapshot made it 75% of a
24-player body and 97% of a solo one: measured 2026-12-06, 21 KB per player per
50 ms and ~3.4 Mbit/s of egress each, for a street that never moved. A tick now
carries `route` only on the tick where the room adopts a street, and a page reads
an absent `route` as unchanged.

The one thing a room cannot see is a building: it has a route and a tick, not
map data. So the PAGE tests the extrusions it already draws and sends `wall` in
the input frame when the next step would enter a footprint. The room's answer is
to hold the car — 0 mph, position unchanged — and to let the wheel turn it on the
spot (`WALL_TURN_DEG_PER_SEC`), because the room's own yaw is priced by speed and
a car stopped nose-on could otherwise never leave the corner it refused to
enter. A page still cannot move a car, only refuse to move one, so the room
remains the authority. The desktop shell's Rust room reads the field as absent
(serde ignores it), so that room still drives through buildings until it holds
the same veto.

### One street at a time: five minutes, then a winner

A host runs ONE map at a time, so the match is the unit of play. A round is
**five minutes of room ticks** (`MATCH_MS`), started by the first car on a
street: whoever is seated second lands in the round already under way and its
remaining minutes. The clock belongs to the room, not to a tab — every snapshot
carries `match: {round, state, remainingMs, winner}` — so two pages read the same
second, and a page that slept through a minute comes back to the right clock.

At the bell the room names its best score and holds it on the board for a 20 s
break, then **clears the street** and waits. The next route offered is the next
map. Every page in the room was handed the same street by `hello`, so a page
offers a street from its **saved list** instead — the first one that is not the
street on screen (`nextRoomStreet`) — and only falls back to the street it is
driving when it has nothing else. That is what makes the rotation rotate: a room
of regulars plays a different street each round instead of re-offering the one
it just finished, and a newcomer's corner still wins if they get there first,
because the room takes the first route it is handed. One offer per round, and
only while the room says `awaiting-map`. Every car is seated on the new grid and
the scores start again at zero. `/room/status` carries the same `match` row, so
the lobby can say "Round 3 · 2:14 left" before anyone joins.

Points earned in a round reach a player's record **before** the board is cleared
(`RoomHub.tick` flushes on the live → ended edge): five minutes is five minutes
of somebody's evening, and a leaderboard that only counted the last round would
be a lie. Nothing chooses the next street but a player — a public host has no
catalogue of maps — so the rotation is "whatever street someone brings", and the
variety comes from the streets each page already read on other corners.

### What a room costs

Measured 2026-12-06 with a full 24-car room on a 400-point route, everyone on the
throttle and firing; `host/test/cost.test.mjs` keeps the budgets:

| | |
| --- | --- |
| a tick | ~0.05 ms of CPU — a rounding error against the 50 ms budget |
| the process | ~52 MB RSS, ~5 MB heap |
| a snapshot | ~6 KB, from ~21 KB while the route rode every tick |
| egress | ~1 Mbit/s per client, ~23 Mbit/s for a full room |

So CPU is not what a deployment buys: one shared room of at most 24 players uses
a fraction of a percent of one core, and Node is single-threaded whichever plan
you pick. **Size by data transfer, not vCPU** — that is the only scarce
resource here, and `DRIVE_ROOM_URL` is the only way to run a second room.

### A common foe, now and then

Players fight each other, and sometimes they face the same thing. Which thing is
the **street's own**: a Phoenix street raises its fire bird (`phoenix`), a Tokyo
street raises Godzilla (`godzilla`) and a New York street raises King Kong
(`kong`) — read off the route's first point by `bossOfRoute`, because a room is
handed a route and no city name — and anywhere else keeps the fire bird.

After 20 s of ashes the monster rises out of the road the room is racing on and
patrols it at 18 m/s. Every 3 s it spits a five-ball fan down the street at
whoever is nearest: 20 damage, and — the reason it exists — **one point off the
score of every car it paints**. Put 900 damage into it between you and it comes
apart; the car that lands the last ball takes 10 points, and it is ashes for the
next 20 s before it rises again.

It travels as one extra row in `players` (`id: 'phoenix' | 'godzilla' | 'kong'`,
mode `fly`, health as a percentage) — that is the whole wire contract. It is not
in `room.players`, takes no input, cannot be joined, and never appears in
`/room/status`: the lobby lists people. Its balls are ordinary room balls with
the monster's `shooter` id, so they are drawn, stepped and broken by the same
code as anyone else's, and a car's ball that reaches its 12 m body breaks on it.
A room with no street, or with nobody in it, keeps its ashes cold.

The page draws each city's monster as its own model
(`drive/src/app/components/drive/boss-model.ts`): the bird's two wings beat from
the shoulder at 24 m across, Godzilla stands 30 m tall with its feet on the road
and its arms swinging, King Kong 26 m with its arms nearly to the tarmac. The
model's size and the room's 12 m hit radius are chosen together, so the
silhouette and the hit box agree. The foe is taken out of the player count and
given its own boss bar across the stage — a solo room reads "1 player" — and the
rising and the falling are announced in the page's own note line, named for the
monster the street raised. A page that does not know the id still draws the row
as a flier, which is why the row is the wire and the monster is the drawing.

### Talking to the battle

In a room the page answers questions about the fight by voice. Press **V** (or
**🎙 Voice** beside Stop) and ask "how much paint have I got", "who's winning",
"who's near me", "who hit me", "is the monster up" or "players". The answer is
arithmetic over the room's own snapshot — paint, points, positions and splats —
so it cannot disagree with the scoreboard, and it costs no model turn.

Speech stays on the user's machine. A browser records a six-second clip and
transcribes it with Whisper running in the page (`@huggingface/transformers`,
WASM; the host sends `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp` so it runs threaded). The first
question downloads about 40 MB of model into the browser's cache; the audio is
never uploaded. The answer is spoken by an on-device OS voice — `speechSynthesis`
restricted to `localService` voices where one exists. The desktop app uses the
shell's own whisper install and TTS instead, and a battle question said to the
global "Hey Dorey" assistant is routed into the page.

Alerts are spoken too: being tagged ("Tagged by X. 66 paint left."), being
wrecked, and the monster rising or falling. **🔇** mutes them, and the choice
survives a reload. On the hosted page **👂 Wake** opens a hands-free loop: an
energy VAD cuts utterances out of the microphone stream and the same in-page
Whisper hears them, but nothing is answered unless "Hey Dorey" was said (or a
follow-up came within twenty seconds). It is off by default and stops when the
tab is hidden.

Joining a room starts that download in the background
(`BattleVoiceService.warm()`), with the percentage on the radio panel, so the
first press is not the one paying for it.

Measured 2026-12-07 in Chromium on one machine, with a synthetic microphone and
a seeded room: the first spoken question took **20.5 s** end to end, including
the model download; once cached it took **9.4 s**, of which **6 s** is the fixed
recording, so the model itself accounts for about 3.4 s. The model export is
`Xenova/whisper-tiny.en`, not the `onnx-community` one: ORT-web rejects that
export's decoder graph ("Subgraph output (logits) is an outer scope value being
returned directly"), and its q8 weights trip a separate Transformers.js v4 bug.

### Recording a drive, on the user's machine

**⏺ Record** beside Stop captures the map's own canvas
(`canvas.captureStream(30)` → `MediaRecorder`) and saves the take as a file the
browser downloads. Nothing is uploaded and there is no second renderer: it is the
picture on screen, taken by the page's own encoder. The cap is one match — five
minutes — because a longer clip is more blob than a tab should hold, and the take
stops itself at the cap. The saved name follows the container the recorder
actually chose, so an `.mp4` is never announced as a `.webm` — and a take the
browser encoded nothing for (a canvas it will not capture, which is what a
software-rendered WebGL surface does) says "nothing was recorded" instead of
naming a file that was never written.

**MP4 first, and H.264 in it.** The recorder asks for `video/mp4;codecs=avc1`
before any WebM type, because H.264 in an MP4 is the file that opens in
QuickTime, an editor and a phone's gallery. Measured 2026-12-07 in Chromium 153,
three 2.2 s 640×360 takes of the same canvas, read back with `ffprobe`:

| asked for | got | size | duration |
| --- | --- | --- | --- |
| `video/mp4;codecs=avc1.42E01E` | h264 in mp4 | 83 KB | 2.209 s |
| `video/webm;codecs=vp9` | vp9 in webm | 206 KB | none reported |
| `video/mp4` | **vp9 in mp4** | 217 KB | 2.215 s |

That last row is the trap: Chrome reads a bare `video/mp4` as "an MP4, any codec
you like" and writes VP9 into one — the `.mp4` an editor refuses, which is the
exact problem MP4 was chosen to avoid. So bare `video/mp4` is the **last** entry,
where only the browser that records no WebM at all (Safari, which answers it with
H.264) can land on it.

**Not ffmpeg.wasm, on purpose.** ffmpeg cannot capture; it encodes a file it is
handed, so a recording built on it would still need `captureStream` and then a
wasm transcode of a five-minute 1080p clip. Its WebAssembly build also ships no
H.264 encoder, so "remux the WebM to MP4" with it is a full re-encode of the
whole clip in a worker, for a format the browser will hand over directly — as
measured above, and smaller. There is no converter left to want here.

### Who played, and for how long

The room is the only authority, and that is the anti-cheat story: a page sends
five buttons and a sequence number, never a position, a speed, a health value or
a score. `applyInput` reads exactly those six fields and drops everything else,
so a join carrying `score: 9999` is simply not read (`host/test/integrity.test.mjs`
holds that line, and a held trigger still pays one ball per 450 ms cooldown
however many messages arrive). A socket may push 120 messages a second — four
times the page's own pace — and is closed with 1008 beyond that, because the tick
is the only thing here that a flood can starve.

A player's time is measured by the same room, and needs an identity: a 128-bit
random key the host issues in an `HttpOnly` cookie, sent back automatically on
the websocket handshake because the socket is same-origin. The page never sees
it, and it is never broadcast — snapshots and `/room/status` carry no key and no
resume token. Time is credited to the last **contact**, so a laptop that sleeps
mid-race does not bank its 15-second grace window, and a reload inside that
window resumes the same session rather than starting a second one.

What is stored is keyed by a SHA-256 prefix of that key, never the key itself,
so reading `stats.json` does not hand anyone a working identity:

| field | meaning |
| --- | --- |
| `playedMs`, `sessions` | time in the room, and how many visits added up to it |
| `points`, `bestScore` | points earned in total, and the best single room |
| `laps`, `hits`, `wrecks`, `shots` | the room's own counters |
| `foeWrecks` | kills on the room's monster, apart from car wrecks (the 🔥 column) |

Reports are deltas, which is what makes the bookkeeping idempotent: a `leave`
message followed by the socket closing, an eviction fifteen seconds after a
disconnect and a shutdown that flushes a live car all add up once instead of
three times. Writes are debounced and atomic (temp file, then rename), and
`SIGTERM` writes the room out before the process leaves — so `docker compose up`
does not quietly forget who was driving.

It is **not authentication**. A cookie is client-controlled, so a determined
visitor can mint a fresh key and appear as a stranger with a clean record; that
is sybil resistance and it needs accounts or invites, which is a different
program. What the identity does buy is that nobody can act as a player whose key
they do not hold, and that two people called `Sam` are two rows. Cookie-less
browsers still drive; they just have no row to come back to.

`websocket.mjs` is the RFC 6455 server half, written out because this host has
no dependencies: masked client frames, the 16- and 64-bit length escapes,
fragmentation, ping/pong, a close echo and a 1 MiB cap per message (a 400-point
route is ~16 KB, so the cap is a fault guard rather than a limit anyone meets).

- `GET /room` (websocket) is the room; `GET /room/status` is the lobby's plain
  read, sorted by name.
- The URL in `/config.js` is built **per request** from the `Host` header and
  `x-forwarded-proto`, because the page's client asks `/status` on the same
  origin it was served from: `ws://…/room` locally, `wss://…/room` behind TLS.
  This process speaks http, so terminate TLS in front of it and forward the
  scheme.
- `DRIVE_ROOM_URL` names an external room and this host starts none (two rooms
  on one page is a lobby that reads one and joins the other); `DRIVE_ROOM=0`
  switches the hosted room off.
- The room is not persisted: a restart is an empty room, exactly as the
  shell's is. A player's record is, below.

### Docker

```bash
docker build -t drive .
docker run --rm -p 8090:8090 -e AZ511_API_KEY=… drive
```

The image is two stages: `drive/` is built, then copied into a slim image with
`host/` only. Without the key, omit `-e`.

CI publishes it to GHCR on every push to `main` once the page and the host pass
— `ghcr.io/derekjleggett/thedorey-drive:latest` and a `sha-…` tag per commit —
so the same run can be:

```bash
docker run --rm -p 8090:8090 -e AZ511_API_KEY=… \
  ghcr.io/derekjleggett/thedorey-drive:latest
```

### Two containers on a small VM

`docker-compose.yml` and `Caddyfile` are the smallest deploy that is honest
about TLS: the host publishes no port at all, Caddy owns 80/443, obtains the
certificate and forwards the websocket with `X-Forwarded-Proto` set — which is
what makes `/config.js` hand the page `wss://` instead of a scheme the browser
will refuse.

```bash
cp .env.example .env       # set SITE_ADDRESS to your domain
SITE_ADDRESS=drive.example.com docker compose up -d --build
```

Open only 80 and 443 in the instance's firewall; nothing needs 8090. `docker
compose up -d` without `--build` reuses the image already on the box, which is
the way to avoid an Angular build on a 512 MB–1 GB instance — build it in CI or
somewhere roomier and pull it first.

### Deploying it to a box of your own

`node deploy.mjs` builds the page here, ships `host/`, the build and `deploy/`
over ssh, installs the unit, restarts it, and only reports success after it has
checked the deployed host against its own contract: `/health`, `/config.js`, the
lobby, the page and its worker, a 404, and the malformed request line that once
killed the process. Nothing is built on the box, which is the point on a
512 MB–1 GB instance.

```bash
SITE_ADDRESS=drive.example.com node deploy.mjs
```

The defaults are the Lightsail box this was written on (`DEPLOY_HOST`, default
`44.236.92.101`; `DEPLOY_USER=admin`; the Lightsail key in `~/.ssh`), and
`DEPLOY_KEY`, `DEPLOY_PORT` and `DEPLOY_ROOT` override them. `SKIP_BUILD=1`
ships the build already in `drive/dist`, and `DEPLOY_DRY=1` prints every command
and runs none. A fresh Debian-ish box needs only `ssh`, `curl`, `tar`, `xz` and
passwordless sudo: Node is installed there from the official tarball, with its
published checksum, when it is missing.

With `SITE_ADDRESS` naming a host that resolves to the box, Caddy is installed
and given a certificate over HTTP-01 on :80, and the node host moves to
`127.0.0.1:8090` behind it — which is what makes `/config.js` hand the page
`wss://` instead of a scheme a browser refuses on an https page. `www.` of that
name joins the certificate and redirects to it whenever it resolves to the same
box, because a certificate for the apex alone leaves `https://www.…` refusing
to connect while `http://www.…` still answers. Without `SITE_ADDRESS` the host
binds `0.0.0.0:80` and serves plain http, and Caddy is stopped so it can. Either
way the instance's firewall must allow 80; allow 443 too, or nobody can reach
the certificate.

`/etc/drive/drive.env` holds `HOST` and `PORT` — the two lines the script owns
and leaves alone on every later deploy — and is where a key turns the traffic
feed on. The deploy can carry it, which is one command instead of three:

```bash
AZ511_API_KEY=… node deploy.mjs      # written 0600, never printed, never in a URL
```

It ends up in `/etc/drive/drive.env`, so editing that file directly works too:

```bash
echo 'AZ511_API_KEY=…' | sudo tee -a /etc/drive/drive.env
sudo systemctl restart drive
```

Either way the deployed check asks `/api/az511/status` for `configured: true`,
reads the feed once, says so loudly if AZ 511 refuses the key, and fails the
deploy if the key ever appears in a response.

Every push to `main` deploys itself: the `deploy` job runs this same script once
the page and host tests pass. It needs `DEPLOY_SSH_KEY` as a repository secret
(the private key that can log in as `DEPLOY_USER`), and `DEPLOY_HOST`,
`DEPLOY_USER` and `SITE_ADDRESS` as repository variables. Without the secret the
job reports a notice and skips, because not being able to deploy is not a
failed test.

Set them once, under **Settings → Secrets and variables → Actions** (a private
repository's runs are not readable without a token, so the skip is silent from
the outside):

```bash
gh secret set DEPLOY_SSH_KEY < ~/.ssh/LightsailDefaultKey-us-west-2.pem
gh variable set DEPLOY_HOST --body 44.236.92.101
gh variable set DEPLOY_USER --body admin
gh variable set SITE_ADDRESS --body thedorey.com
```

The secret is the key itself, not a path: the job writes it to a 0600 file and
sets `DEPLOY_KEY` to that file. `DEPLOY_HOST` and `DEPLOY_USER` already default
to the values above in the workflow; `SITE_ADDRESS` has no default, and without
it a CI deploy installs the host on plain http and leaves Caddy stopped.

## Serving traffic from your own proxy instead

Traffic is built in when `AZ511_API_KEY` is set. An organisation that already
runs a proxy, or serves a shaped feed from somewhere else, sets
`DRIVE_TRAFFIC_API` and the page reads THAT base instead; it must answer four
routes:

```
GET {DRIVE_TRAFFIC_API}/status  → {configured, source, note}
GET {DRIVE_TRAFFIC_API}/events  → Az511TrafficEvent[]
GET {DRIVE_TRAFFIC_API}/signs   → Az511MessageSign[]
GET {DRIVE_TRAFFIC_API}/alerts  → Az511Alert[]
```

A refusal may answer a non-2xx with `{error: "…"}`, and that sentence is what
the page shows — never a bare "failed". With neither a key nor a base the drive
says the feed is not configured, which is true; the shapes are in
`drive/src/app/models/az511.model.ts`.

**And a room is this host's own unless you point at another.** `DRIVE_ROOM_URL`
names a `wss://` room that speaks the protocol above and this host then starts
none; `DRIVE_ROOM=0` turns the hosted one off. With neither, the page is told
its host did not configure a room and says so — an empty
`__THEDOREY_DRIVE_ROOM__` means it never guesses `ws://<its own origin>:8782`,
because that fallback is right for the desktop shell and a refused connection
on every visit for a static host.

## What it fetches itself, and why that is allowed

Overpass (OpenStreetMap road geometry), Open-Meteo (weather), OpenFreeMap
(vector tiles and style), AWS Open Data terrain, Natural Earth, Mapillary's
graph API (with the visitor's own token, saved in this browser) and Google's
avatar CDN all answer a browser directly with permissive CORS — no proxy, no
key of ours. Saved streets are in `localStorage`, per browser.

Overpass is asked of several mirrors at once with a per-attempt deadline (the
public service is regularly at capacity), and the query's grammar matters:
`out` is a statement, so `node.pois out …` is a parse error — the body uses
`(.pois; way.pois;)` then `out tags center;` / `way.pois; out tags geom;`.
That defect read as "OpenStreetMap has no road here" for every host at once
until the 400 was traced.

## Publishing this as its own repository

The tree is maintained inside TheDorey so the page and its consumers cannot
drift; publishing is a subtree push of exactly this directory:

```bash
git subtree push --prefix=standalone <remote> main
```

or copy `standalone/` into a fresh `git init` and push that. Either way the
vendored sources travel, so the public repository builds on a machine that has
never seen TheDorey.

`.github/workflows/ci.yml` lives in this directory and is written for that
layout: it builds `drive/`, runs `host/npm test`, starts the host with **no**
key and asserts its contract (health, `/config.js`, a refusing feed, the logo
allowlist, the worker, the SPA fallback and a 404), uploads the built page, and
builds the Docker image. It never needs the app checkout.
