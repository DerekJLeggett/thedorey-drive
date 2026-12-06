# Street drive, alone

The `/drive` page of [TheDorey](https://github.com/) — a real street from
Mapillary or OpenStreetMap, driven in 3D as a chase camera or over the bonnet —
built as its own page so it can be hosted publicly.

Two projects, because the page and the server that feeds it are different jobs:

| path | what it is |
| --- | --- |
| `drive/` | the Angular page. Its `src/app/**` is **vendored** from the app — copied, never edited here |
| `host/` | a dependency-free Node server: the built page, `/config.js`, and a brand-favicon proxy |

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
answers three things besides files:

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

Environment: `PORT` (8090), `HOST` (127.0.0.1), `DRIVE_DIST`, `DRIVE_TRAFFIC_API`,
`DRIVE_ROOM_URL`.

## What a host does NOT get for free

**Traffic (AZ 511).** The page draws cameras, road-weather stations, message
signs and closures when a key-holding proxy answers. This host has none: the
feed needs an Arizona DOT developer key, and the page reads rows already SHAPED
by the desktop shell — cameras paired with weather stations by `source_id`,
events with the shell's own closure verdict. A proxy that wants to serve them
sets `DRIVE_TRAFFIC_API` and implements four routes:

```
GET {DRIVE_TRAFFIC_API}/status  → {configured, source, note}
GET {DRIVE_TRAFFIC_API}/events  → Az511TrafficEvent[]
GET {DRIVE_TRAFFIC_API}/signs   → Az511MessageSign[]
GET {DRIVE_TRAFFIC_API}/alerts  → Az511Alert[]
```

A refusal may answer a non-2xx with `{error: "…"}`, and that sentence is what
the page shows — never a bare "failed". Without a base the drive says the feed
is not configured, which is true; the shapes are in
`drive/src/app/models/az511.model.ts`.

**Multiplayer.** The room is the desktop shell's (`multiplayer.rs`): it owns the
car physics and refuses every peer that is not on the local network. A public
room is a different service with its own authority and auth, so it is not
implemented here — and the page knows: `__THEDOREY_DRIVE_ROOM__` unset means it
never guesses a room at the host's origin (`roomAtOrigin`), so a public page
does not log a refused connection on every visit. Setting `DRIVE_ROOM_URL` to a
`wss://` room that speaks the shell's protocol is the seam; nothing here is
required to provide one.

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
