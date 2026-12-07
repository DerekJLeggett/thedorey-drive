import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { RoomHub, attachRoom } from '../room.mjs';
import { OP, acceptKey, encodeFrame } from '../websocket.mjs';

test('the handshake answers the RFC’s own example', () => {
  // RFC 6455 §1.3: key → accept, byte for byte.
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('a server frame picks the right length form', () => {
  const small = encodeFrame(OP.text, 'hello');
  assert.equal(small[0], 0x81);
  assert.equal(small[1], 5);
  assert.equal(small.subarray(2).toString(), 'hello');

  const medium = encodeFrame(OP.text, 'x'.repeat(300));
  assert.equal(medium[1], 126);
  assert.equal(medium.readUInt16BE(2), 300);
  assert.equal(medium.length, 4 + 300);

  const large = encodeFrame(OP.text, 'x'.repeat(70_000));
  assert.equal(large[1], 127);
  assert.equal(Number(large.readBigUInt64BE(2)), 70_000);
  assert.equal(large.length, 10 + 70_000);
});

test('attaching a room starts its clock, so a host cannot mount a still room', { timeout: 15_000 }, async (t) => {
  const hub = new RoomHub({ tickMs: 20 });
  const server = createServer((request, response) => response.writeHead(404).end());
  attachRoom(server, hub);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    hub.stop();
    server.close();
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.ok(hub.room.tick > 0, 'an attached room ticks without an explicit start()');
});

/** Every message a socket has seen, plus a predicate-driven wait over them. */
function collect(socket) {
  const messages = [];
  socket.addEventListener('message', (event) => {
    try {
      messages.push(JSON.parse(String(event.data)));
    } catch {
      /* a room only speaks JSON; a bad frame is not a message */
    }
  });
  return {
    messages,
    async wait(predicate, timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = messages.find(predicate);
        if (found) {
          return found;
        }
        if (Date.now() > deadline) {
          throw new Error(`no matching message; saw ${JSON.stringify(messages).slice(0, 400)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  };
}

function openSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('the websocket did not open'));
    }, 5_000);
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('the websocket errored before opening'));
    });
  });
}

test('two browsers join one hosted room, drive, and resume', { timeout: 30_000 }, async (t) => {
  if (typeof WebSocket !== 'function') {
    t.skip('this Node has no global WebSocket client');
    return;
  }
  const hub = new RoomHub({ tickMs: 25 }).start();
  const server = createServer((request, response) => {
    if ((request.url ?? '').startsWith('/room/status')) {
      response.writeHead(200, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
      });
      response.end(hub.statusJson());
      return;
    }
    response.writeHead(404).end();
  });
  attachRoom(server, hub);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `127.0.0.1:${port}`;
  const sockets = [];
  t.after(() => {
    for (const socket of sockets) {
      socket.close();
    }
    hub.stop();
    server.close();
  });

  const route = [
    { lat: 33.45, lon: -112.07 },
    { lat: 33.451, lon: -112.07 },
    { lat: 33.452, lon: -112.07 },
  ];

  const alice = await openSocket(`ws://${origin}/room`);
  sockets.push(alice);
  const a = collect(alice);
  alice.send(JSON.stringify({ kind: 'join', name: 'Alice', route, mode: 'drive' }));
  const helloA = await a.wait((message) => message.kind === 'hello');
  assert.ok(helloA.playerId);
  assert.ok(helloA.resumeToken);
  assert.equal(helloA.world.route.length, 3);
  assert.equal(helloA.world.players.length, 1);
  assert.equal(helloA.world.players[0].name, 'Alice');
  assert.equal(helloA.world.players[0].mode, 'drive');

  const bob = await openSocket(`ws://${origin}/room`);
  sockets.push(bob);
  const b = collect(bob);
  bob.send(JSON.stringify({ kind: 'join', name: 'Bob', route, mode: 'fly' }));
  const helloB = await b.wait((message) => message.kind === 'hello');
  const bobRow = helloB.world.players.find((player) => player.name === 'Bob');
  assert.equal(bobRow.mode, 'fly');
  assert.equal(bobRow.altitude, 70);

  // Both connections draw the same room, and the lobby sees both without a socket.
  const both = await a.wait(
    (message) => message.kind === 'snapshot' && message.players.length === 2,
  );
  assert.deepEqual(
    both.players.map((player) => player.name).sort(),
    ['Alice', 'Bob'],
  );
  const status = await (await fetch(`http://${origin}/room/status`)).json();
  assert.equal(status.room, 'free-for-all');
  assert.deepEqual(status.players.map((player) => player.name).sort(), ['Alice', 'Bob']);
  assert.equal(status.route, 3);

  // A held throttle moves Alice, and the other page is told.
  alice.send(
    JSON.stringify({
      kind: 'input',
      throttle: true,
      brake: false,
      steering: 0,
      fire: false,
      rise: false,
      lower: false,
      seq: 1,
    }),
  );
  const moving = await b.wait(
    (message) =>
      message.kind === 'snapshot' &&
      message.players.some((player) => player.name === 'Alice' && player.speedMph > 0),
  );
  assert.ok(moving.players.find((player) => player.name === 'Alice').speedMph > 0);

  // A reload resumes the same car rather than seating a second one.
  alice.close();
  const again = await openSocket(`ws://${origin}/room`);
  sockets.push(again);
  const c = collect(again);
  again.send(
    JSON.stringify({
      kind: 'join',
      name: 'Alice',
      resumeToken: helloA.resumeToken,
      route,
      mode: 'drive',
    }),
  );
  const helloAgain = await c.wait((message) => message.kind === 'hello');
  assert.equal(helloAgain.playerId, helloA.playerId);
  assert.equal(helloAgain.world.players.length, 2, 'a resume is not a second car');
});

test('a street offered between matches becomes the next round’s map', { timeout: 20_000 }, async (t) => {
  if (typeof WebSocket !== 'function') {
    t.skip('this Node has no global WebSocket client');
    return;
  }
  const hub = new RoomHub({ tickMs: 25 }).start();
  const server = createServer((request, response) => response.writeHead(404).end());
  attachRoom(server, hub);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `127.0.0.1:${server.address().port}`;
  t.after(() => {
    hub.stop();
    server.close();
  });

  const first = [
    { lat: 33.45, lon: -112.07 },
    { lat: 33.451, lon: -112.07 },
  ];
  const next = [
    { lat: 40.7, lon: -74.0 },
    { lat: 40.7005, lon: -74.0 },
    { lat: 40.701, lon: -74.0 },
  ];
  const street = await openSocket(`ws://${origin}/room`);
  t.after(() => street.close());
  const seen = collect(street);
  street.send(JSON.stringify({ kind: 'join', name: 'Alice', route: first, mode: 'drive' }));
  const hello = await seen.wait((message) => message.kind === 'hello');
  assert.equal(hello.world.match.state, 'live');
  assert.equal(hello.world.match.round, 1);
  assert.ok(hello.world.match.remainingMs > 0);

  // One map at a time: a street offered while one is live is not taken.
  street.send(JSON.stringify({ kind: 'route', route: next }));
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(hub.room.route[0].lat, 33.45);
  assert.equal(hub.room.match.round, 1);

  // The state the clock reaches after the break: no street, waiting for one.
  hub.room.match.state = 'awaiting-map';
  hub.room.route = [];
  await seen.wait(
    (message) => message.kind === 'snapshot' && Array.isArray(message.route) && !message.route.length,
  );
  street.send(JSON.stringify({ kind: 'route', route: next }));
  const rotated = await seen.wait(
    (message) => message.kind === 'snapshot' && message.match?.round === 2,
  );
  assert.equal(rotated.match.state, 'live');
  assert.equal(rotated.route.length, next.length, 'the new street travels with the new round');
  // The snapshot lands on the tick after `startMatch`, so the clock has lost
  // at most that one 50 ms step rather than being exactly five minutes.
  assert.ok(rotated.match.remainingMs > 299_000, `clock ${rotated.match.remainingMs}`);
  assert.equal(
    hub.room.players.get(hello.playerId).player.lat,
    next[0].lat,
    'the cars are seated on the new grid',
  );
  street.close();
});
