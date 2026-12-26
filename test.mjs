import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { server } from './server.mjs';
import { DRAW_WIDTH, DRAW_HEIGHT, makeDrawing, normalizeStroke, rasterStroke } from './public/drawing.js';

server.listen(0, '127.0.0.1'); await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
after(() => { server.closeAllConnections(); server.close(); });
async function call(path, data, key) {
  const res = await fetch(base + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(5000),
  });
  return { status: res.status, data: await res.json(), headers: res.headers };
}
const image = 'data:image/jpeg;base64,/9j/' + 'AAAA'.repeat(100000) + '/9k=';
async function create(cols = 12, rows = 9) {
  const r = await call('/api/rooms', { image, cols, rows, name: 'Host' });
  assert.equal(r.status, 201); return r.data;
}
const inkAt = (bitmap, x, y) => !!(bitmap[(y * DRAW_WIDTH + x) >> 3] & (1 << ((y * DRAW_WIDTH + x) & 7)));
test('pixel pen interpolates gaps; eraser removes only touched pixels; brushes clip to the background', () => {
  const bitmap = makeDrawing();
  rasterStroke(bitmap, normalizeStroke({ id: 'line', erase: false, size: 1, points: [[10, 10], [20, 10]] }));
  for (let x = 10; x <= 20; x++) assert.equal(inkAt(bitmap, x, 10), true);
  rasterStroke(bitmap, { erase: true, size: 1, points: [[15, 10]] });
  assert.equal(inkAt(bitmap, 15, 10), false);
  assert.equal(inkAt(bitmap, 14, 10), true); assert.equal(inkAt(bitmap, 16, 10), true);
  rasterStroke(bitmap, { erase: false, size: 1, points: [[100, 100], [110, 110]] });
  for (let i = 100; i <= 110; i++) assert.equal(inkAt(bitmap, i, i), true);
  const clipped = makeDrawing(); rasterStroke(clipped, { erase: false, size: 64, points: [[0, 0]] });
  assert.equal(inkAt(clipped, 31, 31), true); assert.equal(inkAt(clipped, 32, 32), false);
  assert.equal(inkAt(clipped, DRAW_WIDTH - 1, DRAW_HEIGHT - 1), false);
  assert.throws(() => normalizeStroke({ id: 'bad', erase: false, size: 65, points: [[0, 0]] }));
  assert.throws(() => normalizeStroke({ id: 'bad', erase: false, size: 1, points: [[-1, 0]] }));
});
test('two players share pixel ink and partial erasing; late join/reconnect retains it; retries do not repaint erased ink', async () => {
  const r = await create(), path = `/api/rooms/${r.id}`;
  const guest = (await call(`${path}/join`, { invite: r.invite, name: 'Guest' })).data;
  const stroke = { id: 'pen-1', erase: false, size: 3, points: [[20, 20], [60, 20]] };
  assert.equal((await call(`${path}/action`, { type: 'draw', stroke })).status, 401);
  const pen = await call(`${path}/action`, { type: 'draw', stroke }, r.player.key);
  assert.equal(pen.status, 200);
  const live = await call(`${path}/sync?since=${guest.state.revision}`, undefined, guest.player.key);
  const event = live.data.events.find(e => e.type === 'drawing');
  assert.deepEqual(event.data.points, stroke.points); assert.equal(event.data.player, r.player.id);
  const erased = await call(`${path}/action`, { type: 'draw', stroke: { id: 'erase-1', erase: true, size: 5, points: [[40, 19], [40, 21]] } }, guest.player.key);
  assert.equal(erased.status, 200);
  const beforeRetry = (await call(`${path}/state`, undefined, guest.player.key)).data;
  const retry = await call(`${path}/action`, { type: 'draw', stroke }, r.player.key);
  assert.equal(retry.data.drawingRevision, pen.data.drawingRevision);
  const state = (await call(`${path}/state`, undefined, guest.player.key)).data;
  assert.equal(state.revision, beforeRetry.revision);
  const bitmap = Buffer.from(state.drawing, 'base64');
  assert.equal(inkAt(bitmap, 30, 20), true); assert.equal(inkAt(bitmap, 40, 20), false); assert.equal(inkAt(bitmap, 50, 20), true);
  assert.deepEqual(state.pieces, r.state.pieces); assert.deepEqual(state.locks, []);
  const late = await call(`${path}/join`, { invite: r.invite, name: 'Late guest' });
  assert.equal(late.data.state.drawing, state.drawing);
  for (let i = 0; i < 515; i++) await call(`${path}/action`, { type: 'cursor', x: i, y: 0 }, r.player.key);
  const resumed = await call(`${path}/sync?since=0`, undefined, guest.player.key);
  assert.equal(resumed.data.state.drawing, state.drawing);
  assert.equal((await call(`${path}/action`, { type: 'draw', stroke: { ...stroke, id: 'bad', points: [[DRAW_WIDTH, 0]] } }, guest.player.key)).status, 400);
  await call(`${path}/action`, { type: 'delete', host: r.host }, r.player.key);
});
test('large image + 1000 pieces: finite JSON sync, access checks, move locks, reconnect and deletion', async () => {
  const created = await create(40, 25);
  const { id, invite, host, player: owner } = created, path = `/api/rooms/${id}`;
  assert.equal(created.state.image, image); assert.equal(created.state.pieces.length, 1000);
  assert.equal((await call(`${path}/state`)).status, 401);
  assert.equal((await call(`${path}/join`, { invite: 'wrong' })).status, 403);
  const joined = await call(`${path}/join`, { invite, name: 'Friend' });
  const guest = joined.data.player; let revision = joined.data.state.revision;
  assert.equal(joined.data.state.image, image);
  const poll = async () => {
    const r = await call(`${path}/sync?since=${revision}`, undefined, guest.key);
    assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'application/json');
    assert.equal(r.headers.get('cache-control'), 'no-store, private');
    assert.equal(JSON.stringify(r.data).includes('data:image'), false);
    revision = r.data.revision; return r.data;
  };
  assert.deepEqual((await poll()).events, []);
  assert.equal((await call(`${path}/action`, { type: 'drop', id: 0, x: 300, y: 210 }, guest.key)).status, 409);
  assert.equal((await call(`${path}/action`, { type: 'grab', id: 0 }, owner.key)).status, 200);
  assert.equal((await call(`${path}/action`, { type: 'grab', id: 0 }, guest.key)).status, 409);
  assert.equal((await poll()).events.find(e => e.type === 'lock').data.player, owner.id);
  assert.equal((await call(`${path}/action`, { type: 'move', id: 0, x: 301, y: 211 }, guest.key)).status, 409);
  assert.equal((await call(`${path}/action`, { type: 'move', id: 0, x: 301, y: 211 }, owner.key)).status, 200);
  const drop = await call(`${path}/action`, { type: 'drop', id: 0, x: 302, y: 212 }, owner.key);
  assert.equal(drop.status, 200); assert.equal(drop.data.piece.placed, true);
  const events = (await poll()).events;
  assert.equal(events.find(e => e.type === 'moved').data.x, 301);
  const placed = events.find(e => e.type === 'piece').data;
  assert.equal(placed.placed, true); assert.equal(placed.x, 300); assert.equal(placed.y, 210);
  // Simulate a disconnection: perform changes without polling, then resume from the old revision.
  await call(`${path}/action`, { type: 'privacy', host, locked: true }, owner.key);
  assert.equal((await poll()).events.find(e => e.type === 'privacy').data.locked, true);
  assert.equal((await call(`${path}/join`, { invite, name: 'Late guest' })).status, 403);
  const rejoined = await call(`${path}/join`, { invite, key: guest.key });
  assert.equal(rejoined.status, 200); assert.equal(rejoined.data.player.key, guest.key);
  const snapshot = await call(`${path}/state`, undefined, guest.key);
  assert.equal(snapshot.data.pieces[0].placed, true);
  assert.equal('image' in snapshot.data, false);
  assert.equal(JSON.stringify(snapshot.data).includes(owner.key), false);
  assert.equal((await call(`${path}/action`, { type: 'delete', host }, guest.key)).status, 403);
  assert.equal((await call(`${path}/action`, { type: 'delete', host }, owner.key)).status, 200);
  assert.equal((await call(`${path}/sync?since=${revision}`, undefined, guest.key)).status, 404);
  assert.equal((await call(`${path}/join`, { invite })).status, 404);
});
test('all UI piece counts are accepted by the server', async () => {
  for (const [cols, rows] of [[8, 6], [12, 9], [16, 12], [20, 15], [25, 20], [40, 25]]) {
    const r = await create(cols, rows); assert.equal(r.state.pieces.length, cols * rows);
    await call(`/api/rooms/${r.id}/action`, { type: 'delete', host: r.host }, r.player.key);
  }
});
test('image proportions determine the shared board and correct snap positions', async () => {
  for (const aspectRatio of [1, 2 / 3, 4, 1 / 4]) {
    const created = await call('/api/rooms', { image, cols: 8, rows: 6, aspectRatio, name: 'Host' });
    assert.equal(created.status, 201);
    const r = created.data, b = r.state.board, path = `/api/rooms/${r.id}`;
    assert.ok(Math.abs(b.w / b.h - aspectRatio) < 1e-10);
    assert.ok(b.w <= 840 && b.h <= 600);
    const guest = await call(`${path}/join`, { invite: r.invite });
    assert.deepEqual(guest.data.state.board, b);
    // The old fixed frame's origin must not snap on any of these new shapes.
    await call(`${path}/action`, { type: 'grab', id: 0 }, r.player.key);
    const wrong = await call(`${path}/action`, { type: 'drop', id: 0, x: 300, y: 210 }, r.player.key);
    assert.equal(wrong.data.piece.placed, false);
    // Check the far corner, so both cell dimensions and the board origin matter.
    const id = 47, x = b.x + b.w * 7 / 8, y = b.y + b.h * 5 / 6;
    await call(`${path}/action`, { type: 'grab', id }, r.player.key);
    const drop = await call(`${path}/action`, { type: 'drop', id, x: x + .1, y: y + .1 }, r.player.key);
    assert.equal(drop.data.piece.placed, true);
    assert.ok(Math.abs(drop.data.piece.x - x) < 1e-10);
    assert.ok(Math.abs(drop.data.piece.y - y) < 1e-10);
    const s = await call(`${path}/state`, undefined, guest.data.player.key);
    assert.equal(s.data.pieces[id].placed, true);
    await call(`${path}/action`, { type: 'delete', host: r.host }, r.player.key);
  }
  assert.equal((await call('/api/rooms', { image, cols: 8, rows: 6, aspectRatio: -1 })).status, 400);
});
test('long disconnect falls back to a full state without retransmitting the image', async () => {
  const r = await create(); const path = `/api/rooms/${r.id}`;
  for (let i = 0; i < 515; i++) await call(`${path}/action`, { type: 'cursor', x: i, y: 0 }, r.player.key);
  const sync = await call(`${path}/sync?since=0`, undefined, r.player.key);
  assert.equal(sync.status, 200); assert.equal(sync.data.state.pieces.length, 108);
  assert.equal(sync.data.revision, 515); assert.equal('image' in sync.data.state, false);
  await call(`${path}/action`, { type: 'delete', host: r.host }, r.player.key);
});
test('invalid images, piece counts and cross-origin creation are rejected', async () => {
  assert.equal((await call('/api/rooms', { image: 'https://example.com/pic.jpg', cols: 8, rows: 6 })).status, 400);
  assert.equal((await call('/api/rooms', { image, cols: 200, rows: 6 })).status, 400);
  assert.equal((await call('/api/rooms', { image, cols: 50, rows: 50 })).status, 400);
  assert.equal((await call('/api/rooms', { image: 'data:image/svg+xml;base64,AAA', cols: 8, rows: 6 })).status, 400);
  const res = await fetch(base + '/api/rooms', { method: 'POST', headers: { Origin: 'https://other.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ image, cols: 8, rows: 6 }) });
  assert.equal(res.status, 403);
});
