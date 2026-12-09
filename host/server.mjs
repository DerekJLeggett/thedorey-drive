#!/usr/bin/env node
/**
 * The public host for `standalone/drive`.
 *
 * It does five things and deliberately nothing else:
 *
 * 1. serves the built page (with a SPA fallback and honest MIME types),
 * 2. answers `/config.js`, which is where the page learns what its host has,
 * 3. proxies ONE third-party read that a plain page cannot make itself: a
 *    brand logo from Google's favicon service, which refuses a browser's
 *    cross-origin `fetch` (measured 2026-12-06: the first roam from a browser
 *    logged `…/s2/favicons… blocked by CORS policy`). Never an open proxy —
 *    the URL is reduced to a host and a path that are compared, not trusted,
 * 4. runs a room, because the desktop shell's is LAN-only (see below),
 * 5. keeps a player's record — time in the room, points, laps, hits and a
 *    leaderboard — under an identity this host issues and the page never sees
 *    (`identity.mjs`, `stats.mjs`). A browser only gets a row by holding the
 *    cookie it was given; the numbers in it are the room's own.
 *
 * The two optional halves:
 *
 * - No AZ 511 traffic UNLESS a key is set. The feed needs a developer key, so
 *   it is read HERE and shaped by `az511.mjs` (a port of the shell's rules);
 *   the page then reads this host's `/api/az511/*` and the key never reaches
 *   the browser. With no key those routes answer `configured: false` and a
 *   sentence naming where keys come from. `DRIVE_TRAFFIC_API` points the page
 *   at a DIFFERENT base instead (an external proxy), which is why the routes
 *   below are documented rather than required:
 *
 *   GET  {DRIVE_TRAFFIC_API}/status  → {configured, source, note}
 *   GET  {DRIVE_TRAFFIC_API}/events  → Az511TrafficEvent[]
 *   GET  {DRIVE_TRAFFIC_API}/signs   → Az511MessageSign[]
 *   GET  {DRIVE_TRAFFIC_API}/alerts  → Az511Alert[]
 *
 * - And a ROOM, because the desktop shell's is LAN-only and a public page has
 *   no shell behind it. `room.mjs` is the free-for-all ported with the same
 *   physics and the same wire as `multiplayer.rs`; this file mounts it at
 *   `/room` (websocket) and `/room/status` (the lobby's plain read), and
 *   `DRIVE_ROOM_URL` names an external room instead. Without it the page draws
 *   its drive and says its host did not configure a room.
 *
 * Usage:  node server.mjs   (PORT=8090 HOST=0.0.0.0 node server.mjs)
 */
import { feed as az511Feed, status as az511Status } from './az511.mjs';
import { newPlayerKey, playerCookie, playerKeyOf } from './identity.mjs';
import { leaderboardBody, leaderboardHtml } from './leaderboard.mjs';
import { RoomHub, attachRoom } from './room.mjs';
import { StatsStore } from './stats.mjs';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const DIST = resolve(process.env.DRIVE_DIST ?? join(HERE, '..', 'drive', 'dist', 'drive', 'browser'));
const PORT = Number(process.env.PORT ?? 8090);
const HOST = process.env.HOST ?? '127.0.0.1';
const TRAFFIC_API = (process.env.DRIVE_TRAFFIC_API ?? '').trim();
const ROOM = (process.env.DRIVE_ROOM_URL ?? '').trim();
/** What the page is told its API base is: an external proxy, else this host. */
const API_BASE = TRAFFIC_API || '/api';
const AZ511_KEYED = Boolean((process.env.AZ511_API_KEY ?? '').trim());
/**
 * The room this host runs itself, unless one is configured elsewhere.
 *
 * `DRIVE_ROOM_URL` names an EXTERNAL room (a service with its own authority),
 * and then this host starts none — two rooms on one page is a lobby that reads
 * one and joins the other. `DRIVE_ROOM=0` switches the hosted room off without
 * naming a replacement, which is a host that draws a drive and no lobby.
 */
const ROOM_ENABLED = String(process.env.DRIVE_ROOM ?? '1') !== '0';
/**
 * The player record. On by default, because a leaderboard that nobody turned on
 * is the feature not existing; `DRIVE_STATS=0` is a host that keeps nothing.
 *
 * The default file lives beside the host so a bare `node server.mjs` writes
 * somewhere findable; a container points it at a mounted volume (`/app/data`),
 * which is what makes the record outlive a deploy.
 */
const STATS_ON = String(process.env.DRIVE_STATS ?? '1') !== '0';
const STATS_FILE = (process.env.DRIVE_STATS_FILE ?? join(HERE, 'data', 'stats.json')).trim();
const STATS = STATS_ON ? new StatsStore({ file: STATS_FILE }) : null;
const ROOM_HUB = ROOM_ENABLED && !ROOM ? new RoomHub({ stats: STATS }) : null;

const MIME = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.pbf': 'application/x-protobuf',
}));

/** The logo service, and only it: a host and a path, both compared literally. */
const LOGO_HOST = 'www.google.com';
const LOGO_PATH = '/s2/favicons';

const send = (res, status, type, body) => {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
};

/**
 * Whether the browser reached this host over TLS.
 *
 * Behind Caddy the socket is plain http, and `X-Forwarded-Proto` is the only
 * honest answer; locally there is no proxy and the socket knows. Both callers
 * need it: the socket URL (a page handed `ws://` on an https origin is blocked
 * as mixed content) and the identity cookie (a `Secure` cookie set over http is
 * refused, which would silently restart a player's record on every visit).
 */
const secureRequest = (request) => {
  const forwarded = String(request.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return forwarded ? forwarded === 'https' : Boolean(request.socket.encrypted);
};

/**
 * The room URL, built per request because it carries the host the page was
 * served from (a preview deployment, a proxy, an https origin all differ).
 *
 * The page's client swaps `ws` → `http` and asks `/status` on the same origin,
 * so the URL must be `ws(s)://<the host that served this page>/room` — never a
 * configured internal address the browser cannot reach.
 */
const roomUrlFor = (request) => {
  if (ROOM) {
    return ROOM;
  }
  if (!ROOM_HUB) {
    return '';
  }
  const host = request.headers.host ?? `${HOST}:${PORT}`;
  return `${secureRequest(request) ? 'wss' : 'ws'}://${host}/room`;
};

const configScript = (roomUrl) => {
  const globals = {
    __THEDOREY_DRIVE_ASSETS__: '/api',
    // This host serves the traffic shapes itself, so the base is its own `/api`
    // — which is also where the favicon proxy lives.
    __THEDOREY_DRIVE_API__: API_BASE,
    __THEDOREY_DRIVE_ROOM__: roomUrl,
  };
  const lines = Object.entries(globals).map(
    ([name, value]) => `window.${name} = ${JSON.stringify(value)};`,
  );
  return `${lines.join('\n')}\n`;
};

async function proxyLogo(request, response) {
  const raw = new URL(request.url ?? '/', `http://${request.headers.host ?? HOST}`).searchParams.get('url');
  if (!raw) {
    return send(response, 400, 'text/plain; charset=utf-8', 'no url');
  }
  let target;
  try {
    target = new URL(raw);
  } catch {
    return send(response, 400, 'text/plain; charset=utf-8', 'not a url');
  }
  // Exactly this service: a proxy anyone can point anywhere is a different
  // program, and this one exists for brand favicons only.
  if (target.protocol !== 'https:' || target.hostname !== LOGO_HOST || target.pathname !== LOGO_PATH) {
    return send(response, 403, 'text/plain; charset=utf-8', 'only the favicon service is proxied');
  }
  try {
    const upstream = await fetch(target, {
      headers: { accept: 'image/*', 'user-agent': 'TheDoreyDrive/0.1 (+standalone host)' },
      signal: AbortSignal.timeout(8_000),
    });
    if (!upstream.ok) {
      return send(response, 404, 'text/plain; charset=utf-8', `favicon service answered ${upstream.status}`);
    }
    const body = Buffer.from(await upstream.arrayBuffer());
    response.writeHead(200, {
      'content-type': upstream.headers.get('content-type') ?? 'image/png',
      'content-length': String(body.length),
      'cache-control': 'public, max-age=86400',
    });
    response.end(body);
  } catch (error) {
    send(response, 502, 'text/plain; charset=utf-8', `could not read the favicon: ${String(error)}`);
  }
}

function serveStatic(pathname, response) {
  const wanted = pathname === '/' ? '/index.html' : pathname;
  const file = normalize(join(DIST, wanted));
  // Never outside the build: a `..` that escapes is not a page.
  if (!file.startsWith(DIST + sep) && file !== DIST) {
    return false;
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    return false;
  }
  response.writeHead(200, {
    'content-type': MIME.get(extname(file).toLowerCase()) ?? 'application/octet-stream',
    // A hashed bundle may be cached for ever; everything else is checked.
    'cache-control': /[.-][a-z0-9]{8,}\./i.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  createReadStream(file).pipe(response);
  return true;
}

const server = createServer(async (request, response) => {
  // Cross-origin isolation, so the page's local Whisper can use threaded WASM
  // (SharedArrayBuffer) and WebGPU's compute path instead of the single-thread
  // fallback. Every asset this host serves is same-origin, and the page's map
  // and weather fetches are CORS reads; the one third-party image (Google's
  // favicon service) is already proxied under /api/logo, so require-corp does
  // not strand a resource.
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

  // The request line is whatever the client sent, and two ordinary shapes throw:
  // `GET // HTTP/1.1` parses as a protocol-relative URL with no host, and a bad
  // escape (`/%E0`) refuses to decode. Both were an uncaught `TypeError` that
  // ended the process — measured 2026-12-07, one `curl http://host//` killed the
  // deployed host and systemd had to restart it. An unreadable request is that
  // request's 400, never the room's.
  let url;
  let pathname;
  try {
    // A LEADING `//` must be collapsed before the parser sees it: to `new URL`
    // the target is protocol-relative, so `//` has no host and throws, while
    // `//config.js` silently names host `config.js` and serves the page — a
    // script answered with HTML, which is worse than the refusal it replaced.
    const target = (request.url ?? '/').replace(/^\/{2,}/, '/');
    url = new URL(target, `http://${request.headers.host ?? HOST}`);
    // Repeated slashes are one path: `//config.js` is a page request in HTTP's
    // grammar, and serving the page for it would be a script answered with HTML.
    pathname = decodeURIComponent(url.pathname).replace(/\/{2,}/g, '/');
  } catch {
    return send(response, 400, 'text/plain; charset=utf-8', 'bad request');
  }

  /**
   * Who this is, for the record — and only the record.
   *
   * A visitor without a key is given one here, on the page's own response, and
   * the websocket handshake carries it back automatically because it is
   * same-origin. Nothing in the game depends on it: a browser with cookies off
   * drives exactly as before and simply has no row to come back to. `/api/` is
   * skipped so a logo request or a bundle does not mint an identity.
   */
  let playerKey = STATS ? playerKeyOf(request) : null;
  if (STATS && !playerKey && request.method === 'GET' && !pathname.startsWith('/api/')) {
    playerKey = newPlayerKey();
    response.setHeader(
      'set-cookie',
      playerCookie(playerKey, { secure: secureRequest(request) }),
    );
  }

  if (pathname === '/config.js') {
    return send(response, 200, 'text/javascript; charset=utf-8', configScript(roomUrlFor(request)));
  }
  // The leaderboard: one plain page, and the same rows as JSON for anything
  // that would rather draw its own. Neither is a snapshot — it reads the
  // store, which is what the room wrote down.
  if (STATS && (pathname === '/leaderboard' || pathname === '/leaderboard.json')) {
    const body = leaderboardBody(STATS, {
      by: url.searchParams.get('by'),
      limit: url.searchParams.get('limit'),
      key: playerKey,
    });
    if (pathname === '/leaderboard.json') {
      return send(response, 200, 'application/json; charset=utf-8', JSON.stringify(body));
    }
    return send(response, 200, 'text/html; charset=utf-8', leaderboardHtml(body, { updatedMs: STATS.now() }));
  }
  // What this browser has done, without exposing anybody else's key: the
  // answer is by cookie, so there is nothing to forge and nothing to probe.
  if (STATS && pathname === '/stats') {
    const row = playerKey ? STATS.rowOf(playerKey) : null;
    return send(response, 200, 'application/json; charset=utf-8', JSON.stringify({
      known: Boolean(row),
      you: row
        ? {
            name: row.name,
            playedMs: row.playedMs,
            sessions: row.sessions,
            points: row.points,
            bestScore: row.bestScore,
            laps: row.laps,
            hits: row.hits,
            wrecks: row.wrecks,
            shots: row.shots,
            lastSeenMs: row.lastSeenMs,
          }
        : null,
    }));
  }
  // The lobby's read: who is in the room before joining it. Never a socket.
  if (pathname === '/room/status' && ROOM_HUB) {
    return send(response, 200, 'application/json; charset=utf-8', ROOM_HUB.statusJson());
  }
  if (pathname === '/health') {
    return send(response, 200, 'application/json; charset=utf-8', JSON.stringify({
      ok: existsSync(join(DIST, 'index.html')),
      dist: DIST,
      // "traffic" is whether a feed can ANSWER (a key or an external proxy),
      // not whether the routes exist: with no key they exist and say so.
      traffic: AZ511_KEYED || Boolean(TRAFFIC_API),
      az511: AZ511_KEYED,
      room: Boolean(ROOM || ROOM_HUB),
      // What the record is, or false when this host keeps none. The file is
      // named because "my leaderboard is empty" is usually "the volume is not
      // mounted where I think it is".
      stats: STATS ? { file: STATS.file, players: STATS.size } : false,
    }));
  }
  if (pathname.startsWith('/api/az511/')) {
    const kind = pathname.slice('/api/az511/'.length);
    if (kind === 'status') {
      return send(response, 200, 'application/json; charset=utf-8', JSON.stringify(az511Status()));
    }
    if (kind === 'events' || kind === 'signs' || kind === 'alerts') {
      try {
        const rows = await az511Feed(kind);
        return send(response, 200, 'application/json; charset=utf-8', JSON.stringify(rows));
      } catch (error) {
        // The page draws `error` verbatim: a status and a sentence a person can
        // act on, never a bare "failed".
        const code = Number(error?.status) || 502;
        return send(response, code, 'application/json; charset=utf-8', JSON.stringify({
          error: String(error?.message ?? error),
        }));
      }
    }
    return send(response, 404, 'application/json; charset=utf-8', JSON.stringify({
      error: `no AZ 511 feed named ${kind}`,
    }));
  }
  if (pathname === '/api/logo') {
    return proxyLogo(request, response);
  }
  if (serveStatic(pathname, response)) {
    return;
  }
  // A page route (`/drive`, a shareable corner) has no file of its own, and the
  // app routes nowhere — every path is the same page.
  if (request.method === 'GET' && !pathname.includes('.')) {
    if (serveStatic('/index.html', response)) {
      return;
    }
  }
  send(response, 404, 'text/plain; charset=utf-8', 'not found');
});

if (ROOM_HUB) {
  // The identity on a socket is the cookie the page was served with. It is not
  // in the join message: a page's claim about who it is would be worth nothing.
  attachRoom(server, ROOM_HUB, { keyOf: (request) => (STATS ? playerKeyOf(request) : null) });
}

/**
 * Stop the way a container stops: SIGTERM, then write the room down.
 *
 * A session that is still being driven is in memory and nowhere else; without
 * this, every `docker compose up` would quietly forget the last few minutes of
 * whoever was playing. The timer is the escape hatch for a socket that will not
 * finish, so a shutdown cannot hang a deploy.
 */
const shutdown = () => {
  ROOM_HUB?.stop();
  STATS?.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2_000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(PORT, HOST, () => {
  console.log(`drive host on http://${HOST}:${PORT}`);
  console.log(`  dist:    ${DIST}${existsSync(join(DIST, 'index.html')) ? '' : '  (NOT BUILT — npm run build in drive/)'}`);
  console.log(`  traffic: ${TRAFFIC_API ? `proxied from ${TRAFFIC_API}` : AZ511_KEYED ? 'AZ 511 via AZ511_API_KEY' : 'no key — the page says the feed is not configured'}`);
  console.log(
    `  room:    ${ROOM || (ROOM_HUB ? `ws://${HOST}:${PORT}/room (this host)` : 'off')}`,
  );
  console.log(
    `  stats:   ${STATS ? `${STATS.size} players in ${STATS.file}` : 'off'}`,
  );
  console.log(`  logos:   /api/logo → ${LOGO_HOST}${LOGO_PATH}`);
});
