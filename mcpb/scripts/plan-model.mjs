// A small stand-in model for the plan_symbols tests: definitions made of boxes and cylinders, in the two forms the bridge
// returns (plan_tree and plan_geometry).
export class FakeModel {
  constructor() { this.defs = []; this.geos = {}; this.roots = []; this.materials = []; this.tags = []; this.nextId = 100; this.fetched = []; }

  /** A definition from solids ([{box:[x,y,z,w,d,h]} | {cyl:[cx,cy,z,r,h,n]}]) and children ([kid]). */
  def(name, { group = true, solids = [], kids = [] } = {}) {
    const p = [], t = [], f = [], e = [];
    const index = new Map();
    const pt = (x, y, z) => {
      const k = `${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)}`;
      if (!index.has(k)) { index.set(k, p.length / 3); p.push(x, y, z); }
      return index.get(k);
    };
    const face = (ids) => { for (let i = 1; i + 1 < ids.length; i++) t.push(ids[0], ids[i], ids[i + 1]); f.push(ids.length - 2); return f.length - 1; };
    for (const s of solids) {
      if (s.box) {
        const [x, y, z, w, d, h] = s.box;
        const c = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => pt(x + (i & 1 ? w : 0), y + (i & 2 ? d : 0), z + (i & 4 ? h : 0)));
        const F = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]].map((q) => face(q.map((i) => c[i])));
        // bottom 0, top 1, front 2 (y min), back 3, left 4, right 5
        const E = [[0, 1, 0, 2], [2, 3, 0, 3], [0, 2, 0, 4], [1, 3, 0, 5], [4, 5, 1, 2], [6, 7, 1, 3], [4, 6, 1, 4], [5, 7, 1, 5], [0, 4, 2, 4], [1, 5, 2, 5], [2, 6, 3, 4], [3, 7, 3, 5]];
        for (const [a, b, fa, fb] of E) e.push(c[a], c[b], s.soft ? 3 : 0, F[fa], F[fb]);
      } else if (s.cyl) {
        const [cx, cy, z, r, h, n = 24] = s.cyl;
        const lo = [], hi = [];
        for (let i = 0; i < n; i++) { const a = (2 * Math.PI * i) / n; lo.push(pt(cx + r * Math.cos(a), cy + r * Math.sin(a), z)); hi.push(pt(cx + r * Math.cos(a), cy + r * Math.sin(a), z + h)); }
        const fb = face([...lo].reverse()), ft = face(hi);
        const side = [];
        for (let i = 0; i < n; i++) side.push(face([lo[i], lo[(i + 1) % n], hi[(i + 1) % n], hi[i]]));
        for (let i = 0; i < n; i++) {
          e.push(lo[i], lo[(i + 1) % n], 0, fb, side[i]);
          e.push(hi[i], hi[(i + 1) % n], 0, ft, side[i]);
          e.push(lo[i], hi[i], 3, side[i], side[(i + n - 1) % n]);
        }
      }
    }
    const i = this.defs.length;
    const own = bounds(p);
    const m = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let q = 0; q < e.length; q += 5) for (const v of [e[q], e[q + 1]]) {
      const x = p[v * 3], y = p[v * 3 + 1], z = p[v * 3 + 2];
      m[0]++; m[1] += x; m[2] += y; m[3] += z; m[4] += x * x; m[5] += x * y; m[6] += x * z; m[7] += y * y; m[8] += y * z; m[9] += z * z;
    }
    let b = own;
    for (const k of kids) {
      const kb = this.defs[k.def].b;
      if (!kb) continue;
      for (let c = 0; c < 8; c++) {
        const q = apply(k.t, kb[c & 1 ? 3 : 0], kb[c & 2 ? 4 : 1], kb[c & 4 ? 5 : 2]);
        b = b ? [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.min(b[2], q[2]), Math.max(b[3], q[0]), Math.max(b[4], q[1]), Math.max(b[5], q[2])] : [...q, ...q];
      }
    }
    this.defs.push({ name, group, nf: f.length, ne: e.length / 5, b, ob: own, m, kids });
    this.geos[i] = { p, t, f, e };
    return i;
  }

  /** An instance: at [x,y,z], turned by rot degrees about Z, mirrored (y -> -y before turning), scaled. */
  kid(def, { at = [0, 0, 0], rot = 0, mirror = false, scale = 1, name = '', tag = 'Untagged', mat = null, hid = false, t = null } = {}) {
    const c = Math.cos((rot * Math.PI) / 180), s = Math.sin((rot * Math.PI) / 180), m = mirror ? -1 : 1;
    const sc = Array.isArray(scale) ? scale : [scale, scale, scale];
    return { id: this.nextId++, def, name, tag, mat, hid, t: t ?? [c * sc[0], s * sc[0], 0, -s * m * sc[1], c * m * sc[1], 0, 0, 0, sc[2], ...at] };
  }

  tree(roots = this.roots) { return { unit: 'mm', defs: this.defs, roots, materials: this.materials, tags: this.tags }; }

  fetch = async (ids) => { this.fetched.push(...ids); return Object.fromEntries(ids.map((i) => [i, this.geos[i]])); };
}

function bounds(p) {
  if (!p.length) return null;
  const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) { b[k] = Math.min(b[k], p[i + k]); b[k + 3] = Math.max(b[k + 3], p[i + k]); }
  return b;
}
const apply = (t, x, y, z) => [t[0] * x + t[3] * y + t[6] * z + t[9], t[1] * x + t[4] * y + t[7] * z + t[10], t[2] * x + t[5] * y + t[8] * z + t[11]];

/** A chair as libraries deliver it: a group of groups named after materials (the logo sits off centre: the chair has a left and a right). */
export function chair(M, names = ['预设图层', '黑金属', '黑塑料', 'LOGO']) {
  const seat = M.def('', { solids: [{ box: [-240, -240, 420, 480, 480, 60] }] });
  const back = M.def('', { solids: [{ box: [-240, 200, 480, 480, 40, 420] }] });
  const base = M.def('', { solids: [{ cyl: [0, 0, 0, 300, 30, 24] }, { cyl: [0, 0, 30, 30, 390, 12] }] });
  const logo = M.def('', { solids: [{ box: [-200, 236, 700, 80, 6, 30] }] });
  return M.def('', { kids: [M.kid(seat, { name: names[0] }), M.kid(base, { name: names[1] }), M.kid(back, { name: names[2] }), M.kid(logo, { name: names[3] })] });
}
