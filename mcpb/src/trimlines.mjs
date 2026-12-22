// Cutting parts out of polylines: the lines a piece in front hides (elevation_symbols), the seams between ceiling boards
// at one height (plan_symbols ceiling=true). Pure functions.

/**
 * The parts of a polyline where test(x, y, ux, uy) is false (ux, uy: the direction of the line there).
 * step: distance between the points tested; snap(a, b, u, near): an exact place for a change found at u (0-1 on the
 * segment a-b), or null; least: shorter pieces are left out.
 * Returns null when nothing is cut away, else [{ points, closed }].
 */
export function cutLine(points, closed, test, { step = 5, snap = null, least = 3 } = {}) {
  const n = points.length, last = closed ? n : n - 1;
  const out = [];
  let run = null, any = false;
  const end = () => { if (run && run.length > 1) out.push({ points: run, closed: false }); run = null; };
  for (let i = 0; i < last; i++) {
    const a = points[i], b = points[(i + 1) % n];
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const ux = dx / len, uy = dy / len;
    const at = (u) => [a[0] + u * dx, a[1] + u * dy];
    const hid = (u) => { const p = at(u); return test(p[0], p[1], ux, uy); };
    const m = Math.min(4000, Math.max(1, Math.ceil(len / step)));
    let state = hid(0.5 / m), from = 0;
    const put = (u0, u1) => {
      if (!run) run = [at(u0)];
      run.push(at(u1));
    };
    for (let q = 1; q <= m; q++) {
      const next = q < m ? hid((q + 0.5) / m) : null;
      if (next === state) continue;
      let u = 1;
      if (next !== null) {
        let lo = (q - 0.5) / m, hi = (q + 0.5) / m;
        for (let k = 0; k < 12 && (hi - lo) * len > 0.05; k++) { const mid = (lo + hi) / 2; if (hid(mid) === state) lo = mid; else hi = mid; }
        u = (lo + hi) / 2;
        const exact = snap && snap(a, b, u, (1.5 * step) / len);
        if (exact !== null && exact !== undefined && exact > from && exact < 1) u = exact;
      }
      if (state) { any = true; end(); } else put(from, u);
      if (next !== null && !state) end();
      from = u;
      state = next;
    }
  }
  if (!any) { end(); return null; }
  end();
  // a closed line that starts and ends in sight goes on through its first point
  if (closed && out.length > 1) {
    const f = out[0].points, l = out[out.length - 1].points;
    const p = f[0], q = l[l.length - 1];
    if (Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-6) { out[0] = { points: [...l, ...f.slice(1)], closed: false }; out.pop(); }
  }
  const length = (p) => { let s = 0; for (let i = 1; i < p.length; i++) s += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]); return s; };
  return out.filter((l) => length(l.points) >= least);
}

/** The lowest height of a mesh over a point of the plan (Infinity where there is nothing). */
export function lowestOver(mesh, size = 250) {
  const cells = new Map();
  const key = (i, j) => i * 67108864 + j;
  const { pts, tris } = mesh;
  for (let q = 0; q < tris.length; q += 3) {
    const [a, b, c] = [tris[q] * 3, tris[q + 1] * 3, tris[q + 2] * 3];
    const den = (pts[b + 1] - pts[c + 1]) * (pts[a] - pts[c]) + (pts[c] - pts[b]) * (pts[a + 1] - pts[c + 1]);
    if (Math.abs(den) < 1e-6) continue; // upright
    for (let i = Math.floor(Math.min(pts[a], pts[b], pts[c]) / size); i <= Math.floor(Math.max(pts[a], pts[b], pts[c]) / size); i++) {
      for (let j = Math.floor(Math.min(pts[a + 1], pts[b + 1], pts[c + 1]) / size); j <= Math.floor(Math.max(pts[a + 1], pts[b + 1], pts[c + 1]) / size); j++) {
        const k = key(i, j), l = cells.get(k);
        if (l) l.push(q); else cells.set(k, [q]);
      }
    }
  }
  return (x, y) => {
    let z = Infinity;
    for (const q of cells.get(key(Math.floor(x / size), Math.floor(y / size))) ?? []) {
      const [a, b, c] = [tris[q] * 3, tris[q + 1] * 3, tris[q + 2] * 3];
      const den = (pts[b + 1] - pts[c + 1]) * (pts[a] - pts[c]) + (pts[c] - pts[b]) * (pts[a + 1] - pts[c + 1]);
      const l1 = ((pts[b + 1] - pts[c + 1]) * (x - pts[c]) + (pts[c] - pts[b]) * (y - pts[c + 1])) / den;
      const l2 = ((pts[c + 1] - pts[a + 1]) * (x - pts[c]) + (pts[a] - pts[c]) * (y - pts[c + 1])) / den;
      if (l1 < -1e-9 || l2 < -1e-9 || l1 + l2 > 1 + 1e-9) continue;
      z = Math.min(z, l1 * pts[a + 2] + l2 * pts[b + 2] + (1 - l1 - l2) * pts[c + 2]);
    }
    return z;
  };
}
