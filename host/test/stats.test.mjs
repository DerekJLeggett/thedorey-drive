import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { leaderboardBody, formatDuration, escapeHtml, sortOf } from '../leaderboard.mjs';
import { RoomHub, offset } from '../room.mjs';
import { StatsStore } from '../stats.mjs';

const KEY = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);

function routeOf(count, startLat = 33.45, startLon = -112.07) {
  return Array.from({ length: count }, (_, index) => ({
    lat: startLat + index * 0.0001,
    lon: startLon,
  }));
}

/**
 * A hub on a clock a test moves by hand, with an in-memory store.
 *
 * The tick is what accrues time, so these tests step the room rather than sleep:
 * a session that took an hour in the room takes a millisecond here, and the
 * clock is the same one the room uses for its grace window.
 */
function rig() {
  let clock = 1_000;
  const stats = new StatsStore({ now: () => clock });
  const hub = new RoomHub({ now: () => clock, stats });
  return {
    hub,
    stats,
    get clock() {
      return clock;
    },
    advance(ms) {
      clock += ms;
    },
    rowOf(key = KEY) {
      return stats.rowOf(key);
    },
  };
}

test('a session is credited from the room’s clock, not from a message', () => {
  const { hub, advance, rowOf, clock } = rig();
  const entered = hub.enter({ name: 'Ada', route: routeOf(3) }, KEY);
  assert.ok(entered);
  hub.input(entered.id, { kind: 'input', seq: 1 }, clock);

  advance(1_000);
  hub.input(entered.id, { kind: 'input', seq: 2 }, clock);
  hub.tick();
  hub.leave(entered.id);

  const row = rowOf();
  assert.ok(row, 'a key with a session gets a row');
  assert.equal(row.name, 'Ada');
  assert.equal(row.playedMs, 1_000);
  assert.equal(row.sessions, 1);
});

test('a leave that arrives twice, or after a resume, adds up once', () => {
  const { hub, advance, rowOf, clock } = rig();
  const entered = hub.enter({ name: 'Ada' }, KEY);
  hub.input(entered.id, { kind: 'input', seq: 1 }, clock);
  advance(1_000);
  hub.input(entered.id, { kind: 'input', seq: 2 }, clock);
  hub.tick();

  hub.leave(entered.id);
  hub.leave(entered.id); // the socket closing after a `leave` message
  assert.equal(rowOf().playedMs, 1_000);

  // A reload inside the grace window is the same session, and the time it was
  // gone is not time it was playing.
  advance(5_000);
  const again = hub.enter({ name: 'Ada', resumeToken: entered.resumeToken }, KEY);
  assert.equal(again.id, entered.id);
  advance(2_000);
  // The page resumes its input loop on open, which is what puts the car back on
  // the clock (time is credited to contact, not to a socket that says nothing).
  hub.input(again.id, { kind: 'input', seq: 3 }, clock);
  hub.tick();
  hub.leave(entered.id);

  const row = rowOf();
  assert.equal(row.playedMs, 3_000, 'the gap between the two segments is not play');
  assert.equal(row.sessions, 1, 'a resume is not a second session');
});

test('a player who vanishes is credited only to their last contact', () => {
  const { hub, advance, rowOf, clock } = rig();
  const entered = hub.enter({ name: 'Ghost' }, KEY);
  hub.input(entered.id, { kind: 'input', seq: 1 }, clock);
  advance(1_000);
  hub.input(entered.id, { kind: 'input', seq: 2 }, clock);

  // The socket dies. Nothing is heard again, and the grace window runs out.
  advance(20_000);
  hub.tick();
  assert.equal(hub.room.players.size, 0, 'the room evicted the player');

  const row = rowOf();
  assert.ok(row, 'an eviction still writes the session down');
  assert.equal(row.playedMs, 1_000, 'the 15 s of silence is not play time');
  assert.equal(row.sessions, 1);
});

test('hits, wrecks, laps and the best room are the room’s own numbers', () => {
  const { hub, advance, rowOf, clock } = rig();
  const shooter = hub.enter({ name: 'Shooter', route: routeOf(3) }, KEY);
  const [lat, lon] = offset(33.45, -112.07, 15, 90);
  const target = hub.enter({ name: 'Target', route: routeOf(3) }, OTHER);
  assert.ok(shooter && target);
  const targetLive = hub.room.players.get(target.id);
  targetLive.player.lat = lat;
  targetLive.player.lon = lon;

  const shooterLive = hub.room.players.get(shooter.id);
  shooterLive.player.bearing = 90;
  hub.input(shooter.id, { kind: 'input', fire: true, seq: 1 }, clock);
  hub.tick();
  hub.input(shooter.id, { kind: 'input', fire: false, seq: 2 }, clock);
  for (let step = 1; step < 12; step += 1) {
    advance(50);
    hub.tick();
  }
  hub.leave(shooter.id);

  const row = rowOf();
  assert.equal(row.hits, 1);
  assert.equal(row.wrecks, 0);
  assert.equal(row.shots, 1, 'one trigger pull is one ball');
  assert.equal(row.points, 1);
  assert.equal(row.bestScore, 1);
  // The other player was hit, not the shooter: a victim's row records nothing.
  assert.equal(rowOf(OTHER), null, 'a row exists when the session is reported');
});

test('the leaderboard orders by time by default, and limits what it answers', () => {
  const stats = new StatsStore({ now: () => 5_000 });
  stats.record({
    key: KEY,
    name: 'Ada',
    playedMs: 60_000,
    sessions: 1,
    points: 3,
    score: 3,
    foeWrecks: 2,
  });
  stats.record({ key: OTHER, name: 'Bob', playedMs: 10_000, sessions: 1, points: 40, score: 40 });
  stats.record({ key: KEY, name: 'Ada', playedMs: 30_000, sessions: 0, points: 2, score: 5 });

  const byTime = stats.leaderboard({ by: 'time' });
  assert.deepEqual(byTime.map((row) => row.name), ['Ada', 'Bob']);
  assert.equal(byTime[0].playedMs, 90_000, 'two reports of one player are one row');
  assert.equal(byTime[0].sessions, 1);
  assert.equal(byTime[0].points, 5);
  assert.equal(byTime[0].bestScore, 5);
  assert.equal(byTime[0].foeWrecks, 2, 'phoenix kills live on the row');

  assert.deepEqual(
    stats.leaderboard({ by: 'points' }).map((row) => row.name),
    ['Bob', 'Ada'],
  );
  assert.equal(stats.leaderboard({ limit: 1 }).length, 1);
  assert.ok(sortOf('nonsense') === 'time');

  const body = leaderboardBody(stats, { by: 'time', limit: '1', key: OTHER });
  assert.equal(body.by, 'time');
  assert.equal(body.players.length, 1);
  assert.equal(body.you.name, 'Bob');
  assert.equal(body.you.rank, 2);
  assert.equal(JSON.stringify(body).includes(KEY), false, 'a leaderboard never carries a key');
});

test('the record survives a restart, and a broken file is set aside', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drive-stats-'));
  try {
    const file = join(dir, 'nested', 'stats.json');
    const first = new StatsStore({ file, now: () => 10_000 });
    first.record({ key: KEY, name: 'Ada', playedMs: 500, sessions: 1, points: 4, score: 4 });
    assert.equal(first.close(), true, 'closing writes the record out');

    const second = new StatsStore({ file, now: () => 20_000 });
    assert.equal(second.size, 1);
    const row = second.rowOf(KEY);
    assert.equal(row.name, 'Ada');
    assert.equal(row.playedMs, 500);
    assert.equal(row.id.length, 16, 'a row is keyed by a hash of the key');

    writeFileSync(file, 'this is not json');
    const third = new StatsStore({ file, now: () => 30_000 });
    assert.equal(third.size, 0);
    assert.ok(third.lastError, 'the failure is reported, not swallowed');
    const kept = readdirSync(join(dir, 'nested')).find((name) => name.includes('.corrupt-'));
    assert.ok(kept, 'the unreadable file is kept as evidence');
    assert.equal(readFileSync(join(dir, 'nested', kept), 'utf8'), 'this is not json');
    assert.equal(existsSync(file), false, 'the bad document is moved aside, never overwritten in place');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a row needs a key, and an unnamed player is still a driver', () => {
  const stats = new StatsStore({ now: () => 1_000 });
  assert.equal(stats.record({ name: 'no key', playedMs: 10 }), null);
  assert.equal(stats.size, 0);
  stats.record({ key: KEY, name: '   ', playedMs: 10 });
  assert.equal(stats.rowOf(KEY).name, 'Driver');
  assert.equal(stats.rowOf('nonsense'), null);
});

test('durations and names are rendered for a person, not as markup', () => {
  assert.equal(formatDuration(0), '0 s');
  assert.equal(formatDuration(12_400), '12 s');
  assert.equal(formatDuration(90_000), '1 m 30 s');
  assert.equal(formatDuration(3_600_000), '1 h');
  assert.equal(formatDuration(5_400_000), '1 h 30 m');
  assert.equal(escapeHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
});
