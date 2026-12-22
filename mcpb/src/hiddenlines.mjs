// Elevations without the lines that a piece in front hides (elevation_symbols, trim_hidden). A block that is hidden in part
// gets a copy with only the lines in sight (NAME_T1); the insert stays where it was. Pure functions.
import { cutLine } from './trimlines.mjs';

/** The depth map of a symbol kept small: how far (mm) behind the near side of the piece each cell lies. */
export function keepDepth(map, zmax) {
  const D = new Uint16Array(map.H.length).fill(65535);
  for (let k = 0; k < D.length; k++) if (map.H[k] > -1e29) D[k] = Math.max(0, Math.min(65534, Math.round(zmax - map.H[k])));
  return { W: map.W, Hh: map.Hh, ox: map.ox, oy: map.oy, cell: map.cell, D };
}
const length = (q) => q.reduce((t, a, i) => (i ? t + Math.hypot(a[0] - q[i - 1][0], a[1] - q[i - 1][1]) : 0), 0);
const depthAt = (m, x, y) => {
  if (!m) return 0;
  const i = Math.floor((x - m.ox) / m.cell), j = Math.floor((y - m.oy) / m.cell);
  let best = 65535;
  for (let r = 0; r <= 2 && best === 65535; r++) {
    for (let b = j - r; b <= j + r; b++) for (let a = i - r; a <= i + r; a++) if (a >= 0 && b >= 0 && a < m.W && b < m.Hh && m.D[b * m.W + a] < best) best = m.D[b * m.W + a];
  }
  return best === 65535 ? 0 : best;
};

/**
 * symbols, instances: as made by planSymbols for an elevation (inserts from the back to the front).
 * shapes: Map symbol name -> { map (keepDepth, in the frame of the symbol) | null, thick (mm, near side to far side), clear (glass: hides nothing) }.
 * Returns { symbols, instances, hidden: [{ id, symbol }], trimmed }.
 */
export function trimHidden(symbols, instances, shapes, { tolerance = 6, step = 5 } = {}) {
  const byName = new Map(symbols.map((s) => [s.name, s]));
  const box = (pts) => pts.reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);
  const placed = instances.map((inst) => {
    const s = byName.get(inst.symbol), shape = shapes.get(inst.symbol);
    const a = (inst.rotation * Math.PI) / 180, c = Math.cos(a), si = Math.sin(a), [sx, sy] = inst.scale;
    const to = ([x, y]) => [inst.at[0] + c * x * sx - si * y * sy, inst.at[1] + si * x * sx + c * y * sy];
    const back = (x, y) => { const u = x - inst.at[0], v = y - inst.at[1]; return [(c * u + si * v) / sx, (-si * u + c * v) / sy]; };
    const lines = s.entities.map((e) => e.points.map(to));
    const loops = lines.filter((_, k) => k < s.outlines && s.entities[k].closed);
    const all = box(lines.flat());
    return { inst, s, shape, to, back, lines, loops, box: all, near: inst.depth, far: inst.depth + (shape?.thick ?? 0) };
  });
  // inside the outline of a piece, or on it (1 mm): a line behind that runs along the outline is not drawn twice
  const inside = (p, x, y) => {
    let odd = false;
    for (const l of p.loops) for (let i = 0, j = l.length - 1; i < l.length; j = i++) {
      const [ax, ay] = l[j], [bx, by] = l[i];
      if ((ay > y) !== (by > y) && x < ax + ((y - ay) / (by - ay)) * (bx - ax)) odd = !odd;
      if (Math.min(ax, bx) - 1 > x || Math.max(ax, bx) + 1 < x || Math.min(ay, by) - 1 > y || Math.max(ay, by) + 1 < y) continue;
      const dx = bx - ax, dy = by - ay, u = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1e-9)));
      if (Math.hypot(x - ax - u * dx, y - ay - u * dy) <= 1) return true;
    }
    return odd;
  };
  const depth = (p, x, y) => { const [u, v] = p.back(x, y); return p.near + depthAt(p.shape?.map, u, v); };

  const outSymbols = new Map(), variants = new Map(), numbers = new Map();
  const outInstances = [], hidden = [];
  // (31 characters: the longest name of a block in the DXF)
  const taken = new Set(symbols.map((s) => s.name));
  const copyName = (base) => { for (;;) { const no = (numbers.get(base) ?? 0) + 1, end = `_T${no}`, n = base.slice(0, 31 - end.length) + end; numbers.set(base, no); if (!taken.has(n)) { taken.add(n); return n; } } };
  let trimmed = 0;
  for (const p of placed) {
    const fronts = placed.filter((q) => q !== p && q.loops.length && !q.shape?.clear && q.near < p.far - tolerance
      && q.box[0] < p.box[2] + 1 && q.box[2] > p.box[0] - 1 && q.box[1] < p.box[3] + 1 && q.box[3] > p.box[1] - 1);
    let cut = false;
    const kept = p.s.entities.map((e, k) => {
      const pts = p.lines[k];
      const b = box(pts);
      const over = fronts.filter((q) => q.box[0] < b[2] + 1 && q.box[2] > b[0] - 1 && q.box[1] < b[3] + 1 && q.box[3] > b[1] - 1);
      if (!over.length) return [e];
      let by = null;
      const test = (x, y) => {
        let own = null;
        for (const q of over) {
          if (x < q.box[0] - 1 || x > q.box[2] + 1 || y < q.box[1] - 1 || y > q.box[3] + 1 || !inside(q, x, y)) continue;
          own ??= depth(p, x, y);
          if (depth(q, x, y) < own - tolerance) { by = q; return true; }
        }
        return false;
      };
      // the line ends on a line of the piece in front
      const snap = (a, c, u, near) => {
        if (!by) return null;
        const dx = c[0] - a[0], dy = c[1] - a[1];
        const w = near + (2 * (by.shape?.map?.cell ?? 2)) / Math.hypot(dx, dy);
        let best = null;
        for (let i = 0; i < by.lines.length; i++) {
          const l = by.lines[i], n = l.length;
          for (let j = 0; j < (by.s.entities[i].closed ? n : n - 1); j++) {
            const [px, py] = l[j], [qx, qy] = l[(j + 1) % n];
            const ex = qx - px, ey = qy - py, den = dx * ey - dy * ex;
            if (Math.abs(den) < 1e-9) continue;
            const t = ((px - a[0]) * ey - (py - a[1]) * ex) / den, v = ((px - a[0]) * dy - (py - a[1]) * dx) / den;
            if (v < -1e-6 || v > 1 + 1e-6 || Math.abs(t - u) > w) continue;
            if (best === null || Math.abs(t - u) < Math.abs(best - u)) best = t;
          }
        }
        return best;
      };
      const parts = cutLine(pts, !!e.closed, test, { step, snap });
      if (!parts) return [e];
      cut = true;
      const r1 = (v) => Math.round(v * 10) / 10;
      return parts.map((l) => ({ ...e, closed: false, points: l.points.map(([x, y]) => p.back(x, y).map(r1)) }));
    });
    // (scraps of a few mm along the edge of a front are nothing to draw)
    if (cut && kept.flat().reduce((t, e) => t + length(e.points), 0) < 25) { hidden.push({ id: p.inst.id, symbol: p.s.name }); continue; }
    if (!cut) {
      if (!outSymbols.has(p.s.name)) outSymbols.set(p.s.name, { ...p.s, count: 0 });
      outSymbols.get(p.s.name).count++;
      outInstances.push(p.inst);
      continue;
    }
    trimmed++;
    const entities = kept.flat();
    const key = `${p.s.name}|${JSON.stringify(entities.map((e) => e.points))}`;
    let v = variants.get(key);
    if (!v) {
      const [o, l] = [p.s.outlines, p.s.lines];
      const count = (a, b) => kept.slice(a, b).reduce((t, x) => t + x.length, 0);
      v = {
        ...p.s, name: copyName(p.s.name), of: p.s.name, trimmed: true, similar: undefined, count: 0, entities,
        outlines: count(0, o), lines: count(o, o + l), cuts: count(o + l), points: entities.reduce((t, e) => t + e.points.length, 0),
      };
      variants.set(key, v);
      outSymbols.set(v.name, v);
    }
    v.count++;
    // a point in sight, for the number in the picture
    const long = entities.reduce((a, e) => (length(e.points) > length(a.points) ? e : a));
    outInstances.push({ ...p.inst, symbol: v.name, mid: p.to(long.points[Math.floor(long.points.length / 2)]).map(Math.round) });
  }
  // the order of the symbols: as before, each followed by its trimmed copies
  const list = symbols.flatMap((s) => [...outSymbols.values()].filter((x) => x.name === s.name || x.of === s.name));
  return { symbols: list, instances: outInstances, hidden, trimmed };
}
