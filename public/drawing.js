// Shared integer-pixel rasterizer for server state and the background canvas.
export const DRAW_WIDTH = 1440, DRAW_HEIGHT = 1050;
export const DRAW_BYTES = Math.ceil(DRAW_WIDTH * DRAW_HEIGHT / 8);
export function makeDrawing() { return new Uint8Array(DRAW_BYTES); }

export function normalizeStroke(stroke) {
  if (!stroke || typeof stroke.id !== 'string' || !/^[\w:-]{1,96}$/.test(stroke.id) ||
      typeof stroke.erase !== 'boolean' || !Number.isInteger(stroke.size) || stroke.size < 1 || stroke.size > 64 ||
      !Array.isArray(stroke.points) || !stroke.points.length || stroke.points.length > 64) {
    throw new Error('Invalid drawing stroke.');
  }
  const points = stroke.points.map(p => {
    if (!Array.isArray(p) || p.length !== 2 || !Number.isInteger(p[0]) || !Number.isInteger(p[1]) ||
        p[0] < 0 || p[0] >= DRAW_WIDTH || p[1] < 0 || p[1] >= DRAW_HEIGHT) throw new Error('Invalid drawing coordinates.');
    return [p[0], p[1]];
  });
  return { id: stroke.id, erase: stroke.erase, size: stroke.size, points };
}

export function rasterStroke(bitmap, stroke, paint) {
  const half = Math.floor(stroke.size / 2);
  function stamp(x, y) {
    const left = Math.max(0, x - half), top = Math.max(0, y - half);
    const right = Math.min(DRAW_WIDTH, x - half + stroke.size), bottom = Math.min(DRAW_HEIGHT, y - half + stroke.size);
    for (let row = top; row < bottom; row++) {
      let bit = row * DRAW_WIDTH + left, end = row * DRAW_WIDTH + right;
      while (bit < end) {
        const n = Math.min(end - bit, 8 - (bit & 7)), mask = ((1 << n) - 1) << (bit & 7), byte = bit >> 3;
        if (stroke.erase) bitmap[byte] &= ~mask;
        else bitmap[byte] |= mask;
        bit += n;
      }
    }
    paint?.(left, top, right - left, bottom - top, stroke.erase);
  }
  let [x, y] = stroke.points[0]; stamp(x, y);
  for (let i = 1; i < stroke.points.length; i++) {
    const [tx, ty] = stroke.points[i], dx = Math.abs(tx - x), dy = -Math.abs(ty - y);
    const sx = x < tx ? 1 : -1, sy = y < ty ? 1 : -1;
    let error = dx + dy;
    while (x !== tx || y !== ty) {
      const twice = 2 * error;
      if (twice >= dy) { error += dy; x += sx; }
      if (twice <= dx) { error += dx; y += sy; }
      stamp(x, y);
    }
  }
}
