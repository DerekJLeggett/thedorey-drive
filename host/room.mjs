/**
 * The public room: the same free-for-all the desktop app runs, hosted.
 *
 * The desktop room (`src-tauri/src/multiplayer.rs`) owns the physics and binds
 * the LAN. A page served by this host has no shell behind it, so the room has to
 * be here — and it must speak the SAME wire, because the page is the same page:
 *
 *   client → {kind:'join', name, resumeToken, route, mode}
 *            {kind:'input', throttle, brake, steering, fire, rise, lower, seq, wall}
 *            {kind:'route', route}          (a street for a room between maps)
 *            {kind:'leave'}
 *   server → {kind:'hello', playerId, resumeToken, world:<snapshot + route>}
 *            {kind:'snapshot', tick, players, shots, splats, match}
 *   lobby  → GET /room/status → {room, players:[{name, mode, altitude}], route, tick}
 *
 * A room sometimes has a foe. WHICH foe is the STREET's own: a Phoenix street
 * raises the fire bird, a Tokyo street raises Godzilla and a New York street
 * raises King Kong (`bossOfRoute`). It is its own thing (see `stepPhoenix`), but
 * it travels as one extra PLAYER ROW whose `id` is the monster's — `phoenix`,
 * `godzilla` or `kong` — with mode `fly` and a health bar, because that is what
 * the page already knows how to draw, name in its hit feed and paint on its
 * scoreboard. It is not in `room.players`, never takes input and cannot be
 * joined: the row is the wire's shape, not an account.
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
 * - The ROOM is not persisted: a restart is an empty room, exactly as the
 *   shell's is. What survives a restart is a PLAYER's record (`stats.mjs`) —
 *   time in the room, points, laps, hits — reported as deltas, so a leave that
 *   arrives twice, a resume after a reload and an eviction long after a
 *   disconnect all add up instead of double-counting.
 * - A match is FIVE MINUTES, and the room is ONE STREET at a time. The clock
 *   starts with the street, stops on a tick, names the room's best score and
 *   holds it on the board for `MATCH_BREAK_MS`; then the street is cleared and
 *   the next route offered starts the next round. This is the whole of the
 *   "map rotation": a public host has no street catalogue, so the map is
 *   whatever STREET SOMEONE BRINGS — the first route handed to a room with no
 *   route wins, which is a newcomer's corner if they arrive first and a street
 *   from a sitting player's own saved list (a page offers a street it has read
 *   elsewhere, never the one on screen) if they do not. A cleared room is still
 *   joinable, and `match` in the snapshot is how a page knows the round it is
 *   in, how long is left and who won the last one.
 * - The room is the only authority, and that is the anti-cheat story. A page
 *   sends six booleans, a steering axis and a sequence number; it sends no
 *   position, no speed and no score, and `applyInput` reads exactly those and
 *   drops everything else. The sixth boolean is `wall`, the page's building
 *   veto: it can refuse a step (the room holds the car) but it cannot take one,
 *   so a lying page can stop itself and still cannot move itself. A forged
 *   `score` in a join is not even read. The flood guard in `attachRoom` bounds
 *   how many messages one socket may push, because the tick is the only thing
 *   this process has to protect: a client that can send faster than the room
 *   steps is a client that can starve it.
 */
import { randomBytes } from 'node:crypto';

import { acceptWebSocket } from './websocket.mjs';

export const TICK_MS = 50;
export const GRACE_MS = 15_000;
/**
 * A match is five minutes: long enough for a lap or two and a couple of wrecks,
 * short enough that a room's street changes hands while people are watching.
 *
 * Counted in TICKS, not milliseconds, so the room, a page and a test all read
 * the same clock and none of them has to own a wall clock to agree.
 */
export const MATCH_MS = 300_000;
export const MATCH_TICKS = MATCH_MS / TICK_MS;
/** How long the winner stands on the board before the street is cleared. */
export const MATCH_BREAK_MS = 20_000;
export const MATCH_BREAK_TICKS = MATCH_BREAK_MS / TICK_MS;
export const MAX_PLAYERS = 24;
export const MAX_SPEED_MPH = 120;
export const FLY_MAX_SPEED_MPH = 180;
export const FLY_START_ALT_M = 70;
export const FLY_MIN_ALT_M = 12;
export const FLY_MAX_ALT_M = 300;
/**
 * How steep a flier's nose may be trimmed, in degrees either way.
 *
 * 18° is a real climb attitude and it prices the climb rate off the AIRSPEED —
 * at the room's 180 mph ceiling it lifts ~25 m/s, which is the old binary climb
 * rate (`CLIMB_MPS = 24`) reached honestly instead of granted outright.
 */
export const FLY_PITCH_DEG = 18;
/** Degrees of trim per second: a full nose-up takes about half a second. */
export const FLY_PITCH_RATE_DEG = 34;
/**
 * The airspeed a climb is priced at, in m/s, when the plane is slower than this.
 *
 * A plane that has to reach 30 mph before its nose does anything reads as a
 * broken control on the ground, so the wing's lift is given a floor. It is not
 * free altitude: the rate is still `sin(pitch) × airspeed`, roughly 3.7 m/s.
 */
export const FLY_AIRSPEED_FLOOR_MPS = 12;
/**
 * How steeply a flier banks at full lock, in degrees.
 *
 * The bank is the TURN made visible. The room already holds the wheel
 * (`steerToward`) and the yaw it produces, so the roll it publishes comes from
 * that same wheel: a page draws the attitude the FLIGHT has, not the attitude a
 * key is asking for, and every other page can draw it too.
 */
export const FLY_BANK_DEG = 26;

/**
 * The roll for a turn, in degrees: positive is a right bank.
 *
 * Priced by speed as well as lock, because a bank IS the turn at speed: a plane
 * at walking pace laid over 26° reads as falling, not turning.
 */
export function bankOf(steer, mph) {
  const grip = Math.min(1, Math.max(0, Math.abs(mph) / 60));
  return Math.round(steer * FLY_BANK_DEG * grip * 10) / 10;
}

/**
 * Centre-to-centre distance at which two cars touch, in metres.
 *
 * A car is 4.6 m long and 1.9 m wide, so two of them meet nose to tail at 4.6 m
 * and side by side at 1.9 m; the room uses one number and takes the smaller
 * error. Only a step that ENTERS this disc is refused — every car is seated at
 * the route head, so refusing overlap outright would weld the grid down.
 */
export const CAR_CLEAR_M = 3.6;
export const STEER_RATE_PER_SEC = 3.2;
export const STEER_RETURN_PER_SEC = 6.0;
/**
 * Degrees per second a car held by a wall veto may turn on the spot.
 *
 * A room has no buildings — the PAGE tests those and sends `wall` in its input
 * frame. A held car has 0 mph, and the room's own yaw is priced by speed, so
 * without this a vetoed car could never turn away from the wall it refused to
 * enter. 24°/s is a slow shuffle: enough to escape in a second or two, too slow
 * to be a turret.
 */
export const WALL_TURN_DEG_PER_SEC = 24;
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

/** The fire bird: a co-op foe that rises out of the road every few minutes. */
export const PHOENIX_ID = 'phoenix';
/** Paint it back to ashes; a full room gets there in a couple of volleys. */
export const PHOENIX_MAX_HEALTH = 900;
/**
 * It flies LOW, on purpose. A paintball leaves the roof at 1.15 m on a 3° arc
 * and never climbs above ~1.7 m, so a boss at 40 m would be unhittable by every
 * car on the street. Seven metres is above a lorry and inside a lob's reach,
 * with a 12 m body that a barrel only has to be pointing at.
 */
export const PHOENIX_ALT_M = 7;
export const PHOENIX_RADIUS_M = 12;
export const PHOENIX_SPEED_MPS = 18;
export const PHOENIX_WAYPOINT_RADIUS_M = 30;
/** 3 s between spits. */
export const PHOENIX_VOLLEY_TICKS = 60;
export const PHOENIX_BALLS_PER_VOLLEY = 5;
export const PHOENIX_SPREAD_DEG = 26;
/** Slower and steeper than a player's ball, so a volley rains onto the road. */
export const PHOENIX_SHOT_SPEED_MPS = 55;
export const PHOENIX_SHOT_PITCH_DEG = 12;
/** A hit from the bird hurts less than a hit from another car... */
export const PHOENIX_SHOT_DAMAGE = 20;
/** ...but it TAKES A POINT, which is the whole point of the foe. */
export const PHOENIX_POINT_PENALTY = 1;
/** Killing it is the room's shared win, and it pays the last shooter. */
export const PHOENIX_WRECK_POINTS = 10;
/** 20 s of ashes between one bird and the next. */
export const PHOENIX_ASHES_TICKS = 400;
/** How far down the room's route it comes up: in view, never on the grid. */
export const PHOENIX_RISE_AHEAD_M = 90;

/** The monster a Tokyo street raises. */
export const GODZILLA_ID = 'godzilla';
/** The monster a New York street raises. */
export const KONG_ID = 'kong';

/**
 * The foe each city raises, and how high it rides.
 *
 * `altitudeM` is metres above the STREET, and it is what makes the fight read
 * as the city's own: a bird is airborne over the road, while a kaiju and a
 * giant ape walk it. Everything else — 900 paint, 18 m/s, a five-ball volley
 * every 3 s, a point off whoever it paints — is the same fight, because three
 * separately balanced bosses would be three features instead of one foe with
 * three faces.
 */
export const BOSSES = {
  [PHOENIX_ID]: { id: PHOENIX_ID, name: 'Phoenix', altitudeM: PHOENIX_ALT_M },
  [GODZILLA_ID]: { id: GODZILLA_ID, name: 'Godzilla', altitudeM: 0 },
  [KONG_ID]: { id: KONG_ID, name: 'King Kong', altitudeM: 0 },
};
/** A street with no monster of its own keeps the room's fire bird. */
export const DEFAULT_BOSS = PHOENIX_ID;

/**
 * The streets that raise a monster of their own, by bounding box.
 *
 * A room is handed a ROUTE and nothing else — no city name, no geocode — so the
 * box is the whole of a city's identity here. The boxes are the downtowns the
 * page's own city list offers; anywhere else on earth keeps the fire bird
 * rather than going without a foe.
 */
export const BOSS_STREETS = [
  { boss: PHOENIX_ID, minLat: 33.2, maxLat: 33.9, minLon: -112.5, maxLon: -111.6 },
  { boss: GODZILLA_ID, minLat: 35.5, maxLat: 35.85, minLon: 139.5, maxLon: 140.0 },
  { boss: KONG_ID, minLat: 40.45, maxLat: 41.0, minLon: -74.35, maxLon: -73.6 },
];

/** The monster a street raises: the city's own, or the fire bird. */
export function bossOfRoute(route) {
  const head = Array.isArray(route) ? route[0] : null;
  if (!head || !Number.isFinite(head.lat) || !Number.isFinite(head.lon)) {
    return DEFAULT_BOSS;
  }
  const street = BOSS_STREETS.find(
    (box) =>
      head.lat >= box.minLat &&
      head.lat <= box.maxLat &&
      head.lon >= box.minLon &&
      head.lon <= box.maxLon,
  );
  return street ? street.boss : DEFAULT_BOSS;
}

/** The height the room reports for its foe: air for a bird, road for a kaiju. */
export function bossAltitudeM(kind) {
  return BOSSES[kind]?.altitudeM ?? PHOENIX_ALT_M;
}
/**
 * How many input messages one socket may send before it is closed.
 *
 * The page sends an input every 33 ms — 30 a second — so this is four times the
 * real pace. It is deliberately generous: a reconnect burst, a laggy tab and a
 * second page in one profile all fit, and a script that tries to talk 500 times
 * a second does not. Fixing the number at all is the point; the room steps 20
 * times a second and must not spend its budget parsing a flood.
 */
export const INPUTS_PER_WINDOW = 120;
export const INPUT_WINDOW_MS = 1_000;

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

/**
 * The nose attitude a held Up/Down trims to, in degrees.
 *
 * HOLD, not spring: a plane trimmed nose-up stays nose-up, which is what makes
 * a climb something a person aims rather than something a key does to them.
 * Releasing the key leaves the attitude where it is; the other key trims it back.
 */
export function trimPitch(pitch, rise, lower, dt) {
  const rate = rise ? FLY_PITCH_RATE_DEG : lower ? -FLY_PITCH_RATE_DEG : 0;
  return Math.min(Math.max(pitch + rate * dt, -FLY_PITCH_DEG), FLY_PITCH_DEG);
}

/**
 * Altitude after one step of flying at a nose attitude.
 *
 * The climb rate is `sin(pitch) × airspeed`, which is what makes the nose the
 * instrument and the throttle the power: pointing up at walking pace lifts
 * almost nothing. The old version climbed at a flat 24 m/s whether the plane
 * was at 5 mph or 180, so the nose had nothing to say and elevation was a lift
 * button rather than an attitude.
 */
export function climbFromPitch(altitude, pitch, mps, dt) {
  const airSpeed = Math.max(Math.abs(mps), FLY_AIRSPEED_FLOOR_MPS);
  const rate = Math.sin((pitch * Math.PI) / 180) * airSpeed;
  return Math.min(Math.max(altitude + rate * dt, FLY_MIN_ALT_M), FLY_MAX_ALT_M);
}

/** Flat-earth metres between two points, on the room's own local frame. */
export function metresBetween(aLat, aLon, bLat, bLon) {
  const north = (bLat - aLat) * 111_320;
  const east = (bLon - aLon) * 111_320 * Math.cos((aLat * Math.PI) / 180);
  return Math.hypot(north, east);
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
    /**
     * The match clock. `idle` is a room with no street, `ended` is the break
     * where the winner is on the board, and `awaiting-map` is a room whose
     * street has been cleared and is waiting for the next one.
     */
    match: {
      round: 0,
      state: 'idle',
      startedAtTick: 0,
      endsAtTick: 0,
      endedAtTick: 0,
      winner: null,
    },
    /** Which monster this street raises (see `bossOfRoute`). */
    boss: DEFAULT_BOSS,
    /** The foe's own state. `ashes` is the resting state, not a death. */
    phoenix: {
      state: 'ashes',
      atTick: 0,
      health: PHOENIX_MAX_HEALTH,
      lat: 0,
      lon: 0,
      bearing: 0,
      waypoint: 0,
      lastVolleyTick: 0,
    },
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
    /** Nose attitude, degrees: a car has none, a flier trims it. */
    pitch: 0,
    /** Bank, degrees, positive right: published so every page draws the turn. */
    roll: 0,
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
    /** The page's building veto: see `stepRoom`. */
    wall: false,
  };
}

/**
 * The room's best score, or null when nobody put a point on the board.
 *
 * Ties go to the most laps and then to whoever the room seated first: a winner
 * that changed between two reads of the same tick would be a winner nobody can
 * quote. A disconnected car in its grace window still holds its score — it
 * earned it before the socket dropped.
 */
export function winnerOf(room) {
  let best = null;
  for (const live of room.players.values()) {
    if (
      !best ||
      live.player.score > best.score ||
      (live.player.score === best.score && live.player.lap > best.lap)
    ) {
      best = { name: live.player.name, score: live.player.score, lap: live.player.lap };
    }
  }
  return best && best.score > 0 ? best : null;
}

/** The bird goes back to the ashes, whether or not it was aloft. */
function restPhoenix(room) {
  const phoenix = room.phoenix;
  if (!phoenix) {
    return;
  }
  phoenix.state = 'ashes';
  phoenix.atTick = room.tick;
  phoenix.health = PHOENIX_MAX_HEALTH;
  phoenix.lastVolleyTick = room.tick;
  phoenix.waypoint = 0;
}

/**
 * A new round on the room's street: scores back to zero, every car on the grid.
 *
 * The route has to exist already — `provideRoute` and `enter` are what hand one
 * over — and the score reset is why the HUB writes a session report when a
 * round ends (see `RoomHub.tick`): points earned in a round are not allowed to
 * vanish from the leaderboard just because the board cleared for the next one.
 */
export function startMatch(room) {
  const match = room.match;
  const [start, next] = room.route;
  if (!match || !start || !next) {
    return null;
  }
  match.round += 1;
  match.state = 'live';
  match.startedAtTick = room.tick;
  match.endsAtTick = room.tick + MATCH_TICKS;
  match.endedAtTick = 0;
  match.winner = null;
  room.shots = [];
  room.splats = [];
  restPhoenix(room);
  for (const live of room.players.values()) {
    live.player.score = 0;
    live.player.lap = 0;
    live.player.checkpoint = 0;
    live.player.health = 100;
    live.player.speedMph = 0;
    live.player.pitch = 0;
    live.player.roll = 0;
    live.player.altitude = modeOf(live.player.mode) === 'fly' ? FLY_START_ALT_M : 0;
    live.player.lat = start.lat;
    live.player.lon = start.lon;
    live.player.bearing = routeBearing(start, next);
    live.steer = 0;
    live.deadAtMs = null;
  }
  return match;
}

/**
 * Hand the room a street, when it has none: this is the map rotation.
 *
 * A room with a street refuses (the room already played that round), so the
 * first route offered after a rotation is the map. A page offers a street from
 * its own saved list (`nextRoomStreet` in the page's multiplayer service), so
 * consecutive rounds are not the same road; a page with nothing else offers the
 * street on screen, which keeps a room playing when nobody new arrives. A
 * newcomer's corner wins only if they get there first.
 */
export function provideRoute(room, route) {
  if (room.route.length >= 2) {
    return false;
  }
  const clean = validRoute(route);
  if (clean.length < 2) {
    return false;
  }
  room.route = clean;
  room.boss = bossOfRoute(clean);
  startMatch(room);
  return true;
}

/**
 * The round as the page reads it: which round, how long is left, who won.
 *
 * `remainingMs` is derived from the tick, so it is the room's answer and not a
 * page's countdown: two tabs in the same round read the same number, and a tab
 * that was asleep for a minute comes back to the right clock.
 */
export function matchRow(room) {
  const match = room.match;
  if (!match || !match.round) {
    return null;
  }
  return {
    round: match.round,
    state: match.state,
    remainingMs:
      match.state === 'live' ? Math.max(0, (match.endsAtTick - room.tick) * TICK_MS) : 0,
    winner: match.winner ? { ...match.winner } : null,
  };
}

/**
 * The round's own clock: end it, name the winner, then clear the street.
 *
 * One street at a time is the host's rule, and this is where it is enforced: a
 * round's map is dropped once the winner has been on the board for the break,
 * and the room then waits for a route (`provideRoute`). Cars are left where they
 * stand during the wait — a page still draws the street it has, and yanking
 * every car to 0,0 to make a point would fly the whole room to the Gulf of
 * Guinea for a few seconds.
 */
export function stepMatch(room) {
  const match = room.match;
  if (!match) {
    return;
  }
  if (match.state === 'live' && room.players.size === 0) {
    // An empty room's clock is not a match: no one is being timed, and the
    // street it keeps is handed to the next joiner.
    match.state = 'idle';
    return;
  }
  if (match.state === 'live' && room.tick >= match.endsAtTick) {
    match.state = 'ended';
    match.endedAtTick = room.tick;
    match.winner = winnerOf(room);
    return;
  }
  if (match.state === 'ended' && room.tick - match.endedAtTick >= MATCH_BREAK_TICKS) {
    match.state = 'awaiting-map';
    room.route = [];
    room.shots = [];
    room.splats = [];
    restPhoenix(room);
  }
}

/**
 * Add a player (or resume one by token). Null when the room is full.
 *
 * A resumed token keeps the id, the score and the position, which is what makes
 * a reload a reconnect rather than a new car.
 *
 * `key` is the host-issued identity from `identity.mjs`, if the request had one.
 * It rides on the LIVE record and never on the player: the player is broadcast
 * every 50 ms and a bearer identity has no business in a snapshot.
 */
export function enter(room, join, nowMs, key = null) {
  const token = typeof join?.resumeToken === 'string' ? join.resumeToken : null;
  if (token) {
    for (const [id, live] of room.players) {
      if (live.resumeToken === token) {
        live.player.connected = true;
        // A resume opens a new segment of the SAME session: the time since the
        // socket dropped was already closed off in `leave`, and a reload is not
        // a second visit.
        live.connectedSinceMs = nowMs;
        if (key) {
          live.key = live.key ?? key;
        }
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
    room.boss = bossOfRoute(incoming);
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
    key: key ?? null,
    input: defaultInput(),
    steer: 0,
    lastSeenMs: nowMs,
    lastShot: null,
    deadAtMs: null,
    // The session, in the room's own numbers: when this segment of play opened,
    // how long it has run, what it fired and what it hit. `reported` is the
    // checkpoint a delta is measured from (see `pendingSession`).
    connectedSinceMs: nowMs,
    playedMs: 0,
    hits: 0,
    wrecks: 0,
    /** Kills on the room's foe, kept apart from car wrecks: it is co-op work. */
    foeWrecks: 0,
    shots: 0,
    reported: null,
  });
  // A car on a street with no round running starts one. The clock belongs to
  // the ROOM, not to whoever arrived: the second player of an evening lands in
  // a round already under way and its remaining minutes.
  if (room.match?.state !== 'live' && room.match?.state !== 'ended') {
    startMatch(room);
  }
  return { id, resumeToken };
}

/**
 * Move a player's accumulated time up to `nowMs`.
 *
 * Called every tick and again when a socket says goodbye, so the number a report
 * carries is right whether the player left cleanly, was evicted fifteen seconds
 * later, or was still driving when the process stopped. A player who is not
 * connected has already been closed off, and adds nothing.
 */
export function accruePlay(live, nowMs) {
  if (!live || live.connectedSinceMs === null || live.connectedSinceMs === undefined) {
    return;
  }
  live.playedMs = (live.playedMs ?? 0) + Math.max(0, nowMs - live.connectedSinceMs);
  live.connectedSinceMs = nowMs;
}

/**
 * A player's session as it stands, in the shape `stats.mjs` stores.
 *
 * Cumulative, not a delta: the score and the lap count are the room's own, and
 * time is everything accrued since the car was seated.
 */
export function sessionOf(live) {
  return {
    key: live?.key ?? null,
    name: live?.player?.name ?? 'Driver',
    playedMs: Math.round(live?.playedMs ?? 0),
    points: live?.player?.score ?? 0,
    laps: live?.player?.lap ?? 0,
    hits: live?.hits ?? 0,
    wrecks: live?.wrecks ?? 0,
    foeWrecks: live?.foeWrecks ?? 0,
    shots: live?.shots ?? 0,
  };
}

/**
 * What has happened since the last report, which is what gets ADDED to a row.
 *
 * Every field here is monotonic in a session (a score never falls, four laps do
 * not become three), so the difference is safe to add and safe to send twice
 * with a zero in it. `sessions` is paid once, on the first report.
 */
export function pendingSession(live, now = sessionOf(live)) {
  const was = live?.reported ?? null;
  const since = (field) => Math.max(0, now[field] - (was ? was[field] : 0));
  return {
    key: now.key,
    name: now.name,
    playedMs: since('playedMs'),
    points: since('points'),
    laps: since('laps'),
    hits: since('hits'),
    wrecks: since('wrecks'),
    foeWrecks: since('foeWrecks'),
    shots: since('shots'),
    sessions: was ? 0 : 1,
    // Cumulative, so a row's best room is the room's own high score and not a
    // sum of the points earned across the evening.
    score: now.points,
  };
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
    // The page is the only half that can see a building. This is its veto, and
    // all it can do is REFUSE a step: a page still cannot move a car.
    wall: Boolean(message.wall),
  };
  live.lastSeenMs = nowMs;
}

/** A disconnect is not a removal: the player is kept for the grace window so a
 *  reload can resume the same car. The clock stops here — sitting in the grace
 *  window is not playing. */
export function leave(room, id, nowMs) {
  const live = room.players.get(id);
  if (!live) {
    return;
  }
  accruePlay(live, nowMs);
  live.connectedSinceMs = null;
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
  // The foe is a target too, and a generous one: it is 24 m across, so a car
  // pointed down the road should not have to thread a 9° cone at its nose.
  const phoenix = room.phoenix;
  if (phoenix?.state === 'aloft') {
    const away = distanceM(lat, lon, phoenix.lat, phoenix.lon);
    const angle = bearingTo(lat, lon, phoenix.lat, phoenix.lon);
    if (away <= SHOT_RANGE_M && angleDelta(bearing, angle) <= AIM_CONE_DEG) {
      if (!best || away < best.distance) {
        best = { distance: away, id: room.boss };
      }
    }
  }
  if (!best) {
    return offset(lat, lon, SHOT_RANGE_M, bearing);
  }
  if (best.id === room.boss) {
    return [phoenix.lat, phoenix.lon];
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
      shooter.shots = (shooter.shots ?? 0) + 1;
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

/**
 * The first point at least `metres` along the room's route, and its index.
 *
 * By DISTANCE, not by index: a street's points are whatever Overpass returned,
 * so index 12 is somewhere between 60 m and 2 km down the road.
 */
function pointAlongRoute(route, metres) {
  let travelled = 0;
  for (let index = 1; index < route.length; index += 1) {
    travelled += distanceM(
      route[index - 1].lat,
      route[index - 1].lon,
      route[index].lat,
      route[index].lon,
    );
    if (travelled >= metres) {
      return index;
    }
  }
  return Math.max(0, route.length - 1);
}

/**
 * The bird rises: full health, DOWN THE ROAD from the grid, facing away.
 *
 * It does not swoop from the sky; it comes up out of the tarmac where the ashes
 * were, which is the story the room can actually tell with a lat, a lon and a
 * tick.
 *
 * Not at route[0]: that is where every car is seated, and a 24 m bird rising on
 * top of the grid fills the screen with a box and lands its first volley at
 * point-blank (seen in a headless probe, 2026-12-07). It rises ~90 m ahead, in
 * view and out of reach, and turns to patrol.
 */
function risePhoenix(room) {
  const phoenix = room.phoenix;
  const index = pointAlongRoute(room.route, PHOENIX_RISE_AHEAD_M);
  const start = room.route[index] ?? room.route[0] ?? { lat: 0, lon: 0 };
  const next = room.route[index + 1] ?? room.route[index - 1] ?? start;
  phoenix.state = 'aloft';
  phoenix.health = PHOENIX_MAX_HEALTH;
  phoenix.lat = start.lat;
  phoenix.lon = start.lon;
  phoenix.bearing = routeBearing(start, next);
  phoenix.waypoint = Math.min(index + 1, room.route.length - 1);
  phoenix.lastVolleyTick = room.tick;
}

/** Where the nearest car is, for the volley's centre line. */
function nearestCar(room) {
  let best = null;
  for (const live of room.players.values()) {
    const away = distanceM(room.phoenix.lat, room.phoenix.lon, live.player.lat, live.player.lon);
    if (!best || away < best.away) {
      best = { away, live };
    }
  }
  return best;
}

/**
 * One volley: a fan of balls down the road, centred on the nearest car.
 *
 * "At all in their path" is why it is a FAN and not a homing shot: the bird
 * spits where the road goes, and whoever is standing there is painted. The balls
 * are ordinary room balls with `shooter: 'phoenix'`, so they are drawn, stepped
 * and broken by the same code as any other.
 */
function spitPhoenix(room) {
  const phoenix = room.phoenix;
  if (room.tick - phoenix.lastVolleyTick < PHOENIX_VOLLEY_TICKS) {
    return;
  }
  phoenix.lastVolleyTick = room.tick;
  const target = nearestCar(room);
  const centre = target
    ? bearingTo(phoenix.lat, phoenix.lon, target.live.player.lat, target.live.player.lon)
    : phoenix.bearing;
  const step = PHOENIX_BALLS_PER_VOLLEY > 1 ? PHOENIX_SPREAD_DEG / (PHOENIX_BALLS_PER_VOLLEY - 1) : 0;
  for (let index = 0; index < PHOENIX_BALLS_PER_VOLLEY; index += 1) {
    const offsetDeg = (index - (PHOENIX_BALLS_PER_VOLLEY - 1) / 2) * step;
    const heading = norm360(centre + offsetDeg);
    const horizontal = PHOENIX_SHOT_SPEED_MPS * Math.cos(deg(PHOENIX_SHOT_PITCH_DEG));
    room.nextShot += 1;
    room.shots.push({
      id: room.nextShot,
      shooter: room.boss,
      lat: phoenix.lat,
      lon: phoenix.lon,
      altitude: PHOENIX_ALT_M,
      east: horizontal * Math.sin(deg(heading)),
      north: horizontal * Math.cos(deg(heading)),
      up: -PHOENIX_SHOT_SPEED_MPS * Math.sin(deg(PHOENIX_SHOT_PITCH_DEG)),
      bornTick: room.tick,
    });
  }
  if (room.shots.length > 96) {
    room.shots.splice(0, room.shots.length - 96);
  }
}

/**
 * One tick of the foe: rise, patrol the street, spit, or wait in the ashes.
 *
 * It patrols the ROOM's route at 18 m/s and re-points at the next waypoint it
 * has not reached — a bird circling the same road everyone is racing, rather
 * than a target that hovers in one place for whoever happens to be aiming at it.
 */
export function stepPhoenix(room, dt) {
  const phoenix = room.phoenix;
  if (!phoenix) {
    return;
  }
  // No street, or nobody to threaten: the ashes stay cold. A room with an empty
  // road has nowhere to put a giant bird and no one to spit at.
  if (room.route.length < 3 || room.players.size === 0) {
    return;
  }
  if (phoenix.state !== 'aloft') {
    if (room.tick - phoenix.atTick >= PHOENIX_ASHES_TICKS) {
      risePhoenix(room);
    }
    return;
  }
  const point = room.route[phoenix.waypoint] ?? room.route[room.route.length - 1];
  if (point) {
    const away = distanceM(phoenix.lat, phoenix.lon, point.lat, point.lon);
    if (away <= PHOENIX_WAYPOINT_RADIUS_M) {
      phoenix.waypoint = (phoenix.waypoint + 1) % room.route.length;
    } else {
      phoenix.bearing = bearingTo(phoenix.lat, phoenix.lon, point.lat, point.lon);
      const [lat, lon] = offset(phoenix.lat, phoenix.lon, Math.min(PHOENIX_SPEED_MPS * dt, away), phoenix.bearing);
      phoenix.lat = lat;
      phoenix.lon = lon;
    }
  }
  spitPhoenix(room);
}

/**
 * The foe as the page sees it: one more row in `players`.
 *
 * `health` is a percentage because that is what the scoreboard's bar means, and
 * the row is absent while the bird is ashes — a health bar at zero would read as
 * a dead player, not a boss that is coming back.
 */
export function phoenixRow(room) {
  const phoenix = room.phoenix;
  if (!phoenix || phoenix.state !== 'aloft') {
    return null;
  }
  return {
    id: room.boss,
    name: BOSSES[room.boss]?.name ?? 'Phoenix',
    lat: phoenix.lat,
    lon: phoenix.lon,
    bearing: phoenix.bearing,
    speedMph: PHOENIX_SPEED_MPS / 0.44704,
    mode: 'fly',
    altitude: bossAltitudeM(room.boss),
    health: Math.max(1, Math.round((phoenix.health / PHOENIX_MAX_HEALTH) * 100)),
    score: 0,
    lap: 0,
    checkpoint: 0,
    connected: true,
  };
}

/** A player's ball found the bird: pay the hit, and ashes when it is spent. */
function damagePhoenix(room, shooterId) {
  const phoenix = room.phoenix;
  if (!phoenix || phoenix.state !== 'aloft') {
    return;
  }
  phoenix.health = Math.max(0, phoenix.health - HIT_DAMAGE);
  const shooter = room.players.get(shooterId);
  if (phoenix.health === 0) {
    phoenix.state = 'ashes';
    phoenix.atTick = room.tick;
    if (shooter) {
      shooter.player.score += PHOENIX_WRECK_POINTS;
      shooter.hits = (shooter.hits ?? 0) + 1;
      // Its own counter: wrecking the room's foe is not wrecking a driver, and a
      // leaderboard that added them would flatter whoever farmed the bird.
      shooter.foeWrecks = (shooter.foeWrecks ?? 0) + 1;
    }
    return;
  }
  if (shooter) {
    shooter.player.score += POINTS_PER_HIT;
    shooter.hits = (shooter.hits ?? 0) + 1;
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
    // The bird's own balls start inside its body; a ball cannot hit the thing
    // that spat it.
    if (ball.altitude >= -0.3 && ball.shooter !== room.boss && room.phoenix?.state === 'aloft') {
      const away = distanceM(ball.lat, ball.lon, room.phoenix.lat, room.phoenix.lon);
      if (away <= PHOENIX_RADIUS_M) {
        hit = room.boss;
      }
    }
    if (ball.altitude >= -0.3 && !hit) {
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
    if (victimId === room.boss) {
      // No splat: paint in mid-air is not a thing the page can draw, and the
      // scoreboard's health bar is the feedback that matters.
      damagePhoenix(room, shooterId);
      continue;
    }
    const victim = room.players.get(victimId);
    if (!victim) {
      continue;
    }
    const fromFoe = shooterId === room.boss;
    victim.player.health = Math.max(0, victim.player.health - (fromFoe ? PHOENIX_SHOT_DAMAGE : HIT_DAMAGE));
    const wrecked = victim.player.health === 0;
    if (wrecked) {
      victim.deadAtMs = nowMs;
    }
    if (fromFoe) {
      // The whole point of the foe: being hit by it COSTS a point. It cannot go
      // below zero, because a beginner should not be punished into the floor.
      victim.player.score = Math.max(0, victim.player.score - PHOENIX_POINT_PENALTY);
    } else {
      const shooter = room.players.get(shooterId);
      if (shooter) {
        shooter.player.score += POINTS_PER_HIT + (wrecked ? POINTS_PER_WRECK : 0);
        shooter.hits = (shooter.hits ?? 0) + 1;
        if (wrecked) {
          shooter.wrecks = (shooter.wrecks ?? 0) + 1;
        }
      }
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

/**
 * One fixed 50 ms step of the whole room.
 *
 * `onRemoved` is how a host hears about an eviction: the player record leaves
 * the room here, and the last of its session has to be reported before the
 * record is gone. A test calls this with two arguments and pays nothing.
 */
export function stepRoom(room, nowMs, onRemoved = null) {
  room.tick += 1;
  const dt = TICK_MS / 1000;
  for (const [id, live] of room.players) {
    // Play is credited up to the last CONTACT, not to now: a laptop that fell
    // asleep or a socket that died still occupies its car for the 15 s grace
    // window, and that is not time anybody spent driving. The page sends an
    // input every 33 ms, so an active car loses at most one interval.
    accruePlay(live, Math.min(nowMs, live.lastSeenMs));
    if (nowMs - live.lastSeenMs > GRACE_MS) {
      room.players.delete(id);
      onRemoved?.(id, live);
    }
  }
  for (const live of room.players.values()) {
    if (live.deadAtMs !== null) {
      if (nowMs - live.deadAtMs >= RESPAWN_MS) {
        live.player.health = 100;
        live.player.altitude = modeOf(live.player.mode) === 'fly' ? FLY_START_ALT_M : 0;
        live.player.pitch = 0;
        live.player.roll = 0;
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
    // The page saw a building in the way (see `WALL_TURN_DEG_PER_SEC`): hold
    // the car where it is, keep its speed at zero, and let the wheel answer so
    // the driver can steer out of the corner it refused to enter. A flier is
    // never vetoed — it is over the roofs.
    if (mode === 'drive' && live.input.wall) {
      live.player.speedMph = 0;
      live.steer = steerToward(live.steer, live.input.steering, dt);
      live.player.bearing = norm360(
        live.player.bearing + live.steer * WALL_TURN_DEG_PER_SEC * dt,
      );
      continue;
    }
    const speed = integrateTo(
      live.player.speedMph,
      live.input.throttle,
      live.input.brake,
      dt,
      ceiling,
    );
    const mps = speed * 0.44704;
    // A flier's Up/Down trims the NOSE, and the nose is what climbs: elevation
    // is a consequence of attitude and airspeed, not a second axis.
    live.player.pitch =
      mode === 'fly' ? trimPitch(live.player.pitch, live.input.rise, live.input.lower, dt) : 0;
    live.player.altitude =
      mode === 'fly' ? climbFromPitch(live.player.altitude, live.player.pitch, mps, dt) : 0;
    live.steer = steerToward(live.steer, live.input.steering, dt);
    // The bank follows the wheel the room actually holds, so a turn is legible
    // from another car and from another plane alike.
    live.player.roll = mode === 'fly' ? bankOf(live.steer, speed) : 0;
    const yaw = live.steer * YAW_DEG_PER_SEC * yawShare(mps) * (mps > 0 ? 1 : 0);
    live.player.bearing = norm360(live.player.bearing + yaw * dt);
    const travel = norm360(live.player.bearing - slipDeg(live.steer, mps));
    const [lat, lon] = offset(live.player.lat, live.player.lon, mps * dt, travel);
    // The room's cars are solid to each other. Only a step that ENTERS another
    // car is refused (see `CAR_CLEAR_M`): every car is seated at the route head,
    // so a rule against overlap would pin the whole grid where it spawned.
    let free = true;
    if (mode === 'drive') {
      for (const [otherId, other] of room.players) {
        if (
          otherId === live.player.id ||
          modeOf(other.player.mode) !== 'drive' ||
          other.player.health <= 0
        ) {
          continue;
        }
        const wasClear =
          metresBetween(live.player.lat, live.player.lon, other.player.lat, other.player.lon) >
          CAR_CLEAR_M;
        const nowClose = metresBetween(lat, lon, other.player.lat, other.player.lon) <= CAR_CLEAR_M;
        if (wasClear && nowClose) {
          free = false;
          break;
        }
      }
    }
    if (free) {
      live.player.lat = lat;
      live.player.lon = lon;
      live.player.speedMph = speed;
    } else {
      // Stopped against a car, not deleted: the pose holds, the throttle stays
      // with the press, and the next step is free the moment that car moves.
      live.player.speedMph = 0;
    }
  }
  updateCheckpoints(room);
  stepPhoenix(room, dt);
  fireShots(room);
  stepShots(room, dt, nowMs);
  stepMatch(room);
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
  const foe = phoenixRow(room);
  if (foe) {
    players.push(foe);
  }
  return {
    kind: 'snapshot',
    tick: room.tick,
    players,
    match: matchRow(room),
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
    match: matchRow(room),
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
  constructor({ tickMs = TICK_MS, now = Date.now, room = createRoom(), stats = null } = {}) {
    this.tickMs = tickMs;
    this.now = now;
    this.room = room;
    /** A `StatsStore`, or null for a room whose host keeps no record. */
    this.stats = stats;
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
    // Whatever the room knows right now is the last chance to write it down:
    // a SIGTERM must not throw away a session that is still being driven.
    const nowMs = this.now();
    for (const live of this.room.players.values()) {
      accruePlay(live, nowMs);
      this.flushPlayer(live);
    }
    this.stats?.close?.();
  }

  tick() {
    const was = this.room.match?.state;
    stepRoom(this.room, this.now(), (_id, live) => this.flushPlayer(live));
    if (was === 'live' && this.room.match?.state === 'ended') {
      // The round's points are about to be wiped for the next one, so this is
      // the last moment they can reach a player's record. A match is five
      // minutes of somebody's evening; the leaderboard has to see it.
      const nowMs = this.now();
      for (const live of this.room.players.values()) {
        accruePlay(live, nowMs);
        this.flushPlayer(live);
      }
    }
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

  enter(join, key = null) {
    return enter(this.room, join, this.now(), key);
  }

  /** A route offered for the round after this one; false while one is live. */
  offerRoute(route) {
    return provideRoute(this.room, route);
  }

  input(id, message) {
    applyInput(this.room, id, message, this.now());
  }

  leave(id) {
    leave(this.room, id, this.now());
    this.flushPlayer(this.room.players.get(id));
  }

  /**
   * Report the part of a session that has not been reported yet.
   *
   * Called on leave, on eviction, on shutdown — all of which can happen twice
   * for one car, which is why the report is a delta and `reported` is advanced
   * whether or not the store accepted it: a broken disk must not turn one
   * evening into two on the next successful write.
   */
  flushPlayer(live) {
    if (!live || !this.stats) {
      return;
    }
    const now = sessionOf(live);
    const pending = pendingSession(live, now);
    live.reported = now;
    this.stats.record(pending);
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
 *
 * `keyOf(request)` is the host's identity read (a cookie, in `server.mjs`), and
 * it is deliberately not part of the wire: the page sends a name, and who it is
 * is the host's answer, not the page's claim.
 */
export function attachRoom(server, hub, { path = '/room', keyOf = null } = {}) {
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
    const state = { id: null, unsubscribe: null, welcomed: false, windowStartMs: 0, inputs: 0 };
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
          const entered = hub.enter(message, keyOf ? keyOf(request) : null);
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
          // A socket that talks faster than four times the page's own pace is
          // not a page. Closing it is the least disruptive answer: dropping the
          // messages instead would leave a client that looks connected and
          // never moves, which is harder to understand than a disconnect.
          const nowMs = hub.now();
          if (nowMs - state.windowStartMs >= INPUT_WINDOW_MS) {
            state.windowStartMs = nowMs;
            state.inputs = 0;
          }
          state.inputs += 1;
          if (state.inputs > INPUTS_PER_WINDOW) {
            connection.close(1008, 'too many inputs');
            return;
          }
          hub.input(state.id, message);
        } else if (message?.kind === 'route') {
          // The rotation's other half: a room between maps takes the first
          // street offered. While a street is live this is a no-op, so a page
          // that re-sends its own route every tick costs a comparison.
          hub.offerRoute(message.route);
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
