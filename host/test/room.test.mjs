import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AIM_CONE_DEG,
  FLY_MAX_ALT_M,
  FLY_START_ALT_M,
  MAX_PLAYERS,
  MAX_SPEED_MPH,
  RoomHub,
  applyInput,
  bearingTo,
  checkpointIndices,
  cleanName,
  climbToward,
  createRoom,
  enter,
  interceptSeconds,
  integrateTo,
  modeOf,
  offset,
  snapshot,
  statusBody,
  stepRoom,
  steerToward,
  validRoute,
  yawShare,
} from '../room.mjs';

function routeOf(count, startLat = 33.45, startLon = -112.07) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.0001,
    lon: startLon,
  }));
}

/** A player seated at a chosen point and heading, whatever its join route. */
function seat(room, name, lat, lon, bearing, mode = 'drive', now = 1_000) {
  const entered = enter(room, { name, mode, route: routeOf(3) }, now);
  assert.ok(entered, 'the room should seat a player');
  const live = room.players.get(entered.id);
  live.player.lat = lat;
  live.player.lon = lon;
  live.player.bearing = bearing;
  return { id: entered.id, live, resumeToken: entered.resumeToken };
}

test('the speed integration is the page’s own numbers', () => {
  assert.equal(integrateTo(0, true, false, 1, MAX_SPEED_MPH), 20);
  assert.equal(integrateTo(110, true, false, 1, MAX_SPEED_MPH), MAX_SPEED_MPH);
  assert.equal(integrateTo(MAX_SPEED_MPH, false, false, 1, MAX_SPEED_MPH), 113);
  assert.equal(integrateTo(MAX_SPEED_MPH, false, true, 1, MAX_SPEED_MPH), 78);
  assert.equal(integrateTo(1, false, false, 1, MAX_SPEED_MPH), 0);
  assert.equal(integrateTo(0, true, false, 60, MAX_SPEED_MPH), MAX_SPEED_MPH);
});

test('the wheel winds on slower than it centres, and nothing turns standing still', () => {
  assert.equal(steerToward(0, 1, 1), 1);
  assert.equal(steerToward(1, 0, 1), 0);
  assert.ok(Math.abs(steerToward(0, 0.5, 0.05) - 0.16) < 1e-12); // 3.2/s for 50 ms
  assert.equal(steerToward(0.5, -1, 1), -1); // a sign change self-centres
  assert.equal(yawShare(0), 0);
  assert.ok(yawShare(50) > 0);
});

test('a climb is pedal-free, clamped, and a car never leaves the road', () => {
  assert.equal(climbToward(FLY_START_ALT_M, true, false, 1), FLY_START_ALT_M + 24);
  assert.equal(climbToward(FLY_MAX_ALT_M, true, false, 1), FLY_MAX_ALT_M);
  assert.equal(climbToward(13, false, true, 1), 12);
  assert.equal(climbToward(FLY_START_ALT_M, false, false, 1), FLY_START_ALT_M);
});

test('metres and bearings use the same local frame as the room', () => {
  const [northLat] = offset(0, 0, 111.32, 0);
  assert.ok(Math.abs(northLat - 0.001) < 1e-9);
  assert.ok(Math.abs(bearingTo(0, 0, 0, 0.001) - 90) < 0.001);
});

test('the mode and the name follow the page’s rules', () => {
  assert.equal(modeOf('fly'), 'fly');
  assert.equal(modeOf('Flying'), 'fly');
  assert.equal(modeOf('drive'), 'drive');
  assert.equal(modeOf(undefined), 'drive');
  assert.equal(cleanName('  Alice   Smith '), 'Alice Smith');
  assert.equal(cleanName(''), 'Driver');
  assert.equal(cleanName('a'.repeat(40)).length, 18);
});

test('a route is filtered to the earth and capped at 400 points', () => {
  const kept = validRoute([
    { lat: 33, lon: -112 },
    { lat: 100, lon: 0 },
    { lat: 0, lon: 200 },
    { lat: Number.NaN, lon: 0 },
    null,
  ]);
  assert.deepEqual(kept, [{ lat: 33, lon: -112 }]);
  assert.equal(validRoute(routeOf(500)).length, 400);
  assert.deepEqual(validRoute(undefined), []);
});

test('five checkpoints end at the last point, without duplicates', () => {
  assert.deepEqual(checkpointIndices(routeOf(10)), [2, 4, 6, 8, 9]);
  assert.deepEqual(checkpointIndices(routeOf(4)), [1, 2, 3]);
  assert.deepEqual(checkpointIndices(routeOf(2)), [1]);
});

test('the first joiner’s route is the room’s, and the room fills to 24', () => {
  const room = createRoom();
  const first = routeOf(3);
  assert.ok(enter(room, { name: 'A', route: first }, 1_000));
  assert.equal(room.route.length, 3);
  const replacement = [{ lat: 1, lon: 1 }, { lat: 2, lon: 2 }];
  assert.ok(enter(room, { name: 'B', route: replacement }, 1_000));
  assert.equal(room.route[0].lat, first[0].lat, 'a later route cannot move the room');
  for (let index = room.players.size; index < MAX_PLAYERS; index += 1) {
    assert.ok(enter(room, { name: `P${index}` }, 1_000));
  }
  assert.equal(room.players.size, MAX_PLAYERS);
  assert.equal(enter(room, { name: 'late' }, 1_000), null);
});

test('a resume token keeps the same car, score and all', () => {
  const room = createRoom();
  const first = enter(room, { name: 'A', route: routeOf(3) }, 1_000);
  room.players.get(first.id).player.score = 7;
  const again = enter(room, { name: 'Somebody else', resumeToken: first.resumeToken }, 2_000);
  assert.equal(again.id, first.id);
  assert.equal(room.players.size, 1);
  assert.equal(room.players.get(first.id).player.score, 7);
  assert.equal(room.players.get(first.id).player.connected, true);
});

test('throttle moves a car along its bearing, and ten steps is half a second', () => {
  const room = createRoom();
  const { id } = seat(room, 'A', 33.45, -112.07, 90);
  applyInput(room, id, { kind: 'input', throttle: true, seq: 1 }, 1_000);
  for (let step = 0; step < 10; step += 1) {
    stepRoom(room, 1_000);
  }
  const player = room.players.get(id).player;
  assert.equal(player.speedMph, 10); // 20 mph/s for 0.5 s
  assert.ok(player.lon > -112.07, 'bearing 90 travels east');
  assert.equal(player.lat, 33.45);
});

test('a plane climbs with rise, and a car stays on the road', () => {
  const room = createRoom();
  const plane = seat(room, 'Plane', 33.45, -112.07, 0, 'fly');
  applyInput(room, plane.id, { kind: 'input', rise: true, seq: 1 }, 1_000);
  for (let step = 0; step < 10; step += 1) {
    stepRoom(room, 1_000);
  }
  assert.ok(room.players.get(plane.id).player.altitude > FLY_START_ALT_M);
  const car = seat(room, 'Car', 33.45, -112.06, 0, 'drive');
  room.players.get(car.id).player.altitude = 50;
  stepRoom(room, 1_000);
  assert.equal(room.players.get(car.id).player.altitude, 0);
});

test('a paintball breaks on the car in the cone and scores the hit', () => {
  const room = createRoom();
  const shooter = seat(room, 'Shooter', 33.45, -112.07, 90);
  const [targetLat, targetLon] = offset(33.45, -112.07, 15, 90);
  const target = seat(room, 'Target', targetLat, targetLon, 270);
  applyInput(room, shooter.id, { kind: 'input', fire: true, seq: 1 }, 1_000);
  stepRoom(room, 1_000);
  // One trigger pull: a held trigger would fire again after 450 ms and the
  // second ball would land inside the same assertion window.
  applyInput(room, shooter.id, { kind: 'input', fire: false, seq: 2 }, 1_000);
  for (let step = 1; step < 12; step += 1) {
    stepRoom(room, 1_000 + step * 50);
  }
  assert.equal(room.players.get(target.id).player.health, 66);
  assert.equal(room.players.get(shooter.id).player.score, 1);
  assert.equal(room.splats.length, 1);
  assert.equal(room.splats[0].victim, target.id);
  assert.equal(room.players.get(target.id).player.connected, true);
});

test('a ball fired at nothing lands without a splat', () => {
  const room = createRoom();
  const shooter = seat(room, 'Shooter', 33.45, -112.07, 90);
  applyInput(room, shooter.id, { kind: 'input', fire: true, seq: 1 }, 1_000);
  stepRoom(room, 1_000);
  applyInput(room, shooter.id, { kind: 'input', fire: false, seq: 2 }, 1_000);
  for (let step = 1; step < 40; step += 1) {
    stepRoom(room, 1_000 + step * 50);
  }
  assert.equal(room.splats.length, 0);
  assert.equal(room.shots.length, 0);
});

test('an intercept is the smaller positive root, or none for a pulling-away target', () => {
  assert.ok(Math.abs(interceptSeconds(10, 0, 0, 0, 60) - 1 / 6) < 1e-9);
  assert.equal(interceptSeconds(0, 0, 100, 0, 60), null);
});

test('crossing the last checkpoint pays a lap and puts the car on the grid', () => {
  const room = createRoom();
  const route = routeOf(6);
  const entered = enter(room, { name: 'A', route }, 1_000);
  const live = room.players.get(entered.id);
  live.player.lat = route[5].lat;
  live.player.lon = route[5].lon;
  live.player.bearing = 0;
  live.player.checkpoint = checkpointIndices(route).length - 1;
  stepRoom(room, 1_000);
  const after = room.players.get(entered.id).player;
  assert.equal(after.lap, 1);
  assert.equal(after.score, 3);
  assert.equal(after.checkpoint, 0);
  assert.equal(after.lat, route[0].lat);
  assert.equal(after.lon, route[0].lon);
});

test('a disconnected player is kept for the grace window, then dropped', () => {
  const room = createRoom();
  const { id } = seat(room, 'A', 33.45, -112.07, 90);
  room.players.get(id).player.connected = false;
  room.players.get(id).lastSeenMs = 1_000;
  stepRoom(room, 1_000 + 14_000);
  assert.equal(room.players.size, 1, 'inside the 15 s grace');
  stepRoom(room, 1_000 + 16_000);
  assert.equal(room.players.size, 0);
});

test('the lobby’s read is sorted by name and carries no token', () => {
  const room = createRoom();
  enter(room, { name: 'Zoe', route: routeOf(3) }, 1_000);
  enter(room, { name: 'Amy' }, 1_000);
  const body = statusBody(room);
  assert.equal(body.room, 'free-for-all');
  assert.deepEqual(body.players.map((row) => row.name), ['Amy', 'Zoe']);
  assert.equal(body.route, 3);
  assert.equal(JSON.stringify(body).includes('resumeToken'), false);
  assert.equal(JSON.stringify(snapshot(room)).includes('resumeToken'), false);
  assert.ok(AIM_CONE_DEG > 0);
});

test('the hub ticks on its own and tells its subscribers once per tick', () => {
  let clock = 1_000;
  const hub = new RoomHub({ tickMs: 60_000, now: () => clock });
  const seen = [];
  const stop = hub.subscribe((body) => seen.push(JSON.parse(body)));
  const entered = hub.enter({ name: 'A', route: routeOf(3) });
  hub.input(entered.id, { kind: 'input', throttle: true, seq: 1 });
  clock += 50;
  hub.tick();
  clock += 50;
  hub.tick();
  stop();
  hub.tick();
  assert.equal(seen.length, 2);
  assert.equal(seen[1].tick, 2);
  assert.ok(Math.abs(seen[1].players[0].speedMph - 2) < 1e-9);
  assert.equal(hub.statusJson().includes('A'), true);
  hub.stop();
});
