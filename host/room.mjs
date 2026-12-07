/**
 * The public room: the same free-for-all the desktop app runs, hosted.
 *
 * The desktop room (`src-tauri/src/multiplayer.rs`) owns the physics and binds
 * the LAN. A page served by this host has no shell behind it, so the room has to
 * be here — and it must speak the SAME wire, because the page is the same page:
 *
 *   client → {kind:'join', name, resumeToken, route, mode}
 *            {kind:'input', throttle, brake, steering, fire, rise, lower, seq}
 *            {kind:'leave'}
 *   server → {kind:'hello', playerId, resumeToken, world:<snapshot + route>}
 *            {kind:'snapshot', tick, players, shots, splats}
 *   lobby  → GET /room/status → {room, players:[{name, mode, altitude}], route, tick}
 *
 * The route travels in `hello`, NOT in every tick. It is up to 400 points and
 * is fixed once the room has one, so putting it in the tick made it 75% of a
 * 24-player snapshot and 97% of a solo one — measured 2026-12-06, 21 KB per
 * player per tick, ~3.4 Mbit/s of egress per client for a street that never
 * moved. A tick carries it only on the tick where the room's route is new (the
 * first player to bring a street may arrive after someone is already seated),
 * and the page treats an absent `route` as "unchanged".
 *
 * The physics is a literal port of the Rust: the same speed integration
 * (20 / 42 / 7 mph per second, ceiling 120 driving and 180 flying), the same
 * arcade steering (wheel winds on at 3.2/s and self-centres at 6/s, yaw eases
 * with speed, a fast corner carries up to 20° of slip), the same checkpoint
 * laps, and the same paintballs (60 m/s at 3°, a 38 m reach, a swept 3.2 m hit
 * test in a 2.6 m height band, 34 damage, respawn after 3 s). Keep this file and
 * `multiplayer.rs` in step or a pedal will feel different in a room — the Rust
 * itself carries that warning above `MAX_SPEED_MPH`, and a page is the same
 * page whichever authority it drives under.
 *
 * What is deliberately DIFFERENT from the shell's room:
 *
 * - The socket IS the player's liveness. There is no LAN peer check, because a
 *   public room is the point; abuse control is a deployment's business (a
 *   reverse proxy, a rate limit), not a protocol baked into the tick.
 * - Nothing is persisted. A restart is an empty room, exactly as the shell's is.
 */
import { randomBytes } from 'node:crypto';

import { acceptWebSocket } from './websocket.mjs';

export const TICK_MS = 50;
export const GRACE_MS = 15_000;
export const MAX_PLAYERS = 24;
export const MAX_SPEED_MPH = 120;
export const FLY_MAX_SPEED_MPH = 180;
export const FLY_START_ALT_M = 70;
export const FLY_MIN_ALT_M = 12;
export const FLY_MAX_ALT_M = 300;
export const CLIMB_MPS = 24;
export const STEER_RATE_PER_SEC = 3.2;
export const STEER_RETURN_PER_SEC = 6.0;
export const YAW_DEG_PER_SEC = 58;
export const YAW_FLOOR_MPS = 2.6;
export const YAW_HALF_MPS = 34;
export const SLIP_DEG = 20;
export const SLIP_FROM_MPS = 7.5;
export const SLIP_FULL_MPS = 24;
export const SHOT_RANGE_M = 38;
export const RESPAWN_MS = 3_000;
export const SHOT_SPEED_MPS = 60;
export const SHOT_PITCH_DEG = 3;
export const SHOT_GRAVITY_MPS2 = 9.81;
export const MUZZLE_HEIGHT_M = 1.15;
export const SHOT_HIT_RADIUS_M = 3.2;
export const SHOT_HIT_HEIGHT_M = 2.6;
export const AIM_CONE_DEG = 9;
export const SHOT_LIFETIME_S = 1.5;
export const SHOT_COOLDOWN_TICKS = 9;
export const SHOT_LIFETIME_TICKS = 30;
export const SPLAT_LIFETIME_TICKS = 50;
export const HIT_DAMAGE = 34;
export const POINTS_PER_HIT = 1;
export const POINTS_PER_WRECK = 5;
export const LAP_POINTS = 3;
export const CHECKPOINT_RADIUS_M = 9;

const deg = (degrees) => (degrees * Math.PI) / 180;
const norm360 = (degrees) => ((degrees % 360) + 360) % 360;

/** `fly`/`flying` is a plane; anything else, including nothing, is a car. */
export function modeOf(raw) {
  const word = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return word === 'fly' || word === 'flying' ? 'fly' : 'drive';
}

/** The page's own rule: 18 characters, whitespace collapsed, never empty. */
export function cleanName(input) {
  const name = String(input ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 18);
  return name || 'Driver';
}

export function integrateTo(speed, throttle, brake, dt, ceiling) {
  const delta = brake ? -42.0 : throttle ? 20.0 : -7.0;
  return Math.min(Math.max(speed + delta * dt, 0), ceiling);
}

export function climbToward(altitude, rise, lower, dt) {
  const rate = rise ? CLIMB_MPS : lower ? -CLIMB_MPS : 0;
  return Math.min(Math.max(altitude + rate * dt, FLY_MIN_ALT_M), FLY_MAX_ALT_M);
}

export function steerToward(steer, target, dt) {
  const start = Math.min(Math.max(steer, -1), 1);
  const want = Math.min(Math.max(target, -1), 1);
  const centring = want === 0 || (start !== 0 && Math.sign(start) !== Math.sign(want));
  const rate = centring ? STEER_RETURN_PER_SEC : STEER_RATE_PER_SEC;
  const delta = want - start;
  const step = rate * dt;
  if (Math.abs(delta) <= step) {
    return want;
  }
  return start + Math.sign(delta) * step;
}

export function yawShare(mps) {
  const speed = Math.abs(mps);
  const rolling = Math.min(Math.max(speed / YAW_FLOOR_MPS, 0), 1);
  return rolling / (1 + speed / YAW_HALF_MPS);
}

export function slipShare(mps) {
  const speed = Math.abs(mps);
  return Math.min(Math.max((speed - SLIP_FROM_MPS) / (SLIP_FULL_MPS - SLIP_FROM_MPS), 0), 1);
}

export function slipDeg(steer, mps) {
  const sign = mps < 0 ? -1 : 1;
  return Math.min(Math.max(steer, -1), 1) * SLIP_DEG * slipShare(mps) * sign;
}

/** Metres along a bearing, using the same flat-earth local frame as the shell. */
export function offset(lat, lon, metres, bearing) {
  const angle = deg(bearing);
  const north = metres * Math.cos(angle);
  const east = metres * Math.sin(angle);
  const cos = Math.max(Math.abs(Math.cos(deg(lat))), 0.01);
  return [lat + north / 111_320, lon + east / (111_320 * cos)];
}

export function distanceM(aLat, aLon, bLat, bLon) {
  const dLat = deg(bLat - aLat);
  const dLon = deg(bLon - aLon);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(deg(aLat)) * Math.cos(deg(bLat)) * Math.sin(dLon / 2) ** 2;
  return 6_371_000 * 2 * Math.asin(Math.min(Math.sqrt(a), 1));
}

export function bearingTo(lat, lon, targetLat, targetLon) {
  const fromLat = deg(lat);
  const toLat = deg(targetLat);
  const dLon = deg(targetLon - lon);
  const east = Math.sin(dLon) * Math.cos(toLat);
  const north = Math.cos(fromLat) * Math.sin(toLat) - Math.sin(fromLat) * Math.cos(toLat) * Math.cos(dLon);
  return norm360((Math.atan2(east, north) * 180) / Math.PI);
}

export function routeBearing(first, next) {
  return first && next ? bearingTo(first.lat, first.lon, next.lat, next.lon) : 0;
}

export function angleDelta(a, b) {
  return Math.abs(((b - a + 540) % 360) - 180);
}

/** The page's own route filter: finite, on the earth, at most 400 points. */
export function validRoute(route) {
  if (!Array.isArray(route)) {
    return [];
  }
  return route
    .filter(
      (point) =>
        point &&
        Number.isFinite(point.lat) &&
        Number.isFinite(point.lon) &&
        Math.abs(point.lat) <= 85 &&
        Math.abs(point.lon) <= 180,
    )
    .slice(0, 400)
    .map((point) => ({ lat: point.lat, lon: point.lon }));
}

/** Five checkpoints along the route, the last being its end. */
export function checkpointIndices(route) {
  const last = Math.max(route.length - 1, 0);
  const step = Math.ceil(route.length / 5);
  const out = [];
  for (let part = 1; part <= 4; part += 1) {
    const index = Math.min(part * step, last);
    if (index > 0) {
      out.push(index);
    }
  }
  out.push(last);
  return out.filter((index, at) => at === 0 || index !== out[at - 1]);
}

export function createRoom() {
  return {
    tick: 0,
    route: [],
    nextId: 0,
    nextShot: 0,
    players: new Map(),
    shots: [],
    splats: [],
  };
}

function playerRecord(id, name, lat, lon, bearing, mode) {
  return {
    id,
    name,
    lat,
    lon,
    bearing,
    speedMph: 0,
    mode,
    altitude: mode === 'fly' ? FLY_START_ALT_M : 0,
    health: 100,
    score: 0,
    lap: 0,
    checkpoint: 0,
    connected: true,
  };
}

function defaultInput() {
  return {
    throttle: false,
    brake: false,
    steering: 0,
    fire: false,
    rise: false,
    lower: false,
    seq: 0,
  };
}

/**
 * Add a player (or resume one by token). Null when the room is full.
 *
 * A resumed token keeps the id, the score and the position, which is what makes
 * a reload a reconnect rather than a new car.
 */
export function enter(room, join, nowMs) {
  const token = typeof join?.resumeToken === 'string' ? join.resumeToken : null;
  if (token) {
    for (const [id, live] of room.players) {
      if (live.resumeToken === token) {
        live.player.connected = true;
        live.lastSeenMs = nowMs;
        return { id, resumeToken: token };
      }
    }
  }
  if (room.players.size >= MAX_PLAYERS) {
    return null;
  }
  room.nextId += 1;
  const id = `p${room.nextId}`;
  const name = cleanName(join?.name);
  const mode = modeOf(join?.mode);
  const incoming = validRoute(join?.route);
  const start = room.route[0] ?? incoming[0];
  if (!room.route.length && incoming.length >= 2) {
    room.route = incoming;
  }
  const resumeToken = `${room.nextId.toString(16)}-${randomBytes(8).toString('hex')}`;
  const player = playerRecord(
    id,
    name,
    start ? start.lat : 0,
    start ? start.lon : 0,
    routeBearing(room.route[0], room.route[1]),
    mode,
  );
  room.players.set(id, {
    player,
    resumeToken,
    input: defaultInput(),
    steer: 0,
    lastSeenMs: nowMs,
    lastShot: null,
    deadAtMs: null,
  });
  return { id, resumeToken };
}

/** An input packet wins only when its sequence is not older than the stored one. */
export function applyInput(room, id, message, nowMs) {
  const live = room.players.get(id);
  if (!live || !message || message.kind !== 'input') {
    return;
  }
  const seq = Number(message.seq);
  if (!Number.isFinite(seq) || seq < live.input.seq) {
    return;
  }
  live.input = {
    throttle: Boolean(message.throttle),
    brake: Boolean(message.brake),
    steering: Number.isFinite(Number(message.steering))
      ? Math.min(Math.max(Number(message.steering), -1), 1)
      : 0,
    fire: Boolean(message.fire),
    rise: Boolean(message.rise),
    lower: Boolean(message.lower),
    seq,
  };
  live.lastSeenMs = nowMs;
}

/** A disconnect is not a removal: the player is kept for the grace window so a
 *  reload can resume the same car. */
export function leave(room, id, nowMs) {
  const live = room.players.get(id);
  if (!live) {
    return;
  }
  live.player.connected = false;
  live.lastSeenMs = nowMs;
}

function segmentDistanceM(fromLat, fromLon, toLat, toLon, lat, lon) {
  const cos = Math.max(Math.abs(Math.cos(deg(fromLat))), 0.01);
  const bx = (toLon - fromLon) * 111_320 * cos;
  const by = (toLat - fromLat) * 111_320;
  const px = (lon - fromLon) * 111_320 * cos;
  const py = (lat - fromLat) * 111_320;
  const length2 = bx * bx + by * by;
  const t = length2 <= 1e-9 ? 0 : Math.min(Math.max((px * bx + py * by) / length2, 0), 1);
  return Math.hypot(px - bx * t, py - by * t);
}

/** When a ball meets a constant-velocity target, or null. */
export function interceptSeconds(dx, dy, vx, vy, speed) {
  const a = vx * vx + vy * vy - speed * speed;
  const b = 2 * (dx * vx + dy * vy);
  const c = dx * dx + dy * dy;
  const usable = (t) => (Number.isFinite(t) && t > 0 && t <= SHOT_LIFETIME_S ? t : null);
  if (Math.abs(a) < 1e-6) {
    return Math.abs(b) < 1e-9 ? null : usable(-c / b);
  }
  const discriminant = b * b - 4 * a * c;
  if (discriminant < 0) {
    return null;
  }
  const root = Math.sqrt(discriminant);
  const candidates = [(-b - root) / (2 * a), (-b + root) / (2 * a)]
    .map(usable)
    .filter((value) => value !== null);
  return candidates.length ? Math.min(...candidates) : null;
}

/** The intercept point for aim assist: the target in the cone, where it will be. */
export function aimPoint(room, shooterId, altitude, lat, lon, bearing) {
  let best = null;
  for (const [id, live] of room.players) {
    if (id === shooterId || live.deadAtMs !== null) {
      continue;
    }
    if (Math.abs(altitude - live.player.altitude) > SHOT_HIT_HEIGHT_M) {
      continue;
    }
    const distance = distanceM(lat, lon, live.player.lat, live.player.lon);
    if (distance > SHOT_RANGE_M) {
      continue;
    }
    const angle = bearingTo(lat, lon, live.player.lat, live.player.lon);
    if (angleDelta(bearing, angle) > AIM_CONE_DEG) {
      continue;
    }
    if (!best || distance < best.distance) {
      best = { distance, id };
    }
  }
  if (!best) {
    return offset(lat, lon, SHOT_RANGE_M, bearing);
  }
  const target = room.players.get(best.id);
  if (!target) {
    return offset(lat, lon, SHOT_RANGE_M, bearing);
  }
  const speed = target.player.speedMph * 0.44704;
  const east = speed * Math.sin(deg(target.player.bearing));
  const north = speed * Math.cos(deg(target.player.bearing));
  const cos = Math.max(Math.abs(Math.cos(deg(lat))), 0.01);
  const dx = (target.player.lon - lon) * 111_320 * cos;
  const dy = (target.player.lat - lat) * 111_320;
  const flight = Math.min(
    interceptSeconds(dx, dy, east, north, SHOT_SPEED_MPS) ?? best.distance / SHOT_SPEED_MPS,
    SHOT_LIFETIME_S,
  );
  return offset(target.player.lat, target.player.lon, speed * flight, target.player.bearing);
}

/** Every held trigger spawns one ball, on the 450 ms cooldown. */
export function fireShots(room) {
  const ready = [];
  for (const [id, live] of room.players) {
    if (!live.input.fire || live.deadAtMs !== null) {
      continue;
    }
    if (live.lastShot !== null && room.tick - live.lastShot < SHOT_COOLDOWN_TICKS) {
      continue;
    }
    ready.push([id, live.player.lat, live.player.lon, live.player.bearing, live.player.altitude]);
  }
  for (const [id, lat, lon, bearing, altitude] of ready) {
    const shooter = room.players.get(id);
    if (shooter) {
      shooter.lastShot = room.tick;
    }
    const [aimLat, aimLon] = aimPoint(room, id, altitude, lat, lon, bearing);
    const heading = bearingTo(lat, lon, aimLat, aimLon);
    const horizontal = SHOT_SPEED_MPS * Math.cos(deg(SHOT_PITCH_DEG));
    room.nextShot += 1;
    room.shots.push({
      id: room.nextShot,
      shooter: id,
      lat,
      lon,
      altitude: altitude + MUZZLE_HEIGHT_M,
      east: horizontal * Math.sin(deg(heading)),
      north: horizontal * Math.cos(deg(heading)),
      up: SHOT_SPEED_MPS * Math.sin(deg(SHOT_PITCH_DEG)),
      bornTick: room.tick,
    });
  }
  if (room.shots.length > 96) {
    room.shots.splice(0, room.shots.length - 96);
  }
}

/** Advance every ball, break the ones that hit, drop the ones that land. */
export function stepShots(room, dt, nowMs) {
  const tick = room.tick;
  room.splats = room.splats.filter((splat) => tick - splat.atTick <= SPLAT_LIFETIME_TICKS);
  const landed = [];
  for (const ball of room.shots) {
    const previousLat = ball.lat;
    const previousLon = ball.lon;
    const speed = Math.hypot(ball.east, ball.north);
    if (speed > 1e-9) {
      const heading = norm360((Math.atan2(ball.east, ball.north) * 180) / Math.PI);
      const [lat, lon] = offset(ball.lat, ball.lon, speed * dt, heading);
      ball.lat = lat;
      ball.lon = lon;
    }
    ball.altitude += ball.up * dt;
    ball.up -= SHOT_GRAVITY_MPS2 * dt;
    let hit = null;
    if (ball.altitude >= -0.3) {
      let nearest = SHOT_HIT_RADIUS_M;
      for (const [id, live] of room.players) {
        if (id === ball.shooter || live.deadAtMs !== null) {
          continue;
        }
        if (Math.abs(ball.altitude - live.player.altitude) > SHOT_HIT_HEIGHT_M) {
          continue;
        }
        const away = segmentDistanceM(
          previousLat,
          previousLon,
          ball.lat,
          ball.lon,
          live.player.lat,
          live.player.lon,
        );
        if (away <= nearest) {
          nearest = away;
          hit = id;
        }
      }
    }
    const expired = ball.altitude <= 0 || tick - ball.bornTick >= SHOT_LIFETIME_TICKS;
    if (hit || expired) {
      landed.push([ball.id, ball.shooter, hit, ball.lat, ball.lon]);
    }
  }
  for (const [shotId, shooterId, victimId, lat, lon] of landed) {
    room.shots = room.shots.filter((ball) => ball.id !== shotId);
    if (!victimId) {
      continue;
    }
    const victim = room.players.get(victimId);
    if (!victim) {
      continue;
    }
    victim.player.health = Math.max(0, victim.player.health - HIT_DAMAGE);
    const wrecked = victim.player.health === 0;
    if (wrecked) {
      victim.deadAtMs = nowMs;
    }
    const shooter = room.players.get(shooterId);
    if (shooter) {
      shooter.player.score += POINTS_PER_HIT + (wrecked ? POINTS_PER_WRECK : 0);
    }
    room.splats.push({ id: shotId, shooter: shooterId, victim: victimId, lat, lon, atTick: tick });
  }
}

export function updateCheckpoints(room) {
  if (room.route.length < 3) {
    return;
  }
  const checkpoints = checkpointIndices(room.route);
  for (const live of room.players.values()) {
    if (live.deadAtMs !== null || modeOf(live.player.mode) !== 'drive') {
      continue;
    }
    const index = checkpoints[Math.min(live.player.checkpoint, checkpoints.length - 1)];
    const point = room.route[index];
    if (!point) {
      continue;
    }
    if (distanceM(live.player.lat, live.player.lon, point.lat, point.lon) <= CHECKPOINT_RADIUS_M) {
      live.player.checkpoint += 1;
      if (live.player.checkpoint >= checkpoints.length) {
        live.player.lap += 1;
        live.player.score += LAP_POINTS;
        live.player.checkpoint = 0;
        const [start, next] = room.route;
        if (start && next) {
          live.player.lat = start.lat;
          live.player.lon = start.lon;
          live.player.bearing = routeBearing(start, next);
          live.player.speedMph = 0;
        }
      }
    }
  }
}

/** One fixed 50 ms step of the whole room. */
export function stepRoom(room, nowMs) {
  room.tick += 1;
  const dt = TICK_MS / 1000;
  for (const [id, live] of room.players) {
    if (nowMs - live.lastSeenMs > GRACE_MS) {
      room.players.delete(id);
    }
  }
  for (const live of room.players.values()) {
    if (live.deadAtMs !== null) {
      if (nowMs - live.deadAtMs >= RESPAWN_MS) {
        live.player.health = 100;
        live.player.altitude = modeOf(live.player.mode) === 'fly' ? FLY_START_ALT_M : 0;
        const [start, next] = room.route;
        if (start) {
          live.player.lat = start.lat;
          live.player.lon = start.lon;
          live.player.bearing = routeBearing(start, next);
        }
        live.deadAtMs = null;
      } else {
        continue;
      }
    }
    const mode = modeOf(live.player.mode);
    const ceiling = mode === 'fly' ? FLY_MAX_SPEED_MPH : MAX_SPEED_MPH;
    const speed = integrateTo(
      live.player.speedMph,
      live.input.throttle,
      live.input.brake,
      dt,
      ceiling,
    );
    if (mode === 'fly') {
      live.player.altitude = climbToward(
        live.player.altitude,
        live.input.rise,
        live.input.lower,
        dt,
      );
    } else {
      live.player.altitude = 0;
    }
    live.steer = steerToward(live.steer, live.input.steering, dt);
    const mps = speed * 0.44704;
    const yaw = live.steer * YAW_DEG_PER_SEC * yawShare(mps) * (mps > 0 ? 1 : 0);
    live.player.bearing = norm360(live.player.bearing + yaw * dt);
    const travel = norm360(live.player.bearing - slipDeg(live.steer, mps));
    const [lat, lon] = offset(live.player.lat, live.player.lon, mps * dt, travel);
    live.player.lat = lat;
    live.player.lon = lon;
    live.player.speedMph = speed;
  }
  updateCheckpoints(room);
  fireShots(room);
  stepShots(room, dt, nowMs);
}

/**
 * The wire snapshot the page draws, sorted the way the scoreboard is.
 *
 * No `route`: see the file's header for what that cost, and `world()` for the
 * one message that still carries it.
 */
export function snapshot(room) {
  const players = [...room.players.values()]
    .map((live) => ({ ...live.player }))
    .sort(
      (left, right) =>
        right.score - left.score ||
        right.lap - left.lap ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
  return {
    kind: 'snapshot',
    tick: room.tick,
    players,
    shots: room.shots.map((ball) => ({
      id: ball.id,
      shooter: ball.shooter,
      lat: ball.lat,
      lon: ball.lon,
      altitude: ball.altitude,
    })),
    splats: room.splats.map((splat) => ({
      id: splat.id,
      shooter: splat.shooter,
      victim: splat.victim,
      lat: splat.lat,
      lon: splat.lon,
      ageMs: (room.tick - splat.atTick) * TICK_MS,
    })),
  };
}

/** The joiner's world: a snapshot plus the route the ticks will not repeat. */
export function world(room) {
  return {
    ...snapshot(room),
    route: room.route.map((point) => ({ lat: point.lat, lon: point.lon })),
  };
}

/**
 * The lobby's read: who is here and how they came in.
 *
 * Sorted by name so two reads of one room are one document (the shell's rule),
 * and it carries no resume token — this is a public read.
 */
export function statusBody(room) {
  const players = [...room.players.values()]
    .map((live) => ({
      name: live.player.name,
      mode: live.player.mode,
      altitude: live.player.altitude,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
  return {
    room: 'free-for-all',
    players,
    route: room.route.length,
    tick: room.tick,
  };
}

/**
 * The room's clock and its subscribers.
 *
 * The tick advances the simulation whether or not anyone is listening (a lap
 * timer must not stop because a tab was hidden), and `subscribe` hands every
 * tick's JSON to each connection — one serialisation per tick, not one per
 * player.
 */
export class RoomHub {
  constructor({ tickMs = TICK_MS, now = Date.now, room = createRoom() } = {}) {
    this.tickMs = tickMs;
    this.now = now;
    this.room = room;
    this.listeners = new Set();
    this.timer = null;
    /** The route array the last message carried: never send one twice. */
    this.routeSent = null;
  }

  start() {
    if (this.timer) {
      return this;
    }
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.timer.unref?.();
    return this;
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  tick() {
    stepRoom(this.room, this.now());
    const body = this.snapshotJson();
    for (const listener of this.listeners) {
      try {
        listener(body);
      } catch {
        /* one dead socket must not stop the room */
      }
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  enter(join) {
    return enter(this.room, join, this.now());
  }

  input(id, message) {
    applyInput(this.room, id, message, this.now());
  }

  leave(id) {
    leave(this.room, id, this.now());
  }

  /**
   * A tick's body, carrying the route only on the tick where it is new.
   *
   * A room with a replaced route (the first player to bring a street arrived
   * after someone was already seated) heals itself here: the change is detected
   * by the array's identity, so it costs one comparison per tick and nothing
   * per listener — the body is still serialised exactly once.
   */
  snapshotJson() {
    const fresh = this.room.route !== this.routeSent;
    this.routeSent = this.room.route;
    return JSON.stringify(fresh ? world(this.room) : snapshot(this.room));
  }

  /** The joiner's first message body, which always carries the route. */
  worldJson() {
    this.routeSent = this.room.route;
    return JSON.stringify(world(this.room));
  }

  statusJson() {
    return JSON.stringify(statusBody(this.room));
  }
}

/**
 * Wire a room onto an http server: `GET /room/status` plus a websocket upgrade
 * on `path`.
 *
 * The first text frame must be the join (the page sends it from the socket's
 * `open`), and everything after it is input or leave. The hello carries the
 * room's current world — cars AND route, so a joiner draws the street and the
 * other cars before the next tick — and no later message repeats the route.
 */
export function attachRoom(server, hub, { path = '/room' } = {}) {
  // Attaching a room RUNS it. A host that mounts a room and forgets this one
  // line seats every joiner and then never sends a snapshot — a lobby that
  // looks connected and cannot move a car. `start()` is idempotent.
  hub.start();
  server.on('upgrade', (request, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(request.url ?? '/', 'http://room').pathname;
    } catch {
      pathname = '';
    }
    if (pathname !== path) {
      socket.destroy();
      return;
    }
    const state = { id: null, unsubscribe: null, welcomed: false };
    const connection = acceptWebSocket(request, socket, {
      onText: (text) => {
        let message;
        try {
          message = JSON.parse(text);
        } catch {
          return;
        }
        if (!state.welcomed) {
          if (message?.kind !== 'join') {
            connection.close(1008, 'join first');
            return;
          }
          const entered = hub.enter(message);
          if (!entered) {
            connection.close(1013, 'the room is full');
            return;
          }
          state.id = entered.id;
          state.welcomed = true;
          connection.send(
            JSON.stringify({
              kind: 'hello',
              playerId: entered.id,
              resumeToken: entered.resumeToken,
              world: JSON.parse(hub.worldJson()),
            }),
          );
          state.unsubscribe = hub.subscribe((body) => connection.send(body));
          return;
        }
        if (message?.kind === 'input') {
          hub.input(state.id, message);
        } else if (message?.kind === 'leave') {
          hub.leave(state.id);
        }
      },
      onClose: () => {
        state.unsubscribe?.();
        state.unsubscribe = null;
        if (state.id) {
          hub.leave(state.id);
        }
      },
    });
    if (!connection) {
      return;
    }
    // Bytes that arrived with the handshake are the first frames, not garbage.
    if (head?.length) {
      connection.consume(head);
    }
  });
}
