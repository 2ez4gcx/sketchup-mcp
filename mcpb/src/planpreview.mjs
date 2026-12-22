// A picture (PNG) of what plan_symbols and elevation_symbols found: the inserts as they will stand in the CAD drawing,
// each with the number of its symbol. Pure: takes the result, returns a Buffer.
import zlib from 'node:zlib';

const DIGITS = { // 5 x 7, one number per row
  0: [14, 17, 19, 21, 25, 17, 14], 1: [4, 12, 4, 4, 4, 4, 14], 2: [14, 17, 1, 2, 4, 8, 31], 3: [31, 2, 4, 2, 1, 17, 14], 4: [2, 6, 10, 18, 31, 2, 2],
  5: [31, 16, 30, 1, 1, 17, 14], 6: [6, 8, 16, 30, 17, 17, 14], 7: [31, 1, 2, 4, 8, 8, 8], 8: [14, 17, 17, 14, 17, 17, 14], 9: [14, 17, 17, 15, 1, 2, 12],
};
const INK = [25, 25, 25], DETAIL = [120, 125, 190], CUT = [205, 40, 40], TAG = [0, 95, 150];
const BUILDING = { wall: [150, 150, 150], column: [150, 150, 150], door: [170, 105, 45], glass: [60, 150, 190], stair: [165, 165, 165], ceiling: [140, 140, 150] };

const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
function chunk(type, data) {
  const b = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  let c = -1;
  for (const v of b) c = CRC[(c ^ v) & 255] ^ (c >>> 8);
  const l = Buffer.alloc(4), e = Buffer.alloc(4);
  l.writeUInt32BE(data.length);
  e.writeUInt32BE((c ^ -1) >>> 0);
  return Buffer.concat([l, b, e]);
}
export function encodePng(rgb, W, H) {
  const raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y++) rgb.copy(raw, y * (W * 3 + 1) + 1, y * W * 3, (y + 1) * W * 3);
  const head = Buffer.alloc(13);
  head.writeUInt32BE(W, 0); head.writeUInt32BE(H, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** The points of an entity of a symbol at one insert: block point -> scale -> rotation -> insert point. */
export function placed(points, inst) {
  const a = (inst.rotation * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), sx = inst.scale[0], sy = inst.scale[1];
  return points.map(([x, y]) => [inst.at[0] + c * x * sx - s * y * sy, inst.at[1] + s * x * sx + c * y * sy]);
}

/**
 * result: { symbols, instances, building? } of planSymbols, or { boxes: [[x0, y0, x1, y1], ...] } for a list of pieces.
 * options: max_size (px of the long side), labels, fill (a piece in front hides what lies behind it: elevations), ground (line at y = 0).
 */
export function drawPreview(result, { max_size: maxSize = 1400, labels = true, fill = false, ground = false } = {}) {
  // fill: a number belongs to its piece, so a piece in front covers it as well
  const shapes = [], tags = [];
  for (const e of [...(result.building?.entities ?? []), ...(result.ceiling?.entities ?? [])]) shapes.push({ pts: e.closed ? [...e.points, e.points[0]] : e.points, ink: BUILDING[e.kind] ?? BUILDING.wall });
  (result.boxes ?? []).forEach((b, i) => {
    shapes.push({ pts: [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]], [b[0], b[1]]], ink: INK });
    tags.push([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2, i + 1]);
  });
  const symbols = new Map((result.symbols ?? []).map((s, i) => [s.name, { s, no: s.no ?? i + 1 }]));
  for (const inst of result.instances ?? []) {
    const { s, no } = symbols.get(inst.symbol) ?? {};
    if (!s) continue;
    s.entities.forEach((e, k) => {
      const pts = placed(e.points, inst);
      if (e.closed) pts.push(pts[0]);
      const outline = k < s.outlines;
      shapes.push({ pts, ink: outline ? INK : k < s.outlines + s.lines ? DETAIL : CUT, fill: fill && outline && e.closed });
    });
    const mid = inst.mid ?? inst.at;
    if (fill) shapes.push({ pts: [mid], tag: no }); else tags.push([mid[0], mid[1], no]);
  }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of shapes) for (const [x, y] of p.pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (!(x1 >= x0)) return null;
  if (ground) { y0 = Math.min(y0, 0); shapes.unshift({ pts: [[x0 - 200, 0], [x1 + 200, 0]], ink: [150, 150, 150] }); x0 -= 200; x1 += 200; }
  // drawn at twice the size, then averaged: lines without steps
  const SS = 2, pad = 14;
  const sc = Math.min((maxSize - 2 * pad) / Math.max(x1 - x0, 1), (maxSize - 2 * pad) / Math.max(y1 - y0, 1));
  const W = Math.max(64, Math.ceil((x1 - x0) * sc) + 2 * pad), H = Math.max(48, Math.ceil((y1 - y0) * sc) + 2 * pad);
  const w = W * SS, h = H * SS;
  const big = Buffer.alloc(w * h * 3, 255);
  const px = (x, y, c) => { if (x >= 0 && y >= 0 && x < w && y < h) { const k = (y * w + x) * 3; big[k] = c[0]; big[k + 1] = c[1]; big[k + 2] = c[2]; } };
  const X = (x) => (pad + (x - x0) * sc) * SS, Y = (y) => (H - pad - (y - y0) * sc) * SS;
  const line = (ax, ay, bx, by, c) => {
    const n = Math.max(1, Math.ceil(Math.max(Math.abs(bx - ax), Math.abs(by - ay))));
    const flat = Math.abs(bx - ax) >= Math.abs(by - ay);
    for (let i = 0; i <= n; i++) { const x = Math.round(ax + ((bx - ax) * i) / n), y = Math.round(ay + ((by - ay) * i) / n); px(x, y, c); if (flat) px(x, y + 1, c); else px(x + 1, y, c); }
  };
  const flood = (pts) => {
    const q = pts.map(([x, y]) => [X(x), Y(y)]);
    let lo = Infinity, hi = -Infinity;
    for (const p of q) { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); }
    for (let y = Math.max(0, Math.ceil(lo)); y <= Math.min(h - 1, Math.floor(hi)); y++) {
      const xs = [];
      for (let i = 0; i + 1 < q.length; i++) { const [a, b] = [q[i], q[i + 1]]; if ((a[1] <= y) !== (b[1] <= y)) xs.push(a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0])); }
      xs.sort((a, b) => a - b);
      for (let i = 0; i + 1 < xs.length; i += 2) for (let x = Math.max(0, Math.ceil(xs[i])); x <= Math.min(w - 1, xs[i + 1]); x++) px(x, y, [255, 255, 255]);
    }
  };
  const u = SS; // one dot of a digit
  const number = (tx, ty, no, used) => {
    const text = String(no), tw = (text.length * 6 - 1) * u, th = 7 * u;
    const ox = Math.round(X(tx) - tw / 2), oy = Math.round(Y(ty) - th / 2);
    // numbers that would lie on each other are left out (the same symbol stands there many times)
    if (used?.some((r) => ox < r[2] && ox + tw > r[0] && oy < r[3] && oy + th > r[1])) return;
    used?.push([ox - 2 * u, oy - 2 * u, ox + tw + 2 * u, oy + th + 2 * u]);
    for (let y = oy - u; y < oy + th + u; y++) for (let x = ox - u; x < ox + tw + u; x++) px(x, y, [255, 255, 255]);
    [...text].forEach((ch, i) => DIGITS[ch]?.forEach((row, r) => {
      for (let c = 0; c < 5; c++) if (row & (16 >> c)) for (let a = 0; a < u; a++) for (let b = 0; b < u; b++) px(ox + (i * 6 + c) * u + a, oy + r * u + b, TAG);
    }));
  };
  for (const s of shapes) {
    if (s.tag) { if (labels) number(s.pts[0][0], s.pts[0][1], s.tag); continue; }
    if (s.fill) flood(s.pts);
    for (let i = 1; i < s.pts.length; i++) line(X(s.pts[i - 1][0]), Y(s.pts[i - 1][1]), X(s.pts[i][0]), Y(s.pts[i][1]), s.ink);
  }
  if (labels) {
    const used = [];
    for (const [x, y, no] of tags) number(x, y, no, used);
  }
  const out = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) {
    let sum = 0;
    for (let b = 0; b < SS; b++) for (let a = 0; a < SS; a++) sum += big[((y * SS + b) * w + x * SS + a) * 3 + c];
    out[(y * W + x) * 3 + c] = Math.round(sum / (SS * SS));
  }
  return { png: encodePng(out, W, H), width: W, height: H };
}
