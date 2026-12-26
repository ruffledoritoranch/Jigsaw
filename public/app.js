"use strict";
import { DRAW_WIDTH, DRAW_HEIGHT, DRAW_BYTES, makeDrawing, rasterStroke } from './drawing.js';
const $ = id => document.getElementById(id);
const canvas = $('puzzle'), ctx = canvas.getContext('2d');
const W = DRAW_WIDTH, H = DRAW_HEIGHT;
const background = document.createElement('canvas'); background.width = W; background.height = H;
const backgroundCtx = background.getContext('2d');
let drawingState = makeDrawing(), displayDrawing = makeDrawing(), drawingDirty = false;
let pendingDrawing = [], drawingRequest = null, drawingTimer = null, drawingEpoch = 0, drawingSerial = 0;
let brush = null;
let image = new Image(), selectedImage = null, game = null, room = null;
let me = { id: 'local', name: 'You' }, players = [], cursors = new Map();
let paths = [], drawOrder = [], lockMap = new Map(), revision = 0;
let drag = null, pan = null, pendingGrab = false, pendingDrop = false;
let scale = 1, baseScale = 1, ox = 0, oy = 0, edges = false;
let generation = 0, connectionReady = false, lastCursor = 0;
let moveRequest = null, loadingImage = false;
let syncError = '';
function message(text = '') { $('message').textContent = text; }
function status(text) { $('connection').textContent = text; }
function readDrawing(encoded) {
  if (!encoded) return makeDrawing();
  const bytes = atob(encoded);
  if (bytes.length !== DRAW_BYTES) throw new Error('Invalid background drawing.');
  return Uint8Array.from(bytes, c => c.charCodeAt(0));
}
function resetDrawing(encoded) {
  drawingEpoch++; clearTimeout(drawingTimer); drawingTimer = null; drawingRequest = null;
  pendingDrawing = []; brush = null; drawingState = readDrawing(encoded);
  displayDrawing = makeDrawing(); drawingDirty = true;
}
function paintDrawingStamp(x, y, w, h, erase) {
  if (erase) backgroundCtx.clearRect(x, y, w, h);
  else { backgroundCtx.fillStyle = '#000'; backgroundCtx.fillRect(x, y, w, h); }
}
function refreshDrawing() {
  if (!drawingDirty) return;
  displayDrawing = new Uint8Array(drawingState);
  for (const stroke of pendingDrawing) rasterStroke(displayDrawing, stroke);
  const pixels = backgroundCtx.createImageData(W, H);
  for (let byte = 0; byte < displayDrawing.length; byte++) {
    const value = displayDrawing[byte];
    if (value) for (let bit = 0; bit < 8; bit++) if (value & (1 << bit)) pixels.data[(byte * 8 + bit) * 4 + 3] = 255;
  }
  backgroundCtx.putImageData(pixels, 0, 0); drawingDirty = false;
}
function scheduleDrawing(delay = 120) {
  if (!room || drawingTimer !== null) return;
  drawingTimer = setTimeout(() => { drawingTimer = null; flushDrawing(); }, delay);
}
function flushDrawing() {
  clearTimeout(drawingTimer); drawingTimer = null;
  if (drawingRequest || !room) return drawingRequest;
  const stroke = pendingDrawing.find(s => !s.sent);
  if (!stroke) return;
  stroke.closed = true; stroke.sent = true;
  const epoch = drawingEpoch;
  drawingRequest = (async () => {
    let retry = 120;
    try {
      const result = await action({ type: 'draw', stroke: { id: stroke.id, erase: stroke.erase, size: stroke.size, points: stroke.points } });
      if (epoch !== drawingEpoch) return;
      stroke.accepted = result.drawingRevision;
      if (revision >= stroke.accepted) {
        pendingDrawing = pendingDrawing.filter(s => s !== stroke); drawingDirty = true; draw();
      }
    } catch (error) {
      if (epoch !== drawingEpoch) return;
      if (error.status === 401 || error.status === 404) { stopRoom(error.message); return; }
      if (error.status && error.status !== 429) {
        pendingDrawing = pendingDrawing.filter(s => s !== stroke); drawingDirty = true; draw();
      } else { stroke.sent = false; retry = 1500; syncError = error.message; }
      message(error.message);
    } finally {
      if (epoch === drawingEpoch) {
        drawingRequest = null;
        if (pendingDrawing.some(s => !s.sent)) scheduleDrawing(retry);
      }
    }
  })();
  return drawingRequest;
}
function pixelPoint(e) {
  const p = point(e);
  return [Math.max(0, Math.min(W - 1, Math.round(p.x))), Math.max(0, Math.min(H - 1, Math.round(p.y)))];
}
function recordDrawing(from, to) {
  refreshDrawing();
  const segment = { erase: brush.erase, size: brush.size, points: [from, to] };
  if (room) {
    let stroke = pendingDrawing.at(-1);
    if (!stroke || stroke.closed || stroke.points.length >= 64 || stroke.erase !== brush.erase || stroke.size !== brush.size) {
      stroke = { id: `${me.id}:${Date.now()}:${++drawingSerial}`, erase: brush.erase, size: brush.size,
        points: [from], sent: false, closed: false };
      pendingDrawing.push(stroke);
    }
    const last = stroke.points.at(-1);
    if (last[0] !== to[0] || last[1] !== to[1]) stroke.points.push(to);
    scheduleDrawing();
  } else rasterStroke(drawingState, segment);
  rasterStroke(displayDrawing, segment, paintDrawingStamp); draw();
}
function imageBoard(aspectRatio) {
  const w = Math.min(840, 600 * aspectRatio), h = w / aspectRatio;
  return { x: 720 - w / 2, y: 510 - h / 2, w, h };
}
function imageGrid(count, aspectRatio) {
  let best, score = Infinity;
  for (let cols = 3; cols <= 50; cols++) {
    const rows = count / cols;
    if (!Number.isInteger(rows) || rows < 3 || rows > 50) continue;
    const next = Math.abs(Math.log((cols / rows) / aspectRatio));
    if (next < score) { best = { cols, rows }; score = next; }
  }
  if (!best) throw new Error('Invalid piece count.');
  return best;
}
function sampleImage() {
  const c = document.createElement('canvas'); c.width = 1176; c.height = 840;
  const g = c.getContext('2d'); g.textAlign = 'center'; g.textBaseline = 'middle'; g.font = '26px sans-serif';
  for (let y = 0; y < 9; y++) for (let x = 0; x < 12; x++) {
    g.fillStyle = (x + y) % 2 ? '#ddd' : '#fff'; g.fillRect(x * 98, y * 840 / 9, 98, 840 / 9);
    g.fillStyle = '#000'; g.fillText(String(y * 12 + x + 1), x * 98 + 49, (y + .5) * 840 / 9);
  }
  return c.toDataURL('image/jpeg', .85);
}
function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image(); img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Cannot read image. Choose a JPG, PNG or WebP.')); img.src = src;
  });
}
async function api(path, data) {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...(room ? { Authorization: `Bearer ${room.key}` } : {}) },
      body: data === undefined ? undefined : JSON.stringify(data), signal: controller.signal,
      cache: 'no-store', referrerPolicy: 'no-referrer'
    });
    const result = await res.json();
    if (!res.ok) throw Object.assign(new Error(result.error || `HTTP ${res.status}`), { status: res.status });
    return result;
  } catch (e) {
    if (e.status) throw e;
    throw new Error('Server unavailable. Check the server or connection.');
  } finally { clearTimeout(timer); }
}
async function action(data) {
  if (!room) throw new Error('Room is closed.');
  const result = await api(`/api/rooms/${room.id}/action`, data);
  if (room) markConnected();
  return result;
}
function markConnected() {
  connectionReady = true; status('Connected'); controls();
  if (syncError && $('message').textContent === syncError) message();
  syncError = '';
}
function piecePath(id) {
  const b = game.board, w = b.w / game.cols, h = b.h / game.rows, row = Math.floor(id / game.cols), col = id % game.cols;
  const p = new Path2D(); p.moveTo(0, 0);
  // Adjacent sides use opposite normals, so tabs and sockets match exactly.
  function side(x1, y1, x2, y2, sign) {
    const dx = x2 - x1, dy = y2 - y1, nx = dy / Math.hypot(dx, dy), ny = -dx / Math.hypot(dx, dy), depth = Math.min(w, h) * .19 * sign;
    const at = (t, n = 0) => [x1 + dx * t + nx * depth * n, y1 + dy * t + ny * depth * n];
    if (!sign) { p.lineTo(x2, y2); return; }
    p.lineTo(...at(.35)); p.bezierCurveTo(...at(.44), ...at(.34, 1), ...at(.5, 1)); p.bezierCurveTo(...at(.66, 1), ...at(.56), ...at(.65)); p.lineTo(x2, y2);
  }
  side(0, 0, w, 0, row === 0 ? 0 : ((row + col) % 2 ? 1 : -1));
  side(w, 0, w, h, col === game.cols - 1 ? 0 : ((row + col) % 2 ? 1 : -1));
  side(w, h, 0, h, row === game.rows - 1 ? 0 : ((row + col) % 2 ? 1 : -1));
  side(0, h, 0, 0, col === 0 ? 0 : ((row + col) % 2 ? 1 : -1));
  p.closePath(); return p;
}
function renderPlayers() {
  $('players').textContent = players.map(p => `${p.name}${p.id === me.id ? ' (you)' : ''}${p.online ? '' : ' (away)'}`).join(', ');
}
function updateProgress() {
  if (!game) { $('placedText').textContent = ''; $('completion').hidden = true; return; }
  const n = game.pieces.filter(p => p.placed).length;
  $('placedText').textContent = `${n} / ${game.pieces.length}`;
  $('completion').hidden = n !== game.pieces.length;
}
function controls() {
  $('setupForm').hidden = !!room;
  $('roomControls').hidden = !room;
  $('hostControls').hidden = !room?.host;
  $('leaveRoom').hidden = !room || !!room.host;
  $('retry').hidden = !room || connectionReady;
  if (!room) $('invitation').hidden = true;
}
async function applyState(s) {
  image = await loadImage(s.image); game = s; revision = s.revision || 0;
  resetDrawing(s.drawing);
  players = s.players || []; lockMap = new Map(s.locks || []);
  drawOrder = game.pieces.map(p => p.id); paths = game.pieces.map(p => piecePath(p.id));
  $('thumbnail').src = s.image; $('lockRoom').checked = !!s.locked;
  renderPlayers(); updateProgress(); controls(); fit(); draw();
}
async function localGame(src, cols = 12, rows = 9) {
  const source = await loadImage(src), aspectRatio = source.width / source.height;
  ({ cols, rows } = imageGrid(cols * rows, aspectRatio));
  const pieces = Array.from({ length: cols * rows }, (_, id) => {
    const side = id % 4, u = Math.random();
    return { id, x: side === 0 ? 65 + u * 100 : side === 1 ? 1200 + u * 65 : 300 + u * 760,
      y: side === 2 ? 38 + u * 40 : side === 3 ? 870 + u * 40 : 230 + u * 520, placed: false };
  });
  await applyState({ image: src, cols, rows, pieces, board: imageBoard(aspectRatio), started: Date.now() });
  status('Solo');
}
function fit() {
  const r = canvas.getBoundingClientRect(); baseScale = Math.min(r.width / W, r.height / H) * .94; scale = baseScale;
  ox = (r.width - W * scale) / 2; oy = (r.height - H * scale) / 2; updateZoom();
}
function resize() {
  const r = canvas.getBoundingClientRect(), d = Math.min(devicePixelRatio || 1, 2);
  canvas.width = Math.round(r.width * d); canvas.height = Math.round(r.height * d);
  if (game) { fit(); draw(); }
}
function updateZoom() { $('zoomLabel').textContent = Math.round(scale / baseScale * 100) + '%'; }
function zoom(factor) {
  const r = canvas.getBoundingClientRect(), ns = Math.max(baseScale * .65, Math.min(baseScale * 12, scale * factor));
  ox = r.width / 2 - (r.width / 2 - ox) * ns / scale;
  oy = r.height / 2 - (r.height / 2 - oy) * ns / scale;
  scale = ns; updateZoom(); draw();
}
function edge(id) {
  const x = id % game.cols, y = Math.floor(id / game.cols);
  return x === 0 || y === 0 || x === game.cols - 1 || y === game.rows - 1;
}
function draw() {
  const r = canvas.getBoundingClientRect(), d = Math.min(devicePixelRatio || 1, 2);
  ctx.setTransform(d, 0, 0, d, 0, 0); ctx.clearRect(0, 0, r.width, r.height);
  if (!game || !image.complete) return;
  ctx.translate(ox, oy); ctx.scale(scale, scale);
  refreshDrawing(); ctx.save(); ctx.imageSmoothingEnabled = false;
  ctx.drawImage(background, 0, 0, W, H); ctx.restore();
  const b = game.board, w = b.w / game.cols, h = b.h / game.rows;
  ctx.strokeStyle = '#000'; ctx.lineWidth = 1; ctx.strokeRect(b.x, b.y, b.w, b.h);
  const order = [...drawOrder.filter(id => game.pieces[id].placed), ...drawOrder.filter(id => !game.pieces[id].placed)];
  for (const id of order) {
    const p = game.pieces[id]; if (edges && !p.placed && !edge(id) && drag?.id !== id) continue;
    ctx.save(); ctx.translate(p.x, p.y);
    ctx.fillStyle = '#fff'; ctx.fill(paths[id]);
    ctx.save(); ctx.clip(paths[id]);
    ctx.drawImage(image, -(id % game.cols) * w, -Math.floor(id / game.cols) * h, b.w, b.h); ctx.restore();
    ctx.strokeStyle = lockMap.has(id) && lockMap.get(id) !== me.id ? '#b00' : '#000';
    ctx.lineWidth = drag?.id === id ? 2 : .7; ctx.stroke(paths[id]); ctx.restore();
  }
  for (const [id, c] of cursors) {
    if (Date.now() - c.time > 3000 || id === me.id) continue;
    const p = players.find(p => p.id === id); if (!p) continue;
    ctx.fillStyle = p.color; ctx.fillRect(c.x, c.y, 7, 7);
    ctx.font = '16px sans-serif'; ctx.textAlign = 'left'; ctx.fillText(p.name, c.x + 10, c.y + 16);
  }
}
function point(e) {
  const r = canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left - ox) / scale, y: (e.clientY - r.top - oy) / scale };
}
function hitPiece(pos) {
  ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
  try {
    for (const id of [...drawOrder].reverse()) {
      const p = game.pieces[id]; if (p.placed || (edges && !edge(id))) continue;
      if (ctx.isPointInPath(paths[id], pos.x - p.x, pos.y - p.y)) return p;
    }
  } finally { ctx.restore(); }
}
function snapshot(s) {
  // Preserve the position held under this player's pointer while syncing.
  if (drag && game.pieces[drag.id]) s.pieces[drag.id] = game.pieces[drag.id];
  game.pieces = s.pieces; players = s.players; lockMap = new Map(s.locks);
  game.locked = s.locked; $('lockRoom').checked = s.locked;
  drawingState = readDrawing(s.drawing);
  pendingDrawing = pendingDrawing.filter(stroke => !stroke.accepted || stroke.accepted > s.revision);
  drawingDirty = true;
  renderPlayers(); updateProgress();
}
function receive(type, data) {
  if (type === 'drawing') {
    rasterStroke(drawingState, data);
    if (data.player === me.id) pendingDrawing = pendingDrawing.filter(s => s.id !== data.id);
    const last = data.points.at(-1); cursors.set(data.player, { x: last[0], y: last[1], time: Date.now() });
    drawingDirty = true;
  }
  if (type === 'piece' && !(data.player === me.id && drag?.id === data.id)) { game.pieces[data.id] = data; lockMap.delete(data.id); updateProgress(); }
  if (type === 'moved' && data.player !== me.id) game.pieces[data.id] = data;
  if (type === 'players') { players = data; renderPlayers(); }
  if (type === 'lock') lockMap.set(data.id, data.player);
  if (type === 'unlock') lockMap.delete(data.id);
  if (type === 'cursor') cursors.set(data.player, { ...data, time: Date.now() });
  if (type === 'privacy') { game.locked = data.locked; $('lockRoom').checked = data.locked; }
}
function stopRoom(text) {
  const old = room?.id; generation++; room = null; connectionReady = false;
  drag = null; pan = null; pendingGrab = false; pendingDrop = false;
  game = null; image = new Image(); players = []; cursors.clear(); lockMap.clear();
  resetDrawing();
  $('thumbnail').removeAttribute('src'); $('thumbnail').hidden = true; $('previewToggle').textContent = 'Show image';
  try { if (old) sessionStorage.removeItem(`piece-room-${old}`); } catch {}
  history.replaceState(null, '', location.pathname); $('joinForm').hidden = true;
  controls(); renderPlayers(); updateProgress(); status('Room closed'); message(text); draw();
}
async function syncOnce(current = generation) {
  if (!room) return;
  const id = room.id;
  try {
    const result = await api(`/api/rooms/${id}/sync?since=${revision}`);
    if (!room || room.id !== id || generation !== current) return;
    if (result.state) snapshot(result.state);
    else for (const event of result.events) receive(event.type, event.data);
    revision = result.revision; markConnected(); draw();
  } catch (error) {
    if (!room || generation !== current) return;
    if (error.status === 401 || error.status === 404) { stopRoom(error.message); return; }
    connectionReady = false; status('Disconnected — retrying'); controls(); syncError = error.message; message(error.message);
  }
}
async function connect() {
  const current = ++generation;
  // Creating/joining already confirmed access; a persistent stream is not required to play.
  connectionReady = true; status('Connected'); controls();
  while (room && current === generation) {
    await syncOnce(current);
    if (room && current === generation) await new Promise(resolve => setTimeout(resolve, connectionReady ? 250 : 1500));
  }
}
async function recoverState() {
  if (!room) return;
  try { const s = await api(`/api/rooms/${room.id}/state`); snapshot(s); revision = s.revision; draw(); }
  catch (error) { if (error.status === 401 || error.status === 404) stopRoom(error.message); else message(error.message); }
}
async function dropPiece(capture) {
  if (!game) return;
  const p = game.pieces[capture.id], b = game.board;
  if (room) {
    pendingDrop = true;
    try {
      if (moveRequest) await moveRequest;
      const result = await action({ type: 'drop', id: p.id, x: p.x, y: p.y });
      if (game) { game.pieces[p.id] = result.piece; lockMap.delete(p.id); updateProgress(); }
    } catch (error) {
      if (game) { p.x = capture.oldX; p.y = capture.oldY; } message(error.message); await recoverState();
    } finally { pendingDrop = false; }
  } else {
    const x = b.x + p.id % game.cols * b.w / game.cols, y = b.y + Math.floor(p.id / game.cols) * b.h / game.rows;
    if (Math.hypot(p.x - x, p.y - y) < Math.min(b.w / game.cols, b.h / game.rows) * .32) {
      p.x = x; p.y = y; p.placed = true;
    }
    updateProgress();
  }
  draw();
}
canvas.addEventListener('pointerdown', async e => {
  if (!game || pendingGrab || pendingDrop || drag || brush || pan || e.button > 0) return;
  // Do not block on sync status: the grab request itself confirms current access.
  canvas.setPointerCapture(e.pointerId);
  if (['pen', 'eraser'].includes($('tool').value)) {
    const size = Math.max(1, Math.min(64, Math.round(Number($('brushSize').value)) || 6));
    $('brushSize').value = String(size);
    brush = { pointer: e.pointerId, erase: $('tool').value === 'eraser', size, last: pixelPoint(e) };
    recordDrawing(brush.last, brush.last); return;
  }
  const pos = point(e), p = hitPiece(pos);
  if (!p) { pan = { x: e.clientX, y: e.clientY, ox, oy, pointer: e.pointerId }; return; }
  if (!room && lockMap.has(p.id)) return;
  const capture = { id: p.id, dx: pos.x - p.x, dy: pos.y - p.y, oldX: p.x, oldY: p.y, pointer: e.pointerId, released: false };
  drag = capture; drawOrder = drawOrder.filter(id => id !== p.id); drawOrder.push(p.id); draw();
  if (room) {
    pendingGrab = true;
    try {
      await action({ type: 'grab', id: p.id });
      if (capture.released || drag !== capture) await dropPiece(capture);
    } catch (error) {
      p.x = capture.oldX; p.y = capture.oldY; if (drag === capture) drag = null;
      message(error.message); await recoverState();
    } finally { pendingGrab = false; draw(); }
  }
});
canvas.addEventListener('pointermove', e => {
  if (!game) return;
  if (brush?.pointer === e.pointerId) {
    const to = pixelPoint(e);
    if (brush.last[0] !== to[0] || brush.last[1] !== to[1]) { recordDrawing(brush.last, to); brush.last = to; }
    return;
  }
  const pos = point(e);
  if (drag?.pointer === e.pointerId) {
    const p = game.pieces[drag.id];
    p.x = Math.max(0, Math.min(W - game.board.w / game.cols, pos.x - drag.dx));
    p.y = Math.max(0, Math.min(H - game.board.h / game.rows, pos.y - drag.dy)); draw();
  } else if (pan?.pointer === e.pointerId) { ox = pan.ox + e.clientX - pan.x; oy = pan.oy + e.clientY - pan.y; draw(); }
  if (room && Date.now() - lastCursor > 120) {
    lastCursor = Date.now();
    if (drag && !pendingGrab && !moveRequest) {
      const p = game.pieces[drag.id];
      moveRequest = action({ type: 'move', id: p.id, x: p.x, y: p.y }).catch(() => {}).finally(() => { moveRequest = null; });
    } else if (!drag) action({ type: 'cursor', x: pos.x, y: pos.y }).catch(() => {});
  }
});
async function releasePointer(e) {
  if (brush?.pointer === e.pointerId) {
    const to = pixelPoint(e);
    if (brush.last[0] !== to[0] || brush.last[1] !== to[1]) recordDrawing(brush.last, to);
    brush = null;
    if (pendingDrawing.length) pendingDrawing.at(-1).closed = true;
    await flushDrawing(); return;
  }
  if (pan?.pointer === e.pointerId) pan = null;
  if (drag?.pointer !== e.pointerId) return;
  const capture = drag; capture.released = true; drag = null;
  if (!pendingGrab) await dropPiece(capture);
  draw();
}
canvas.addEventListener('pointerup', releasePointer); canvas.addEventListener('pointercancel', releasePointer);
canvas.addEventListener('wheel', e => { e.preventDefault(); zoom(e.deltaY < 0 ? 1.12 : 1 / 1.12); }, { passive: false });
async function prepareUpload(file) {
  selectedImage = null;
  if (!file) return;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) throw new Error('Choose a JPG, PNG or WebP.');
  // No original-file byte limit. Resize locally before sending anything.
  const url = URL.createObjectURL(file);
  try {
    const source = await loadImage(url), c = document.createElement('canvas');
    const s = Math.min(1176 / source.width, 840 / source.height, 1);
    c.width = Math.max(1, Math.round(source.width * s));
    c.height = Math.max(1, Math.round(source.height * s));
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(source, 0, 0, c.width, c.height);
    selectedImage = c.toDataURL('image/jpeg', .85);
  } finally { URL.revokeObjectURL(url); }
}
$('imageFile').addEventListener('change', async e => {
  loadingImage = true; $('createBtn').disabled = true; $('solo').disabled = true; message('Reading image…');
  try { await prepareUpload(e.target.files[0]); message(); }
  catch (error) { message(error.message); }
  finally { loadingImage = false; $('createBtn').disabled = false; $('solo').disabled = false; }
});
function saveSession() { try { sessionStorage.setItem(`piece-room-${room.id}`, JSON.stringify(room)); } catch {} }
$('setupForm').onsubmit = async e => {
  e.preventDefault(); if (loadingImage || room) return;
  $('createBtn').disabled = true; message();
  try {
    const count = $('difficulty').value.split(',').map(Number).reduce((a, b) => a * b);
    const src = selectedImage || sampleImage(), source = await loadImage(src);
    const aspectRatio = source.width / source.height, { cols, rows } = imageGrid(count, aspectRatio);
    const result = await api('/api/rooms', { image: src, cols, rows, aspectRatio, name: $('playerName').value });
    room = { id: result.id, invite: result.invite, host: result.host, key: result.player.key }; me.id = result.player.id;
    saveSession(); history.replaceState(null, '', `#room=${room.id}&invite=${room.invite}`);
    await applyState(result.state); connect(); showInvite();
  } catch (error) { message(error.message); } finally { $('createBtn').disabled = false; }
};
$('solo').onclick = async () => {
  if (loadingImage || room) return;
  const [cols, rows] = $('difficulty').value.split(',').map(Number);
  try { await localGame(selectedImage || sampleImage(), cols, rows); message(); } catch (error) { message(error.message); }
};
function showInvite() {
  if (!room) return;
  $('inviteUrl').value = `${location.origin}${location.pathname}#room=${room.id}&invite=${room.invite}`;
  $('invitation').hidden = false;
}
$('invite').onclick = showInvite;
$('copyInvite').onclick = async () => {
  try { await navigator.clipboard.writeText($('inviteUrl').value); message('Link copied.'); }
  catch { $('inviteUrl').focus(); $('inviteUrl').select(); message('Copy the selected link.'); }
};
$('previewToggle').onclick = () => { $('thumbnail').hidden = !$('thumbnail').hidden; $('previewToggle').textContent = $('thumbnail').hidden ? 'Show image' : 'Hide image'; };
$('edges').onclick = () => { edges = !edges; $('edges').setAttribute('aria-pressed', edges); draw(); };
$('zoomIn').onclick = () => zoom(1.3); $('zoomOut').onclick = () => zoom(1 / 1.3); $('fit').onclick = () => { fit(); draw(); };
$('retry').onclick = () => { message(); connect(); };
$('lockRoom').onchange = async () => {
  try { await action({ type: 'privacy', host: room.host, locked: $('lockRoom').checked }); }
  catch (error) { $('lockRoom').checked = !$('lockRoom').checked; message(error.message); }
};
$('endRoom').onclick = async () => {
  if (!confirm('Delete this room for everyone?')) return;
  try { await action({ type: 'delete', host: room.host }); stopRoom('Room deleted.'); } catch (error) { message(error.message); }
};
$('leaveRoom').onclick = async () => {
  if (!room) return;
  try { await action({ type: 'leave' }); } catch {}
  stopRoom('Left room.');
};
async function join(invite, id, stored, name) {
  const result = await api(`/api/rooms/${id}/join`, { invite, key: stored?.key, name });
  room = { id, invite, key: result.player.key, ...(stored?.host ? { host: stored.host } : {}) };
  me.id = result.player.id; saveSession(); await applyState(result.state); $('joinForm').hidden = true; connect();
}
$('joinForm').onsubmit = async e => {
  e.preventDefault(); $('joinBtn').disabled = true; message();
  try {
    const params = new URLSearchParams(location.hash.slice(1)), id = params.get('room');
    let stored; try { stored = JSON.parse(sessionStorage.getItem(`piece-room-${id}`)); } catch {}
    await join(params.get('invite'), id, stored, $('joinName').value);
  } catch (error) { message(error.message); } finally { $('joinBtn').disabled = false; }
};
new ResizeObserver(resize).observe(canvas);
(async () => {
  await localGame(sampleImage()); resize();
  const params = new URLSearchParams(location.hash.slice(1));
  if (params.has('room') && params.has('invite')) {
    $('setupForm').hidden = true;
    let stored; try { stored = JSON.parse(sessionStorage.getItem(`piece-room-${params.get('room')}`)); } catch {}
    if (stored?.key) {
      try { await join(params.get('invite'), params.get('room'), stored, 'Guest'); return; }
      catch (error) { message(error.message); }
    }
    $('joinForm').hidden = false;
  }
})();
