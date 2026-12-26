import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { makeDrawing, normalizeStroke, rasterStroke } from './public/drawing.js';

const rooms = new Map();
const limits = new Map();
// Only resized API data is bounded; original files are decoded locally.
const MAX_BODY = 4 * 1024 * 1024;
const TTL = 6 * 60 * 60 * 1000;
const token = () => randomBytes(24).toString('base64url');
const fail = (status, message) => Object.assign(new Error(message), { status });
const safeName = name => String(name || 'Guest').trim().slice(0, 24) || 'Guest';
function imageBoard(aspectRatio) {
  const w = Math.min(840, 600 * aspectRatio), h = w / aspectRatio;
  return { x: 720 - w / 2, y: 510 - h / 2, w, h };
}
const headers = {
  'Cache-Control': 'no-store, private',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};
function json(res, status, data) {
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}
async function body(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw fail(413, 'Resized puzzle exceeds the API request size.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw fail(400, 'Invalid JSON.'); }
}
function emit(room, type, data) {
  room.events.push({ revision: ++room.revision, type, data: structuredClone(data) });
  if (room.events.length > 512) room.events.shift();
}
function release(room, p) {
  for (const [id, owner] of room.locks) if (owner === p.id) {
    room.locks.delete(id); emit(room, 'unlock', { id });
  }
}
function roster(room) {
  return [...room.players.values()].map(p => ({ id: p.id, name: p.name, color: p.color, online: p.online }));
}
function removeRoom(id, room) {
  room.image = ''; room.drawing.fill(0); room.drawingIds.clear();
  room.players.clear(); room.pieces = []; room.events = []; rooms.delete(id);
}
function touch(room, p) {
  p.lastSeen = Date.now();
  if (!p.online) { p.online = true; emit(room, 'players', roster(room)); }
}
function auth(room, req) {
  const key = req.headers.authorization?.replace(/^Bearer /, '');
  const p = [...room.players.values()].find(p => p.key === key);
  if (!p) throw fail(401, 'Room access is missing. Reopen the invitation.');
  touch(room, p); return p;
}
function state(room, withImage = false) {
  return { ...(withImage ? { image: room.image } : {}), revision: room.revision,
    cols: room.cols, rows: room.rows, pieces: room.pieces,
    board: room.board, started: room.started, locked: room.locked,
    locks: [...room.locks], players: roster(room), expires: room.expires,
    drawing: Buffer.from(room.drawing).toString('base64') };
}
function newPlayer(room, name) {
  if (room.players.size >= 8) throw fail(409, 'This room is full (8 players).');
  const palette = ['#be603d', '#468c85', '#8f70ad', '#ce9f42', '#5683ba', '#b76b87', '#6e8b44', '#8b7763'];
  const p = { id: token().slice(0, 12), key: token(), name: safeName(name), color: palette[room.players.size], online: true, lastSeen: Date.now() };
  room.players.set(p.id, p); return p;
}
function allowed(req) {
  // Browser requests must be same-origin. No CORS is enabled. Host/proxy must preserve Host.
  const origin = req.headers.origin;
  if (origin) {
    try { if (new URL(origin).host !== req.headers.host) throw new Error(); }
    catch { throw fail(403, 'Cross-origin requests are not allowed.'); }
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') throw fail(403, 'Cross-site request blocked.');
}
const index = fileURLToPath(new URL('./public/index.html', import.meta.url));
const app = fileURLToPath(new URL('./public/app.js', import.meta.url));
const style = fileURLToPath(new URL('./public/style.css', import.meta.url));
const drawingScript = fileURLToPath(new URL('./public/drawing.js', import.meta.url));
export const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://local');
    if (req.method === 'GET' && ['/', '/app.js', '/style.css', '/drawing.js'].includes(url.pathname)) {
      const path = url.pathname === '/' ? index : url.pathname === '/app.js' ? app : url.pathname === '/drawing.js' ? drawingScript : style;
      const type = url.pathname === '/' ? 'text/html; charset=utf-8' : url.pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8';
      res.writeHead(200, { ...headers, 'Content-Type': type }); return res.end(await readFile(path));
    }
    if (url.pathname === '/favicon.ico') { res.writeHead(204, headers); return res.end(); }
    if (url.pathname === '/health') return json(res, 200, { ok: true });
    allowed(req);
    if (!url.pathname.startsWith('/api/')) throw fail(404, 'Not found.');
    // Modest process-local flood guard; add deployment-level limits for a public service.
    const ip = req.socket.remoteAddress;
    let rate = limits.get(ip);
    if (!rate || Date.now() > rate.until) { rate = { n: 0, until: Date.now() + 60000 }; limits.set(ip, rate); }
    if (++rate.n > 10000) throw fail(429, 'Too many requests. Wait a minute.');
    if (req.method === 'POST' && url.pathname === '/api/rooms') {
      if (rooms.size >= 25) throw fail(503, 'Server is full. Please try later.');
      const data = await body(req);
      if (typeof data.image !== 'string' || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(data.image)) throw fail(400, 'A resized JPEG is required.');
      const cols = Number(data.cols), rows = Number(data.rows);
      if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 3 || cols > 50 || rows < 3 || rows > 50 || cols * rows > 2000) throw fail(400, 'Invalid piece count.');
      const aspectRatio = Number(data.aspectRatio ?? 1176 / 840);
      if (!Number.isFinite(aspectRatio) || aspectRatio <= 0) throw fail(400, 'Invalid image dimensions.');
      const id = token(), invite = token(), host = token();
      const room = { invite, host, image: data.image, cols, rows, players: new Map(), locks: new Map(),
        drawing: makeDrawing(), drawingIds: new Map(),
        revision: 0, events: [], board: imageBoard(aspectRatio), started: Date.now(), expires: Date.now() + TTL, locked: false,
        pieces: Array.from({ length: cols * rows }, (_, i) => {
          // Scatter around the central frame; every piece starts outside it.
          const side = i % 4; const u = Math.random();
          const x = side === 0 ? 70 + u * 90 : side === 1 ? 1200 + u * 80 : 300 + u * 760;
          const y = side === 2 ? 35 + u * 40 : side === 3 ? 870 + u * 40 : 230 + u * 520;
          return { id: i, x, y, placed: false };
        }) };
      const p = newPlayer(room, data.name); p.host = true;
      rooms.set(id, room);
      return json(res, 201, { id, invite, host, player: { id: p.id, key: p.key }, state: state(room, true) });
    }
    const match = url.pathname.match(/^\/api\/rooms\/([\w-]+)\/(join|sync|action|state)$/);
    if (!match) throw fail(404, 'Not found.');
    const [, id, action] = match, room = rooms.get(id);
    if (!room || Date.now() >= room.expires) {
      if (room) removeRoom(id, room, 'Room expired after six hours.');
      throw fail(404, 'This room has ended or expired.');
    }
    if (req.method === 'POST' && action === 'join') {
      const data = await body(req);
      if (data.invite !== room.invite) throw fail(403, 'Invalid invitation.');
      const existing = [...room.players.values()].find(p => p.key === data.key);
      if (room.locked && !existing) throw fail(403, 'The host has locked this room.');
      const p = existing || newPlayer(room, data.name); touch(room, p);
      emit(room, 'players', roster(room));
      return json(res, 200, { player: { id: p.id, key: p.key }, state: state(room, true) });
    }
    const p = auth(room, req);
    if (req.method === 'GET' && action === 'state') return json(res, 200, state(room));
    if (req.method === 'GET' && action === 'sync') {
      const since = Number(url.searchParams.get('since'));
      const earliest = room.events[0]?.revision ?? room.revision + 1;
      if (!Number.isInteger(since) || since < earliest - 1 || since > room.revision) return json(res, 200, { revision: room.revision, state: state(room) });
      return json(res, 200, { revision: room.revision, events: room.events.filter(e => e.revision > since) });
    }
    if (req.method !== 'POST' || action !== 'action') throw fail(405, 'Method not allowed.');
    const data = await body(req); let result = { ok: true };
    if (['delete', 'privacy'].includes(data.type)) {
      if (!p.host || data.host !== room.host) throw fail(403, 'Only the host can do that.');
      if (data.type === 'delete') { removeRoom(id, room, 'The host ended this room.'); return json(res, 200, { ok: true }); }
      room.locked = !!data.locked; emit(room, 'privacy', { locked: room.locked });
    } else if (data.type === 'leave') {
      release(room, p); room.players.delete(p.id); emit(room, 'players', roster(room));
    } else if (data.type === 'cursor') {
      if (Number.isFinite(data.x) && Number.isFinite(data.y)) emit(room, 'cursor', { player: p.id, x: data.x, y: data.y });
    } else if (data.type === 'draw') {
      let stroke;
      try { stroke = normalizeStroke(data.stroke); } catch (error) { throw fail(400, error.message); }
      const key = `${p.id}:${stroke.id}`;
      // A retry must not repaint an old stroke over a newer erasure.
      if (!room.drawingIds.has(key)) {
        rasterStroke(room.drawing, stroke);
        emit(room, 'drawing', { ...stroke, player: p.id });
        room.drawingIds.set(key, room.revision);
        if (room.drawingIds.size > 4096) room.drawingIds.delete(room.drawingIds.keys().next().value);
      }
      result.drawingRevision = room.drawingIds.get(key);
    } else {
      const piece = room.pieces[data.id];
      if (!piece || !Number.isInteger(data.id)) throw fail(400, 'Invalid piece.');
      if (piece.placed) throw fail(409, 'This piece is already placed.');
      if (data.type === 'grab') {
        if (room.locks.has(piece.id) && room.locks.get(piece.id) !== p.id) throw fail(409, 'Another player has that piece.');
        release(room, p); room.locks.set(piece.id, p.id); emit(room, 'lock', { id: piece.id, player: p.id });
      } else if (data.type === 'drop' || data.type === 'move') {
        if (room.locks.get(piece.id) !== p.id) throw fail(409, 'Pick up the piece again.');
        if (!Number.isFinite(data.x) || !Number.isFinite(data.y)) throw fail(400, 'Invalid position.');
        const b = room.board, x = b.x + piece.id % room.cols * b.w / room.cols, y = b.y + Math.floor(piece.id / room.cols) * b.h / room.rows;
        piece.x = Math.max(0, Math.min(1440 - b.w / room.cols, data.x));
        piece.y = Math.max(0, Math.min(1050 - b.h / room.rows, data.y));
        if (data.type === 'drop' && Math.hypot(data.x - x, data.y - y) < Math.min(b.w / room.cols, b.h / room.rows) * .32) {
          piece.x = x; piece.y = y; piece.placed = true;
        }
        if (data.type === 'drop') room.locks.delete(piece.id);
        const update = { ...piece, player: p.id };
        emit(room, data.type === 'move' ? 'moved' : 'piece', update); result.piece = update;
      } else throw fail(400, 'Unknown action.');
    }
    json(res, 200, result);
  } catch (error) {
    if (!res.headersSent) json(res, error.status || 500, { error: error.status ? error.message : 'Server error.' });
    else res.end();
  }
});
const sweep = setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms) {
    if (now >= room.expires) { removeRoom(id, room); continue; }
    let changed = false;
    for (const p of room.players.values()) if (p.online && now - p.lastSeen >= 15000) {
      p.online = false; release(room, p); changed = true;
    }
    if (changed) emit(room, 'players', roster(room));
  }
  for (const [ip, rate] of limits) if (now >= rate.until) limits.delete(ip);
}, 2000); sweep.unref();
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(Number(process.env.PORT || 3000), process.env.HOST || '0.0.0.0', () => console.log(`Private jigsaw running on port ${server.address().port}`));
}
