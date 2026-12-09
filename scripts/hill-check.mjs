#!/usr/bin/env node
/**
 * A fast car must leave a crest.
 *
 * The unit tests drive `stepHillAir` over invented ground; this drives the page
 * on a real hill and reads the page's own state. It exists because the first
 * version of the step passed its tests and never launched on real terrain: the
 * map's DEM repeats a height for several frames and then jumps, so a crest was
 * invisible frame to frame. Only a page on a hill can see that.
 *
 * It runs the DEV server rather than the built page, because the built bundle
 * has no `window.ng` to place the car or read its signals with. The page code
 * that flies the crest is the same in both builds.
 *
 * The ground is a STUB, in the shape the map's DEM really has: a plateau, one
 * step, another plateau, then a step down. That is the regression, and a stub
 * keeps the check deterministic — a real hill also has the page building city
 * blocks around it, which can hold a software-rendered main thread for seconds
 * and turn a crest into a timeout (measured 2026-12-09).
 *
 *   node scripts/hill-check.mjs                 # serves on 127.0.0.1:4301
 *   node scripts/hill-check.mjs --base http://127.0.0.1:4300
 *
 * Needs Playwright with Chromium (`npm i --no-save playwright` in drive/, then
 * `npx playwright install chromium`) and the map's terrain tiles, which is the
 * same network the page itself uses.
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

function loadPlaywright() {
  const candidates = [
    'playwright',
    resolve(root, '../frontend/node_modules/playwright'),
    resolve(root, 'drive/node_modules/playwright'),
    process.env.PLAYWRIGHT_MODULE,
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      // Try the next place a browser might be installed.
    }
  }
  throw new Error(
    'playwright is not installed: npm i --no-save playwright && npx playwright install chromium',
  );
}

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
const base = option('base', 'http://127.0.0.1:4301');

/** A straight saved street in Phoenix, so the start asks no map service. */
const STAND = { lat: 33.44821, lon: -112.074 };
const roadPoints = [];
for (let index = 0; index <= 120; index += 1) {
  roadPoints.push({ lat: STAND.lat, lon: STAND.lon + ((index - 60) * 0.00002) });
}
const savedRoad = [
  {
    key: `${STAND.lat.toFixed(3)},${STAND.lon.toFixed(3)}`,
    atMs: Date.now(),
    road: {
      name: 'Crest test street',
      highway: 'residential',
      points: roadPoints,
      distanceM: 260,
      segments: [{ fromM: 0, name: 'Crest test street', highway: 'residential' }],
      startDistanceM: 5,
      pois: [],
      green: [],
      intersections: [],
      exits: [],
      furniture: [],
    },
  },
];

let server = null;
async function startServer() {
  if (args.includes('--base')) {
    return;
  }
  const target = new URL(base);
  const port = target.port || '4301';
  const cli = resolve(root, 'drive/node_modules/@angular/cli/bin/ng.js');
  if (!existsSync(cli)) {
    throw new Error(`the Angular CLI is not installed at ${cli} — run npm ci in drive/`);
  }
  // Bind the name the check will ask for: the CLI's default is the localhost
  // name, which can resolve to ::1 where this asks 127.0.0.1.
  server = spawn(process.execPath, [cli, 'serve', '--port', port, '--host', target.hostname], {
    cwd: resolve(root, 'drive'),
    env: { ...process.env, BROWSER: 'none' },
    stdio: 'ignore',
  });
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (server.exitCode !== null) {
      throw new Error(`the dev server exited with ${server.exitCode}`);
    }
    try {
      const answer = await fetch(`${base}/`);
      if (answer.ok) return;
    } catch {
      // Not up yet.
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`the dev server never answered on ${base}`);
}

function stopServer() {
  if (!server || server.exitCode !== null) {
    return;
  }
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    server.kill('SIGTERM');
  }
}

/**
 * A crest the car reaches in half a second: 100 m for 6 m, one step to 101.6,
 * another to 103.2, then the ground falls back to 101.6. That is the DEM's own
 * shape, and it is a crest the old frame-to-frame read could not see.
 */
const HILL_CREST = () => {
  const component = window.ng?.getComponent(document.querySelector('app-drive'));
  if (!component) {
    return { ready: false };
  }
  // Wherever the street started, climb north from here: moving the car would
  // also make the page repaint a different city block, which is the cost this
  // check does not want to pay.
  const baseLat = component.driveLat();
  component.soloFlying.set(false);
  component.flightAltitude.set(0);
  component.running.set(false);
  component.speed.set(0);
  component.driveBearing.set(0);
  component.hillAir = {
    airborne: false,
    altitudeM: 0,
    climbMps: 0,
    groundM: null,
    riseMps: 0,
    distanceM: 0,
    samples: [],
  };
  component.groundHeight = (lat) => {
    const north = (lat - baseLat) * 111_320;
    if (north < 6) return 100;
    if (north < 14) return 101.6;
    if (north < 22) return 103.2;
    return 101.6;
  };
  return { ready: true };
};

/** What the page believes about the car, in its own signals. */
const READ = () => {
  const component = window.ng?.getComponent(document.querySelector('app-drive'));
  if (!component) {
    return null;
  }
  return {
    running: component.running(),
    speed: Math.round(component.speed()),
    airborne: component.hillAir.airborne,
    altitudeM: Math.round(component.hillAltitude() * 100) / 100,
    groundM: component.hillAir.groundM,
    air: component.hopText(),
  };
};

let browser = null;
try {
  await startServer();
  const { chromium } = loadPlaywright();
  browser = await chromium.launch({ headless: true });
  // A small frame on purpose: a software WebGL runner draws this scene slowly,
  // and the crest is a simulation question, not a picture one.
  const page = await browser.newPage({ viewport: { width: 480, height: 320 } });
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`console: ${message.text().slice(0, 160)}`);
  });
  await page.addInitScript((saved) => {
    localStorage.setItem('thedorey.drive.roam', JSON.stringify(saved));
  }, savedRoad);
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded', timeout: 120_000 });
  await page.waitForFunction(
    () => Boolean(window.ng?.getComponent(document.querySelector('app-drive'))?.cityMap),
    null,
    { timeout: 120_000 },
  );

  // A route first: a drive tick with an empty sequence is a different bug, and
  // this check is about the crest. The saved street answers for this corner.
  await page.evaluate(async () => {
    const component = window.ng.getComponent(document.querySelector('app-drive'));
    await component.startSolo('drive');
  });
  await page.waitForFunction(
    () => (window.ng.getComponent(document.querySelector('app-drive'))?.sequence?.() ?? []).length > 4,
    null,
    { timeout: 120_000 },
  );
  // Let the street's own paint settle, then put the crest under the car.
  await page.waitForTimeout(12_000);

  await page.evaluate(HILL_CREST);
  await page.evaluate(() => {
    const component = window.ng.getComponent(document.querySelector('app-drive'));
    component.speed.set(58);
    component.running.set(true);
    component.hold('throttle', true);
  });

  let peak = { altitudeM: 0, airborne: false, air: null };
  const startedAt = Date.now();
  const deadline = startedAt + 40_000;
  let last = null;
  while (Date.now() < deadline) {
    await page.waitForTimeout(100);
    // A frame that builds blocks can block the page for seconds; a read that
    // cannot answer is not a failed crest, it is a frame still being painted.
    last = await Promise.race([
      page.evaluate(READ),
      new Promise((resolve) => setTimeout(() => resolve(null), 3_000)),
    ]);
    if (last && last.altitudeM > peak.altitudeM) peak = last;
    if (last?.air) break;
    // A car that has stopped on the flat is not going to meet a crest.
    if (last && last.speed === 0 && last.altitudeM === 0 && Date.now() - startedAt > 5_000) break;
  }
  await page.evaluate(() => {
    const component = window.ng.getComponent(document.querySelector('app-drive'));
    component.hold('throttle', false);
    component.running.set(false);
  });

  console.log('hill-check', JSON.stringify({ peak, last }));
  if (!peak.air || !peak.airborne || peak.altitudeM < 1) {
    throw new Error(
      `the car never left the crest (last ${JSON.stringify(last)}, problems ${JSON.stringify(
        problems.slice(0, 3),
      )}) — expected a HUD air line`,
    );
  }
  console.log(`hill-check: OK — the HUD read "${peak.air}" over the crest`);
} catch (error) {
  const message = String(error?.message ?? error);
  console.error('hill-check: error:', message);
  // A job's log needs a token to read; an annotation is readable in the build.
  if (process.env.GITHUB_ACTIONS) {
    console.log(`::error title=hill-check::${message.replace(/\r?\n/g, ' ').slice(0, 900)}`);
  }
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  stopServer();
}
