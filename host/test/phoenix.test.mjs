/**
 * The room's foe: a phoenix that rises out of the tarmac, spits a fan of paint
 * down the road, and takes a point from whoever it paints.
 *
 * The interesting failures are the quiet ones — a bird nobody can hit, a ball
 * that hits its own body, a score that goes negative, ashes that never clear —
 * so each of those is a test rather than a tuning note.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  HIT_DAMAGE,
  PHOENIX_ALT_M,
  PHOENIX_ASHES_TICKS,
  PHOENIX_BALLS_PER_VOLLEY,
  PHOENIX_ID,
  PHOENIX_MAX_HEALTH,
  PHOENIX_POINT_PENALTY,
  PHOENIX_RISE_AHEAD_M,
  PHOENIX_SHOT_DAMAGE,
  PHOENIX_VOLLEY_TICKS,
  PHOENIX_WRECK_POINTS,
  RoomHub,
  aimPoint,
  createRoom,
  distanceM,
  enter,
  offset,
  phoenixRow,
  snapshot,
  stepRoom,
} from '../room.mjs';

function routeOf(count, startLat = 33.45, startLon = -112.07) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.0001,
    lon: startLon,
  }));
}

/** Age the ashes past their wait and step once, which is how a bird rises. */
function risen(room) {
  room.phoenix.atTick = room.tick - PHOENIX_ASHES_TICKS;
  stepRoom(room, 1_000);
  assert.equal(room.phoenix.state, 'aloft', 'the bird should have risen');
}

/** A ball in flight, so a hit can be tested without waiting for a volley. */
function ballOf(room, shooter, lat, lon, altitude = 1.2) {
  room.nextShot += 1;
  room.shots.push({
    id: room.nextShot,
    shooter,
    lat,
    lon,
    altitude,
    east: 0,
    north: 0,
    up: 0,
    bornTick: room.tick,
  });
  return room.nextShot;
}

test('the ashes are cold until the wait is over, then a bird with a health bar', () => {
  const room = createRoom();
  enter(room, { name: 'A', route: routeOf(30) }, 1_000);
  stepRoom(room, 1_000);
  assert.equal(room.phoenix.state, 'ashes');
  assert.equal(phoenixRow(room), null, 'no bird, no row');
  assert.equal(snapshot(room).players.length, 1, 'and no phantom player');

  risen(room);
  assert.equal(room.phoenix.health, PHOENIX_MAX_HEALTH);
  const row = snapshot(room).players.find((player) => player.id === PHOENIX_ID);
  assert.ok(row, 'the bird travels as a row the page already draws');
  assert.equal(row.name, 'Phoenix');
  assert.equal(row.mode, 'fly');
  assert.equal(row.altitude, PHOENIX_ALT_M);
  assert.equal(row.health, 100);
  assert.equal(row.connected, true);
});

test('it rises down the road, not on the grid everybody is parked on', () => {
  const room = createRoom();
  const route = routeOf(60);
  enter(room, { name: 'A', route }, 1_000);
  risen(room);
  const away = distanceM(route[0].lat, route[0].lon, room.phoenix.lat, room.phoenix.lon);
  assert.ok(
    away >= PHOENIX_RISE_AHEAD_M * 0.9,
    `the bird rose ${away.toFixed(1)} m from the grid`,
  );
  // And it is ON the room's road, not off in a field.
  const nearest = route.reduce(
    (best, point) => Math.min(best, distanceM(point.lat, point.lon, room.phoenix.lat, room.phoenix.lon)),
    Infinity,
  );
  assert.ok(nearest < 20, `the bird rose ${nearest.toFixed(1)} m off the route`);
});

test('a road with no street and no players has nothing to rise from', () => {
  const room = createRoom();
  enter(room, { name: 'A' }, 1_000);
  room.phoenix.atTick = -PHOENIX_ASHES_TICKS * 3;
  for (let step = 0; step < 10; step += 1) {
    stepRoom(room, 1_000);
  }
  assert.equal(room.phoenix.state, 'ashes');
  assert.equal(room.shots.length, 0);
});

test('a volley is a fan of the bird’s own balls, spat downward every 3 s', () => {
  const room = createRoom();
  enter(room, { name: 'A', route: routeOf(80) }, 1_000);
  risen(room);
  const balls = () => room.shots.filter((ball) => ball.shooter === PHOENIX_ID);
  assert.equal(balls().length, 0, 'it does not spit the instant it rises');

  for (let step = 0; step < PHOENIX_VOLLEY_TICKS - 1; step += 1) {
    stepRoom(room, 1_000);
  }
  assert.equal(balls().length, 0);
  stepRoom(room, 1_000);
  const volley = balls();
  assert.equal(volley.length, PHOENIX_BALLS_PER_VOLLEY);
  assert.equal(
    new Set(volley.map((ball) => Math.atan2(ball.east, ball.north).toFixed(3))).size,
    PHOENIX_BALLS_PER_VOLLEY,
    'the fan covers different headings',
  );
  assert.equal(
    volley.every((ball) => ball.up < 0),
    true,
    'spat at the road, not at the sky',
  );
  assert.equal(
    volley.every((ball) => ball.altitude <= PHOENIX_ALT_M + 1e-9),
    true,
  );
});

test('being painted by the bird costs exactly one point and hurts less', () => {
  const room = createRoom();
  const target = enter(room, { name: 'Target', route: routeOf(30) }, 1_000);
  const live = room.players.get(target.id);
  live.player.score = 5;
  room.phoenix.state = 'aloft';
  room.phoenix.lat = live.player.lat;
  room.phoenix.lon = live.player.lon;
  ballOf(room, PHOENIX_ID, live.player.lat, live.player.lon, 1.5);

  stepRoom(room, 1_000);
  assert.equal(live.player.health, 100 - PHOENIX_SHOT_DAMAGE);
  assert.equal(live.player.score, 5 - PHOENIX_POINT_PENALTY);
  const splat = room.splats.at(-1);
  assert.equal(splat.shooter, PHOENIX_ID);
  assert.equal(splat.victim, target.id, 'the page can name the foe in its feed');
});

test('the bird cannot take a point from a player who has none', () => {
  const room = createRoom();
  const target = enter(room, { name: 'Rookie', route: routeOf(30) }, 1_000);
  const live = room.players.get(target.id);
  room.phoenix.state = 'aloft';
  room.phoenix.lat = live.player.lat;
  room.phoenix.lon = live.player.lon;
  ballOf(room, PHOENIX_ID, live.player.lat, live.player.lon, 1.5);

  stepRoom(room, 1_000);
  assert.equal(live.player.score, 0);
  assert.equal(live.player.health, 100 - PHOENIX_SHOT_DAMAGE);
});

test('a car’s paint breaks on the bird, and killing it pays the room’s last shot', () => {
  const room = createRoom();
  const shooter = enter(room, { name: 'Ace', route: routeOf(30) }, 1_000);
  const live = room.players.get(shooter.id);
  room.phoenix.state = 'aloft';
  room.phoenix.health = HIT_DAMAGE;
  room.phoenix.lat = live.player.lat;
  room.phoenix.lon = live.player.lon;
  ballOf(room, shooter.id, live.player.lat, live.player.lon);

  stepRoom(room, 1_000);
  assert.equal(room.phoenix.state, 'ashes');
  assert.equal(room.phoenix.atTick, room.tick);
  assert.equal(live.player.score, PHOENIX_WRECK_POINTS);
  assert.equal(live.foeWrecks, 1, 'a kill on the foe has its own counter');
  assert.equal(live.wrecks, 0, 'wrecking the bird is not wrecking a driver');
  assert.equal(room.shots.length, 0, 'the ball broke on it');
  assert.equal(snapshot(room).players.some((player) => player.id === PHOENIX_ID), false);

  // Ashes wait their window and then it comes back, which is the story.
  room.phoenix.atTick = room.tick - PHOENIX_ASHES_TICKS;
  stepRoom(room, 1_000);
  assert.equal(room.phoenix.state, 'aloft');
  assert.equal(room.phoenix.health, PHOENIX_MAX_HEALTH);
});

test('the bird’s own balls never hit the bird', () => {
  const room = createRoom();
  enter(room, { name: 'A', route: routeOf(30) }, 1_000);
  risen(room);
  const phoenix = room.phoenix;
  phoenix.health = 100;
  ballOf(room, PHOENIX_ID, phoenix.lat, phoenix.lon, PHOENIX_ALT_M);
  stepRoom(room, 1_000);
  assert.equal(phoenix.health, 100);
  assert.equal(phoenix.state, 'aloft');
});

test('aim assist points a car down the road at the bird', () => {
  const room = createRoom();
  const entered = enter(room, { name: 'A', route: routeOf(30) }, 1_000);
  room.phoenix.state = 'aloft';
  const [lat, lon] = offset(33.45, -112.07, 20, 0);
  room.phoenix.lat = lat;
  room.phoenix.lon = lon;

  const [aimLat, aimLon] = aimPoint(room, entered.id, 0, 33.45, -112.07, 0);
  assert.ok(Math.abs(aimLat - lat) < 1e-9);
  assert.ok(Math.abs(aimLon - lon) < 1e-9);

  // Behind the car it is not a target: the cone is still what aims. (Compare
  // METRES — a difference in degrees reads as "no difference" at these scales.)
  const [awayLat, awayLon] = aimPoint(room, entered.id, 0, 33.45, -112.07, 180);
  assert.ok(
    distanceM(awayLat, awayLon, lat, lon) > 30,
    'facing away must not snap to the bird',
  );
  assert.ok(Number.isFinite(awayLon));
});

test('the boss is in the room, not in the lobby’s list of people', () => {
  const hub = new RoomHub();
  hub.enter({ name: 'A', route: routeOf(30) });
  hub.room.phoenix.state = 'aloft';
  hub.room.phoenix.lat = 33.45;
  hub.room.phoenix.lon = -112.07;
  assert.equal(hub.snapshotJson().includes('Phoenix'), true);
  assert.equal(hub.statusJson().includes('Phoenix'), false);
  assert.equal(hub.worldJson().includes('Phoenix'), true);
});

test('the street raises its own city’s monster', () => {
  const streets = [
    { lat: 33.4484, lon: -112.074, id: 'phoenix', name: 'Phoenix', altitude: 7 },
    { lat: 35.6595, lon: 139.7005, id: 'godzilla', name: 'Godzilla', altitude: 0 },
    { lat: 40.7128, lon: -74.006, id: 'kong', name: 'King Kong', altitude: 0 },
    // Anywhere else keeps the fire bird rather than going without a foe.
    { lat: 51.5074, lon: -0.1278, id: 'phoenix', name: 'Phoenix', altitude: 7 },
  ];
  for (const street of streets) {
    const room = createRoom();
    enter(room, { name: 'A', route: routeOf(4, street.lat, street.lon) }, 1_000);
    room.phoenix.atTick = room.tick - PHOENIX_ASHES_TICKS;
    stepRoom(room, 1_000);
    const row = phoenixRow(room);
    assert.equal(row?.id, street.id, `${street.name} street`);
    assert.equal(row?.name, street.name);
    assert.equal(row?.altitude, street.altitude, `${street.name} walks or flies`);
  }
});

test('a Tokyo street spits Godzilla’s balls, not the bird’s', () => {
  const room = createRoom();
  enter(room, { name: 'A', route: routeOf(30, 35.6595, 139.7005) }, 1_000);
  risen(room);
  room.phoenix.lastVolleyTick = room.tick - PHOENIX_VOLLEY_TICKS;
  stepRoom(room, 2_000);
  assert.equal(room.boss, 'godzilla');
  const balls = room.shots.filter((ball) => ball.shooter === 'godzilla');
  assert.equal(balls.length, PHOENIX_BALLS_PER_VOLLEY);
});
