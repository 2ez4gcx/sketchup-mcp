// plan_symbols: the furniture of a 3D model as 2D plan symbols, one symbol per kind of piece and one insert per piece.
// Pure functions (no SketchUp, no files): the bridge only reads the instance tree and the meshes; everything else is here.
//
// Data read from the bridge
//   tree = { defs: [{ name, group, nf, ne, b:[minx,miny,minz,maxx,maxy,maxz]|null, ob:[...]|null (own faces and edges only),
//                     m:[n, sx,sy,sz, sxx,sxy,sxz,syy,syz,szz] (moments of the own edge ends), kids:[kid] }],
//            roots:[kid], materials:[names], tags:[names] }
//   kid  = { id, def, name, tag, mat, hid, t:[xx,xy,xz, yx,yy,yz, zx,zy,zz, ox,oy,oz] }   (axes with scale, origin in mm)
//   geo  = { p:[x,y,z,...], t:[a,b,c,...], f:[triangles of face 0, of face 1, ...], e:[a,b,flags,fa,fb,...] }
//          flags: 1 soft, 2 smooth, 4 hidden; fa/fb: faces at the edge or -1
// All lengths in mm.

const ID = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
const DEG = 180 / Math.PI;

// ---------------------------------------------------------------- affine maps (12 numbers, columns then origin)
export function mul(a, b) {
  const o = new Array(12);
  for (let c = 0; c < 4; c++) {
    const x = b[c * 3], y = b[c * 3 + 1], z = b[c * 3 + 2];
    o[c * 3] = a[0] * x + a[3] * y + a[6] * z + (c === 3 ? a[9] : 0);
    o[c * 3 + 1] = a[1] * x + a[4] * y + a[7] * z + (c === 3 ? a[10] : 0);
    o[c * 3 + 2] = a[2] * x + a[5] * y + a[8] * z + (c === 3 ? a[11] : 0);
  }
  return o;
}
const ap = (t, x, y, z) => [t[0] * x + t[3] * y + t[6] * z + t[9], t[1] * x + t[4] * y + t[7] * z + t[10], t[2] * x + t[5] * y + t[8] * z + t[11]];

function boxOf(b, t) {
  const o = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i < 8; i++) {
    const p = ap(t, b[i & 1 ? 3 : 0], b[i & 2 ? 4 : 1], b[i & 4 ? 5 : 2]);
    for (let k = 0; k < 3; k++) { if (p[k] < o[k]) o[k] = p[k]; if (p[k] > o[k + 3]) o[k + 3] = p[k]; }
  }
  return o;
}
const boxJoin = (a, b) => (a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2]), Math.max(a[3], b[3]), Math.max(a[4], b[4]), Math.max(a[5], b[5])] : b.slice());
const near = (a, b, g) => a[0] - g <= b[3] && b[0] - g <= a[3] && a[1] - g <= b[4] && b[1] - g <= a[4] && a[2] - g <= b[5] && b[2] - g <= a[5];

// ---------------------------------------------------------------- names and tags
// "FN-01 Sofa" -> FN; "Walls" -> null (the rule of the bridge)
export function tagCode(name) {
  const m = String(name ?? '').trim().match(/^([A-Za-z]{2,3})(?:[-_ ]?(\d{1,3}))?(?=[\s\-_.:]|$)/);
  return m ? m[1].toUpperCase() : null;
}
export const ITEM_CODES = ['FN', 'JN', 'SN', 'EQ', 'DE'];
// tags of the building itself (LT is neither: a floor lamp is a piece, a ceiling light lies above z_top)
const ARCH_CODES = ['FL', 'SK', 'WL', 'PA', 'CL', 'CO', 'DR', 'WN', 'GL', 'CU', 'EX', 'RF'];
const SHAPE_WORDS = /^(mesh|object|obj|line|rectangle|circle|box|cylinder|shape|plane|sphere|polygon|arc|curve|solid|extrusion|loft|group|component|nhom|cum|khoi|layer|untitled|new|copy|instance|part|body|element)$/;
const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase().trim();

/** A name that says nothing about the piece: empty, "Component#25", "Circle030", a material or tag name, a random string. */
export function junkName(name, lists) {
  const raw = String(name ?? '').trim();
  if (!raw) return true;
  const s = fold(raw);
  if (lists && (lists.materials.has(s) || lists.tags.has(s))) return true;
  const core = s.replace(/[\s_#\-.()]*\d*$/g, '').replace(/[\s_#\-.]+/g, '');
  if (!core) return true; // digits and signs only
  if (SHAPE_WORDS.test(core)) return true;
  if (/^[0-9a-f]{6,}$/.test(s.replace(/[\s_\-#{}]/g, ''))) return true; // a hash or a GUID
  if (!/\s/.test(raw) && raw.length >= 8 && /\d/.test(raw) && /[a-z]/i.test(raw) && !/[aeiouy]{1}[a-z]*[aeiouy]/i.test(raw)) return true;
  return false;
}

// ---------------------------------------------------------------- finding the pieces
const DEFAULTS = {
  min_size: 150, max_size: 3200, z_from: 0, z_top: 2200, cut_height: 1200, gap: 60,
  codes: ITEM_CODES,
};

// Names of the building. They are whole words, and they only count on something shaped like that part of a building:
// a "Floor lamp", a "Wall cabinet" and a "Window seat" are furniture.
const BUILDING = {
  upright: ['wall', 'walls', 'tuong', 'vach', 'partition', 'door', 'doors', 'cua', 'window', 'windows', 'column', 'columns', 'cot', 'curtain wall'],
  flat: ['floor', 'floors', 'san', 'slab', 'ceiling', 'ceilings', 'tran', 'beam', 'beams', 'dam', 'roof', 'mai'],
  stair: ['stair', 'stairs', 'staircase', 'cau thang'],
};
const words = (text) => ` ${fold(text).replace(/[^a-z0-9]+/g, ' ').trim()} `;
const hasWord = (text, list) => { const t = words(text); return list.some((w) => t.includes(` ${w} `)); };
function buildingName(name, sx, sy, sz) {
  if (!name) return false;
  if (hasWord(name, BUILDING.upright) && sz >= 1800 && (Math.min(sx, sy) <= 400 || Math.max(sx, sy) >= 2500)) return true;
  if (hasWord(name, BUILDING.flat) && sz <= 600 && Math.max(sx, sy) >= 1500) return true;
  return hasWord(name, BUILDING.stair) && sz >= 1500 && Math.max(sx, sy) >= 1500;
}

function matcher(list) {
  const pats = (list ?? []).map((s) => fold(s)).filter(Boolean);
  return (text) => { const t = fold(text) + ' '; return pats.some((p) => t.includes(p)); };
}

/** d.b: the box of a definition with its visible children (the bridge sends the box of the own geometry only). */
export function fillBounds(tree, hidden) {
  const mark = new Uint8Array(tree.defs.length); // 1 on the way down, 2 done
  (function open(list) {
    for (const k of list) {
      const d = tree.defs[k.def];
      if (!d || mark[k.def] === 2) continue;
      mark[k.def] = 1;
      d.kids = d.kids.filter((c) => tree.defs[c.def] && mark[c.def] !== 1);
      open(d.kids);
      mark[k.def] = 2;
    }
  })(tree.roots ?? []);
  const state = new Uint8Array(tree.defs.length);
  const of = (i) => {
    const d = tree.defs[i];
    if (state[i] || d.b !== undefined) return d.b;
    state[i] = 1; // also stops a definition that would hold itself
    let b = d.ob ? d.ob.slice() : null;
    for (const k of d.kids) {
      if (k.hid && !hidden) continue;
      const kb = of(k.def);
      if (kb) b = boxJoin(b, boxOf(kb, k.t));
    }
    d.b = b;
    return b;
  };
  tree.defs.forEach((_, i) => of(i));
}

/** Signature of a definition for "the same piece again" among the children of one group. */
function defSig(tree, i, memo) {
  if (memo[i] !== undefined) return memo[i];
  const d = tree.defs[i];
  memo[i] = d.group ? `g:${d.nf}:${d.ne}:${(d.m || []).slice(4).map((v) => Math.round(v / 1000)).join(',')}:${d.kids.map((k) => defSig(tree, k.def, memo)).sort().join('|')}` : `c:${i}`;
  return memo[i];
}

/**
 * The pieces of furniture of the tree: [{ id, def, t (world), path, name, named, tag, code, box, size, kind }].
 * A piece is the first instance, going down, that carries an item tag code, that the caller named, or that the
 * heuristics take for one piece: of the size of furniture, and not a holder of several pieces.
 */
export function findItems(tree, options = {}) {
  const o = { ...DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined && v !== null)) };
  o.codes = o.codes.map((c) => String(c).toUpperCase());
  const codes = new Set(o.codes);
  // names the caller wants passed over: whole words
  const userWords = (o.exclude_names ?? []).map((w) => words(w).trim()).filter(Boolean);
  const excluded = (name) => !!name && hasWord(name, userWords);
  const wantName = o.names?.length ? matcher(o.names) : null;
  const wantTag = o.tags?.length ? matcher(o.tags) : null;
  const explicit = !!(wantName || wantTag);
  const zTop = o.z_from + o.z_top;
  fillBounds(tree, !!o.include_hidden);
  const sigs = [];
  const items = [];
  const skipped = { hidden: 0, architecture: 0, excluded_name: 0, excluded: [], above: 0, below: 0, small: 0, large: [], loose_faces: 0, empty: 0 };
  const holders = [];

  const visible = (def) => def.kids.filter((k) => !k.hid || o.include_hidden);
  // big enough to be a piece of furniture on its own
  const piece = (b) => Math.max(b[3] - b[0], b[4] - b[1]) >= 350 && Math.min(b[3] - b[0], b[4] - b[1]) >= 120 && b[5] - b[2] >= 350;

  function holder(def, t, box) {
    const kids = visible(def).map((k) => ({ k, d: tree.defs[k.def] })).filter((x) => x.d.b);
    if (!kids.length) return false;
    const sx = box[3] - box[0], sy = box[4] - box[1], sz = box[5] - box[2];
    if (sz >= 2000 && Math.min(sx, sy) >= 1000) return 'room';
    const boxes = kids.map((x) => boxOf(x.d.b, mul(t, x.k.t)));
    const own = def.ob ? boxOf(def.ob, t) : null;
    // the same piece several times, and nothing else lying over them
    const by = new Map();
    kids.forEach((x, i) => { const s = defSig(tree, x.k.def, sigs); if (!by.has(s)) by.set(s, []); by.get(s).push(i); });
    const rep = new Set();
    for (const idx of by.values()) {
      if (idx.length < 2 || !idx.every((i) => piece(boxes[i]))) continue;
      // modules standing against each other are one piece (a sofa of three seats); chairs in a row leave a gap
      if (idx.every((i) => idx.some((j) => j !== i && near(boxes[i], boxes[j], 5)))) continue;
      idx.forEach((i) => rep.add(i));
    }
    if (rep.size) {
      // ... unless something else of the group lies over them (a desk top on two pedestals)
      const rest = boxes.filter((_, i) => !rep.has(i));
      if (own) rest.push(own);
      let area = 0, covered = 0;
      for (const i of rep) {
        const b = boxes[i];
        area += (b[3] - b[0]) * (b[4] - b[1]);
        let best = 0;
        for (const r of rest) {
          if (r[2] < b[5] - 50) continue;
          best = Math.max(best, Math.max(0, Math.min(b[3], r[3]) - Math.max(b[0], r[0])) * Math.max(0, Math.min(b[4], r[4]) - Math.max(b[1], r[1])));
        }
        covered += best;
      }
      if (!(area > 0 && covered / area >= 0.5)) return 'repeats';
    }
    // several pieces standing apart
    const all = own ? [...boxes, own] : boxes;
    const root = all.map((_, i) => i);
    const find = (i) => { while (root[i] !== i) i = root[i] = root[root[i]]; return i; };
    for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) if (near(all[i], all[j], o.gap)) root[find(i)] = find(j);
    const groups = new Map();
    all.forEach((b, i) => groups.set(find(i), boxJoin(groups.get(find(i)), b)));
    if ([...groups.values()].filter(piece).length >= 2) return 'apart';
    return false;
  }

  function visit(k, pt, path, depth, upName, upTag) {
    if (k.hid && !o.include_hidden) { skipped.hidden++; return; }
    const def = tree.defs[k.def];
    if (!def || !def.b) { skipped.empty++; return; }
    const t = mul(pt, k.t);
    const box = boxOf(def.b, t);
    const own = [k.name, def.group ? '' : def.name].find((n) => !junkName(n));
    const tag = k.tag && k.tag !== 'Untagged' && k.tag !== 'Layer0' ? k.tag : upTag;
    const code = tagCode(k.tag) || null;
    const here = [...path, k.name || (def.group ? '' : def.name) || ''];
    const node = () => {
      const size = [box[3] - box[0], box[4] - box[1], box[5] - box[2]].map((v) => Math.round(v));
      return { id: k.id, def: k.def, t, path: here, name: own || upName || '', named: !!own, source_name: k.name || (def.group ? '' : def.name) || '', tag: tag || null, code: code || tagCode(tag), box, size };
    };
    const down = (why) => {
      const kids = visible(def);
      let loose;
      if (def.nf > 0 && def.ob && !explicit) {
        // faces drawn straight into this group, next to its children: a piece when they have the size of one
        const lb = boxOf(def.ob, t);
        const lx = lb[3] - lb[0], ly = lb[4] - lb[1], lz = lb[5] - lb[2];
        if (Math.max(lx, ly) <= o.max_size && Math.max(lx, ly) >= o.min_size && lz >= 100 && lb[2] < zTop && lb[5] > o.z_from - 50) {
          items.push({ ...node(), box: lb, size: [lx, ly, lz].map(Math.round), own_only: true, kind: 'loose' });
          loose = 'piece';
        } else { skipped.loose_faces += def.nf; loose = def.nf; }
      }
      if (why) holders.push({ id: k.id, name: own || '', why, pieces: kids.length, loose_faces: loose });
      skipped.hidden += def.kids.length - kids.length;
      for (const c of kids) visit(c, t, here, depth + 1, own || upName, tag);
    };
    if (explicit) {
      const hit = (wantName && (wantName(k.name) || (!def.group && wantName(def.name)))) || (wantTag && wantTag(k.tag));
      if (hit) items.push({ ...node(), kind: 'named' }); else down();
      return;
    }
    if (o.items === 'as_given' && depth === 0) { items.push({ ...node(), kind: 'given' }); return; }
    if (code && codes.has(code)) { items.push({ ...node(), kind: 'tag' }); return; }
    if (code && ARCH_CODES.includes(code) && !codes.has(code)) { skipped.architecture++; return; }
    const sx = box[3] - box[0], sy = box[4] - box[1], sz = box[5] - box[2];
    const shown = k.name || (def.group ? '' : def.name);
    if (excluded(shown) || (!code && buildingName(shown, sx, sy, sz))) {
      skipped.excluded_name++;
      if (skipped.excluded.length < 30) skipped.excluded.push({ id: k.id, name: shown, size: [sx, sy, sz].map(Math.round) });
      return;
    }
    if (box[2] >= zTop) { skipped.above++; return; }
    if (box[5] <= o.z_from - 50) { skipped.below++; return; }
    const kids = visible(def);
    if (Number.isInteger(o.depth)) {
      if (depth < o.depth && kids.length) { down(); return; }
      if (Math.max(sx, sy, sz) < o.min_size) { skipped.small++; return; }
      items.push({ ...node(), kind: 'depth' });
      return;
    }
    // on a plan the footprint counts: an upright strip of glass or a trim 15 mm wide is not a piece
    if (Math.max(sx, sy) < o.min_size) { skipped.small++; return; }
    if (Math.max(sx, sy) > o.max_size) {
      if (kids.length) {
        // many small parts in a row (the slats of a screen, the uprights of a shelf): one long piece
        const parts = kids.map((c) => tree.defs[c.def]?.b && boxOf(tree.defs[c.def].b, mul(t, c.t))).filter(Boolean);
        if (!parts.some(piece) && sz >= 300 && sz <= 3000 && Math.min(sx, sy) <= 1500) { items.push({ ...node(), kind: 'long' }); return; }
        down('large');
        return;
      }
      // a long counter, a bench, a screen: still one piece; floors, ceilings and walls are not
      if (sz >= 300 && sz <= 2400 && Math.min(sx, sy) <= 1500) { items.push({ ...node(), kind: 'long' }); return; }
      skipped.large.push({ id: k.id, name: k.name || def.name || '', size: [sx, sy, sz].map(Math.round) });
      return;
    }
    if (!kids.length) {
      if (def.nf + def.ne === 0) { skipped.empty++; return; }
      items.push({ ...node(), kind: 'leaf' });
      return;
    }
    const why = holder(def, t, box);
    if (why) down(why); else items.push({ ...node(), kind: 'assembly' });
  }

  for (const r of tree.roots ?? []) visit(r, ID, [], 0, '', null);
  if (skipped.large.length > 30) skipped.large = [...skipped.large.slice(0, 30), { more: skipped.large.length - 30 }];
  return { items, skipped, holders: holders.slice(0, 60), options: o };
}

/**
 * The tree again with the given entities as its roots, each at its place in the model (an entity inside a group has
 * the transformations of its parents). An entity that occurs several times, in copies of its parent, is there each time.
 */
export function scopeTree(tree, ids) {
  const want = new Set(ids.map(Number));
  const roots = [], seen = new Set();
  (function walk(list, pt, depth) {
    if (depth > 60) return;
    for (const k of list) {
      const t = mul(pt, k.t);
      if (want.has(k.id)) { roots.push({ ...k, t }); seen.add(k.id); continue; }
      const d = tree.defs[k.def];
      if (d) walk(d.kids, t, depth + 1);
    }
  })(tree.roots ?? [], ID, 0);
  const missing = [...want].filter((i) => !seen.has(i));
  return { tree: { ...tree, roots }, missing };
}

// ---------------------------------------------------------------- pose of a piece on the plan
/** world = at + Rot(rotation) * diag(1, mirror) * (R * local): R keeps the scale (and the tilt, if the piece is tilted). */
export function pose(t) {
  const lx = Math.hypot(t[0], t[1], t[2]) || 1, ly = Math.hypot(t[3], t[4], t[5]) || 1, lz = Math.hypot(t[6], t[7], t[8]) || 1;
  const flat = Math.abs(t[2]) < 5e-4 * lx && Math.abs(t[5]) < 5e-4 * ly && Math.hypot(t[6], t[7]) < 5e-4 * lz && t[8] > 0;
  if (!flat) return { o: [t[9], t[10], t[11]], rot: 0, mirror: 1, R: t.slice(0, 9), tilted: true };
  const rot = Math.atan2(t[1], t[0]);
  const mirror = t[0] * t[4] - t[1] * t[3] < 0 ? -1 : 1;
  const c = Math.cos(rot), s = Math.sin(rot);
  const R = [];
  for (let k = 0; k < 3; k++) {
    const x = t[k * 3], y = t[k * 3 + 1];
    R.push(c * x + s * y, mirror * (-s * x + c * y), t[k * 3 + 2]);
  }
  return { o: [t[9], t[10], t[11]], rot, mirror, R, tilted: false };
}
const keyR = (R) => R.map((v) => (Math.abs(v) < 5e-4 ? 0 : Math.round(v * 1000) / 1000)).join(',');

// ---------------------------------------------------------------- moments (for "the same shape" before any mesh is read)
function momMove(m, t) {
  // p' = A p + b
  const [n, sx, sy, sz, xx, xy, xz, yy, yz, zz] = m;
  const A = [[t[0], t[3], t[6]], [t[1], t[4], t[7]], [t[2], t[5], t[8]]];
  const b = [t[9], t[10], t[11]];
  const S = [[xx, xy, xz], [xy, yy, yz], [xz, yz, zz]];
  const s1 = [sx, sy, sz];
  const As = A.map((r) => r[0] * s1[0] + r[1] * s1[1] + r[2] * s1[2]);
  const AS = A.map((r) => [0, 1, 2].map((j) => r[0] * S[0][j] + r[1] * S[1][j] + r[2] * S[2][j]));
  const out = [n, As[0] + n * b[0], As[1] + n * b[1], As[2] + n * b[2]];
  for (let i = 0; i < 3; i++) for (let j = i; j < 3; j++) {
    const asat = AS[i][0] * A[j][0] + AS[i][1] * A[j][1] + AS[i][2] * A[j][2];
    out.push(asat + As[i] * b[j] + b[i] * As[j] + n * b[i] * b[j]);
  }
  return out;
}
function subtreeStats(tree, i, memo, hidden) {
  if (memo[i]) return memo[i];
  const d = tree.defs[i];
  const m = (d.m && d.m.length === 10 ? d.m : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]).slice();
  let nf = d.nf, ne = d.ne;
  for (const k of d.kids) {
    if (k.hid && !hidden) continue;
    const s = subtreeStats(tree, k.def, memo, hidden);
    const mm = momMove(s.m, k.t);
    for (let j = 0; j < 10; j++) m[j] += mm[j];
    nf += s.nf; ne += s.ne;
  }
  return (memo[i] = { m, nf, ne });
}
/** Numbers that stay the same when the shape is turned about Z, mirrored or moved. */
function invariants(st, R) {
  const m = momMove(st.m, [...R, 0, 0, 0]);
  const n = m[0];
  if (!n) return null;
  const mu = [m[1] / n, m[2] / n, m[3] / n];
  const cxx = m[4] / n - mu[0] * mu[0], cxy = m[5] / n - mu[0] * mu[1], cxz = m[6] / n - mu[0] * mu[2];
  const cyy = m[7] / n - mu[1] * mu[1], cyz = m[8] / n - mu[1] * mu[2], czz = m[9] / n - mu[2] * mu[2];
  const tr = cxx + cyy, det = cxx * cyy - cxy * cxy;
  const dd = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
  return { n, nf: st.nf, ne: st.ne, v: [Math.sqrt(Math.abs(tr / 2 + dd)), Math.sqrt(Math.abs(tr / 2 - dd)), Math.sqrt(Math.abs(czz)), Math.sqrt(Math.sqrt(cxz * cxz + cyz * cyz))], mu, axis: 0.5 * Math.atan2(2 * cxy, cxx - cyy), round: dd < 0.02 * (tr / 2 + 1e-9) };
}
const sameInv = (a, b) => a && b && a.n === b.n && a.nf === b.nf && a.ne === b.ne && a.v.every((x, i) => Math.abs(x - b.v[i]) <= 0.5 + 2e-3 * Math.max(x, b.v[i]));

// ---------------------------------------------------------------- the mesh of one piece in its symbol frame
function collectDefs(tree, i, hidden, out) {
  if (out.has(i)) return;
  out.add(i);
  for (const k of tree.defs[i].kids) if (!k.hid || hidden) collectDefs(tree, k.def, hidden, out);
}

/** All points, triangles and edges of a definition and its children, moved by `t`. */
export function gather(tree, geos, defIndex, t, hidden, ownOnly = false) {
  const pts = [], tris = [], triFace = [], edges = [];
  let faces = 0;
  (function walk(i, m) {
    const g = geos[i] ?? geos[String(i)];
    if (g && g.p.length) {
      const base = pts.length / 3;
      for (let q = 0; q < g.p.length; q += 3) { const p = ap(m, g.p[q], g.p[q + 1], g.p[q + 2]); pts.push(p[0], p[1], p[2]); }
      let ti = 0;
      for (let f = 0; f < g.f.length; f++) for (let c = 0; c < g.f[f]; c++, ti += 3) { tris.push(base + g.t[ti], base + g.t[ti + 1], base + g.t[ti + 2]); triFace.push(faces + f); }
      for (let q = 0; q + 4 < g.e.length; q += 5) edges.push(base + g.e[q], base + g.e[q + 1], g.e[q + 2], g.e[q + 3] < 0 ? -1 : faces + g.e[q + 3], g.e[q + 4] < 0 ? -1 : faces + g.e[q + 4]);
      faces += g.f.length;
    }
    if (!ownOnly) for (const k of tree.defs[i].kids) if (!k.hid || hidden) walk(k.def, mul(m, k.t));
  })(defIndex, t);
  return { pts: Float64Array.from(pts), tris: Int32Array.from(tris), triFace: Int32Array.from(triFace), edges, faces };
}

// ---------------------------------------------------------------- 2D helpers
function simplifyOpen(p, tol) {
  if (p.length <= 2) return p;
  const keep = new Uint8Array(p.length);
  keep[0] = keep[p.length - 1] = 1;
  const stack = [[0, p.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = p[a][0], ay = p[a][1], dx = p[b][0] - ax, dy = p[b][1] - ay, l = Math.hypot(dx, dy) || 1e-9;
    let worst = -1, wd = tol;
    for (let i = a + 1; i < b; i++) {
      const d = dx || dy ? Math.abs((p[i][0] - ax) * dy - (p[i][1] - ay) * dx) / l : Math.hypot(p[i][0] - ax, p[i][1] - ay);
      if (d > wd) { wd = d; worst = i; }
    }
    if (worst > 0) { keep[worst] = 1; stack.push([a, worst], [worst, b]); }
  }
  return p.filter((_, i) => keep[i]);
}
function simplifyLoop(p, tol) {
  if (p.length <= 3) return p;
  let a = 0, b = 0, far = -1;
  for (let i = 0; i < p.length; i++) { const d = (p[i][0] - p[0][0]) ** 2 + (p[i][1] - p[0][1]) ** 2; if (d > far) { far = d; b = i; } }
  far = -1;
  for (let i = 0; i < p.length; i++) { const d = (p[i][0] - p[b][0]) ** 2 + (p[i][1] - p[b][1]) ** 2; if (d > far) { far = d; a = i; } }
  if (a > b) [a, b] = [b, a];
  const one = simplifyOpen(p.slice(a, b + 1), tol), two = simplifyOpen([...p.slice(b), ...p.slice(0, a + 1)], tol);
  return [...one.slice(0, -1), ...two.slice(0, -1)];
}
// Points that repeat or lie on the line through their neighbours go. The distance is measured from the line through the
// points kept (not from one neighbour to the next: a circle of 200 sides would lose every point).
function dropCollinear(p, closed, eps) {
  const out = p.filter((q, i) => i === 0 || Math.hypot(q[0] - p[i - 1][0], q[1] - p[i - 1][1]) > 1e-6);
  if (closed && out.length > 1 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) < 1e-6) out.pop();
  const tol = Math.max(eps, 1e-6);
  return closed ? simplifyLoop(out, tol) : simplifyOpen(out, tol);
}
const loopArea = (p) => { let a = 0; for (let i = 0; i < p.length; i++) { const q = p[(i + 1) % p.length]; a += p[i][0] * q[1] - q[0] * p[i][1]; } return a / 2; };
const lineLen = (p, closed) => { let l = 0; for (let i = 1; i < p.length; i++) l += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]); if (closed && p.length > 1) l += Math.hypot(p[0][0] - p[p.length - 1][0], p[0][1] - p[p.length - 1][1]); return l; };

/** Collinear overlapping segments become one; segments are then joined into polylines. */
export function joinSegments(segs, snap = 0.5) {
  // 1. merge on the same line
  const lines = new Map();
  for (const s of segs) {
    let dx = s[2] - s[0], dy = s[3] - s[1];
    const l = Math.hypot(dx, dy);
    if (l < snap) continue;
    if (dx < -1e-9 || (Math.abs(dx) <= 1e-9 && dy < 0)) { dx = -dx; dy = -dy; }
    const ang = Math.round((Math.atan2(dy, dx) * DEG) / 0.25);
    const ux = dx / l, uy = dy / l;
    const off = Math.round((s[0] * -uy + s[1] * ux) / snap);
    const key = `${ang}:${off}`;
    const a = s[0] * ux + s[1] * uy, b = s[2] * ux + s[3] * uy;
    if (!lines.has(key)) lines.set(key, { ux, uy, d: s[0] * -uy + s[1] * ux, iv: [] });
    lines.get(key).iv.push(a < b ? [a, b] : [b, a]);
  }
  const merged = [];
  for (const ln of lines.values()) {
    ln.iv.sort((p, q) => p[0] - q[0]);
    let cur = ln.iv[0].slice();
    const put = () => merged.push([cur[0] * ln.ux - ln.d * ln.uy, cur[0] * ln.uy + ln.d * ln.ux, cur[1] * ln.ux - ln.d * ln.uy, cur[1] * ln.uy + ln.d * ln.ux]);
    for (let i = 1; i < ln.iv.length; i++) {
      if (ln.iv[i][0] <= cur[1] + snap) cur[1] = Math.max(cur[1], ln.iv[i][1]); else { put(); cur = ln.iv[i].slice(); }
    }
    put();
  }
  // 2. chain through the points where exactly two segments meet
  const id = (x, y) => `${Math.round(x / snap)},${Math.round(y / snap)}`;
  const at = new Map();
  merged.forEach((s, i) => { for (const k of [id(s[0], s[1]), id(s[2], s[3])]) { if (!at.has(k)) at.set(k, []); at.get(k).push(i); } });
  const used = new Uint8Array(merged.length);
  const out = [];
  const grow = (pts, from) => {
    let k = from;
    for (;;) {
      const here = at.get(k);
      if (!here || here.length !== 2) return false;
      const nx = here.find((i) => !used[i]);
      if (nx === undefined) return here.every((i) => used[i]) && k === id(pts[0][0], pts[0][1]);
      used[nx] = 1;
      const s = merged[nx];
      const fwd = id(s[0], s[1]) === k;
      const p = fwd ? [s[2], s[3]] : [s[0], s[1]];
      pts.push(p);
      k = id(p[0], p[1]);
      if (k === id(pts[0][0], pts[0][1])) return true;
    }
  };
  for (let i = 0; i < merged.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const s = merged[i];
    const pts = [[s[0], s[1]], [s[2], s[3]]];
    let closed = grow(pts, id(s[2], s[3]));
    if (!closed) { pts.reverse(); closed = grow(pts, id(pts[pts.length - 1][0], pts[pts.length - 1][1])); }
    if (closed && pts.length > 3) pts.pop(); else closed = false;
    out.push({ points: pts, closed });
  }
  return out;
}

// ---------------------------------------------------------------- the symbol of one mesh
const DETAIL = { outline: { lines: 0, res: 384, seams: false }, normal: { lines: 120, res: 512, seams: false }, fine: { lines: 600, res: 768, seams: true } };

/**
 * Top view of a mesh: closed outlines (the real footprint, with its holes), the edges seen from above, and the cut
 * lines when the piece is higher than `cutZ`.  Returns { outlines, lines, cuts, box:[minx,miny,maxx,maxy], z:[min,max], notes }.
 */
export function buildSymbol(mesh, options = {}) {
  const d = DETAIL[options.detail] ?? DETAIL.normal;
  const maxLines = options.max_lines ?? d.lines;
  const { pts, tris, triFace, edges } = mesh;
  const np = pts.length / 3;
  const notes = [];
  let zmin = Infinity, zmax = -Infinity;
  for (let i = 2; i < pts.length; i += 3) { if (pts[i] < zmin) zmin = pts[i]; if (pts[i] > zmax) zmax = pts[i]; }
  if (!np) return { outlines: [], lines: [], cuts: [], box: [0, 0, 0, 0], z: [0, 0], notes: ['no geometry'] };
  const cutZ = Number.isFinite(options.cutZ) && zmax > options.cutZ + 1 && zmin < options.cutZ - 1 ? options.cutZ : null;
  if (Number.isFinite(options.cutZ) && zmin >= options.cutZ - 1) notes.push('above the cut plane: drawn whole');

  // triangles below the cut plane (9 numbers each) and the section segments
  const T = [];
  const cutSegs = [];
  const P = (i) => [pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]];
  for (let q = 0; q < tris.length; q += 3) {
    const v = [P(tris[q]), P(tris[q + 1]), P(tris[q + 2])];
    if (cutZ === null || (v[0][2] <= cutZ && v[1][2] <= cutZ && v[2][2] <= cutZ)) { T.push(...v[0], ...v[1], ...v[2]); continue; }
    if (v[0][2] >= cutZ && v[1][2] >= cutZ && v[2][2] >= cutZ) continue;
    const poly = [], hit = [];
    for (let i = 0; i < 3; i++) {
      const a = v[i], b = v[(i + 1) % 3];
      if (a[2] <= cutZ) poly.push(a);
      if ((a[2] - cutZ) * (b[2] - cutZ) < 0) {
        const u = (cutZ - a[2]) / (b[2] - a[2]);
        const x = [a[0] + u * (b[0] - a[0]), a[1] + u * (b[1] - a[1]), cutZ];
        poly.push(x); hit.push(x);
      }
    }
    for (let i = 1; i + 1 < poly.length; i++) T.push(...poly[0], ...poly[i], ...poly[i + 1]);
    if (hit.length === 2) cutSegs.push([hit[0][0], hit[0][1], hit[1][0], hit[1][1]]);
  }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const grow = (x, y) => { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; };
  for (let q = 0; q < T.length; q += 3) grow(T[q], T[q + 1]);
  // a loose edge far from the faces (left behind by an import) is not part of the piece
  const reach = T.length ? Math.max(x1 - x0, y1 - y0, 100) : Infinity;
  const fx0 = x0 - reach, fy0 = y0 - reach, fx1 = x1 + reach, fy1 = y1 + reach;
  const farOff = (a) => a[0] < fx0 || a[0] > fx1 || a[1] < fy0 || a[1] > fy1;
  let strays = 0;
  const top = cutZ ?? Infinity;
  const E = []; // edges below the cut: [ax,ay,az,bx,by,bz, original index]
  for (let q = 0; q < edges.length; q += 5) {
    let a = P(edges[q]), b = P(edges[q + 1]);
    if (a[2] > top && b[2] > top) continue;
    if (a[2] > top || b[2] > top) {
      if (a[2] > top) [a, b] = [b, a];
      const u = (top - a[2]) / (b[2] - a[2]);
      b = [a[0] + u * (b[0] - a[0]), a[1] + u * (b[1] - a[1]), top];
    }
    if (farOff(a) || farOff(b)) { strays++; continue; }
    grow(a[0], a[1]); grow(b[0], b[1]);
    E.push(a[0], a[1], a[2], b[0], b[1], b[2], q);
  }
  if (!Number.isFinite(x0)) return { outlines: [], lines: [], cuts: [], box: [0, 0, 0, 0], z: [zmin, zmax], notes: ['nothing below the cut plane'] };
  if (strays) notes.push(`${strays} loose edges far from the piece left out`);

  // height map
  const ext = Math.max(x1 - x0, y1 - y0, 1);
  // (a stray edge far away must not ask for a grid of billions of cells)
  const cell = Math.max(Math.min(25, Math.max(1.5, ext / (options.res ?? d.res))), Math.sqrt(((x1 - x0 + 1) * (y1 - y0 + 1)) / 4e6));
  const pad = 2;
  const W = Math.ceil((x1 - x0) / cell) + 2 * pad + 1, Hh = Math.ceil((y1 - y0) / cell) + 2 * pad + 1;
  const ox = x0 - pad * cell, oy = y0 - pad * cell;
  const H = new Float32Array(W * Hh).fill(-1e30);
  const put = (i, j, z) => { if (i >= 0 && j >= 0 && i < W && j < Hh) { const k = j * W + i; if (z > H[k]) H[k] = z; } };
  const drawLine = (ax, ay, az, bx, by, bz) => {
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / (cell * 0.5)));
    for (let s = 0; s <= n; s++) { const u = s / n; put(Math.floor((ax + u * (bx - ax) - ox) / cell), Math.floor((ay + u * (by - ay) - oy) / cell), az + u * (bz - az)); }
  };
  for (let q = 0; q < T.length; q += 9) {
    const ax = T[q], ay = T[q + 1], az = T[q + 2], bx = T[q + 3], by = T[q + 4], bz = T[q + 5], cx = T[q + 6], cy = T[q + 7], cz = T[q + 8];
    const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(den) > 1e-9) {
      const i0 = Math.max(0, Math.floor((Math.min(ax, bx, cx) - ox) / cell)), i1 = Math.min(W - 1, Math.floor((Math.max(ax, bx, cx) - ox) / cell));
      const j0 = Math.max(0, Math.floor((Math.min(ay, by, cy) - oy) / cell)), j1 = Math.min(Hh - 1, Math.floor((Math.max(ay, by, cy) - oy) / cell));
      for (let j = j0; j <= j1; j++) {
        const y = oy + (j + 0.5) * cell;
        for (let i = i0; i <= i1; i++) {
          const x = ox + (i + 0.5) * cell;
          const l1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / den, l2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / den, l3 = 1 - l1 - l2;
          if (l1 < -1e-9 || l2 < -1e-9 || l3 < -1e-9) continue;
          const z = l1 * az + l2 * bz + l3 * cz, k = j * W + i;
          if (z > H[k]) H[k] = z;
        }
      }
    }
    drawLine(ax, ay, az, bx, by, bz); drawLine(bx, by, bz, cx, cy, cz); drawLine(cx, cy, cz, ax, ay, az);
  }
  for (let q = 0; q < E.length; q += 7) drawLine(E[q], E[q + 1], E[q + 2], E[q + 3], E[q + 4], E[q + 5]);

  // ---- outlines: the boundary of the covered cells
  const trace = (mask) => {
    const C = W + 1;
    const next = new Map();
    const add = (a, b) => { const l = next.get(a); if (l) l.push(b); else next.set(a, [b]); };
    for (let j = 0; j < Hh; j++) for (let i = 0; i < W; i++) {
      if (!mask[j * W + i]) continue;
      if (j === 0 || !mask[(j - 1) * W + i]) add(j * C + i, j * C + i + 1);
      if (i === W - 1 || !mask[j * W + i + 1]) add(j * C + i + 1, (j + 1) * C + i + 1);
      if (j === Hh - 1 || !mask[(j + 1) * W + i]) add((j + 1) * C + i + 1, (j + 1) * C + i);
      if (i === 0 || !mask[j * W + i - 1]) add((j + 1) * C + i, j * C + i);
    }
    const loops = [];
    for (const [start, list] of next) {
      while (list.length) {
        const loop = [start];
        let prev = start, cur = list.pop();
        while (cur !== start) {
          loop.push(cur);
          const outs = next.get(cur);
          if (!outs || !outs.length) break;
          let pick = outs.length - 1;
          if (outs.length > 1) {
            const dx = (cur % C) - (prev % C), dy = Math.floor(cur / C) - Math.floor(prev / C);
            pick = outs.findIndex((n) => dx * (Math.floor(n / C) - Math.floor(cur / C)) - dy * ((n % C) - (cur % C)) > 0);
            if (pick < 0) pick = outs.length - 1;
          }
          prev = cur;
          cur = outs.splice(pick, 1)[0];
        }
        loops.push(loop.map((c) => [ox + (c % C) * cell, oy + Math.floor(c / C) * cell]));
      }
    }
    return loops;
  };
  const close = (mask, r) => {
    const pass = (src, grow) => {
      const tmp = new Uint8Array(W * Hh), dst = new Uint8Array(W * Hh);
      const want = grow ? 1 : 0;
      for (let j = 0; j < Hh; j++) for (let i = 0; i < W; i++) {
        let v = src[j * W + i];
        if (!grow && (i - r < 0 || i + r > W - 1)) v = 0; // outside the map is empty
        if (v !== want) for (let k = Math.max(0, i - r); k <= Math.min(W - 1, i + r); k++) if (src[j * W + k] === want) { v = want; break; }
        tmp[j * W + i] = v;
      }
      for (let j = 0; j < Hh; j++) for (let i = 0; i < W; i++) {
        let v = tmp[j * W + i];
        if (!grow && (j - r < 0 || j + r > Hh - 1)) v = 0;
        if (v !== want) for (let k = Math.max(0, j - r); k <= Math.min(Hh - 1, j + r); k++) if (tmp[k * W + i] === want) { v = want; break; }
        dst[j * W + i] = v;
      }
      return dst;
    };
    return pass(pass(mask, true), false);
  };
  let mask = new Uint8Array(W * Hh);
  for (let k = 0; k < H.length; k++) mask[k] = H[k] > -1e29 ? 1 : 0;
  const minArea = Math.max(9 * cell * cell, (options.min_line ?? 0) ** 2);
  let loops = trace(mask).filter((l) => Math.abs(loopArea(l)) >= minArea);
  let merged = 0;
  const maxLoops = options.max_outlines ?? 24;
  const gaps = options.merge_gap > 0 ? [options.merge_gap] : loops.length > maxLoops ? [60, 150, 300] : [];
  for (const g of gaps) {
    const r = Math.max(1, Math.ceil(g / 2 / cell));
    const m2 = close(mask, Math.min(r, 60));
    const l2 = trace(m2).filter((l) => Math.abs(loopArea(l)) >= minArea);
    if (l2.length < loops.length) { loops = l2; mask = m2; merged = g; }
    if (loops.length <= maxLoops) break;
  }
  if (merged) notes.push(`parts closer than ${merged} mm are drawn as one outline`);
  // real corners to snap to
  const bucket = new Map();
  const bk = (x, y) => Math.floor((x - ox) / (2 * cell)) * 100003 + Math.floor((y - oy) / (2 * cell));
  const seen = (x, y) => { const k = bk(x, y); const l = bucket.get(k); if (l) l.push(x, y); else bucket.set(k, [x, y]); };
  for (let q = 0; q < T.length; q += 3) seen(T[q], T[q + 1]);
  for (let q = 0; q < E.length; q += 7) { seen(E[q], E[q + 1]); seen(E[q + 3], E[q + 4]); }
  const snapTo = (p) => {
    let best = null, bd = (1.5 * cell) ** 2;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const l = bucket.get(bk(p[0] + dx * 2 * cell, p[1] + dy * 2 * cell));
      if (!l) continue;
      for (let i = 0; i < l.length; i += 2) { const dd = (l[i] - p[0]) ** 2 + (l[i + 1] - p[1]) ** 2; if (dd < bd) { bd = dd; best = [l[i], l[i + 1], dd]; } }
    }
    return best;
  };
  // The stepped boundary of the grid becomes the real corners it passes: between two corners a straight line when the
  // steps follow it, else the steps themselves, thinned.
  const fit = (loop) => {
    const n = loop.length;
    const anchors = []; // [index in loop, x, y]
    for (let i = 0; i < n; i++) {
      const v = snapTo(loop[i]);
      if (!v) continue;
      const last = anchors[anchors.length - 1];
      if (last && last[1] === v[0] && last[2] === v[1]) { if (v[2] < last[3]) { last[0] = i; last[3] = v[2]; } } else anchors.push([i, v[0], v[1], v[2]]);
    }
    if (anchors.length > 1 && anchors[0][1] === anchors[anchors.length - 1][1] && anchors[0][2] === anchors[anchors.length - 1][2]) anchors.pop();
    if (anchors.length < 2) return simplifyLoop(loop, cell * 1.05);
    const out = [];
    for (let k = 0; k < anchors.length; k++) {
      const A = anchors[k], B = anchors[(k + 1) % anchors.length];
      out.push([A[1], A[2]]);
      const run = [];
      for (let i = (A[0] + 1) % n; i !== B[0]; i = (i + 1) % n) run.push(loop[i]);
      const l = Math.hypot(B[1] - A[1], B[2] - A[2]);
      const off = (q) => (l > 1e-9 ? Math.abs((q[0] - A[1]) * (B[2] - A[2]) - (q[1] - A[2]) * (B[1] - A[1])) / l : Math.hypot(q[0] - A[1], q[1] - A[2]));
      if (run.length && !run.every((q) => off(q) <= 1.6 * cell)) out.push(...simplifyOpen([[A[1], A[2]], ...run, [B[1], B[2]]], cell * 2).slice(1, -1));
    }
    return out;
  };
  const r1 = (v) => Math.round(v * 10) / 10;
  let outlines = loops.map((l) => {
    // (the grid marks a cell as soon as an edge touches it: the corners found are real, the rest is kept inside the box)
    const p = dropCollinear(fit(l).map((q) => [Math.min(x1, Math.max(x0, q[0])), Math.min(y1, Math.max(y0, q[1]))]), true, 0.35 * cell);
    return { points: p.map((q) => [r1(q[0]), r1(q[1])]), closed: true, area: loopArea(p) };
  }).filter((o) => o.points.length >= 3 && Math.abs(o.area) >= minArea);
  outlines.sort((a, b) => Math.abs(b.area) - Math.abs(a.area));
  if (outlines.length > 2 * maxLoops) { notes.push(`${outlines.length - 2 * maxLoops} small outlines left out`); outlines = outlines.slice(0, 2 * maxLoops); }

  // ---- edges seen from above
  let lines = [];
  if (maxLines > 0 && edges.length) {
    // cells at the border of the covered area: an edge that runs there is the outline again
    const band = new Uint8Array(W * Hh);
    for (let j = 0; j < Hh; j++) for (let i = 0; i < W; i++) {
      const k = j * W + i;
      let edge = false;
      for (let dj = -1; dj <= 1 && !edge; dj++) for (let di = -1; di <= 1; di++) {
        const a = i + di, b = j + dj;
        if (a < 0 || b < 0 || a >= W || b >= Hh || mask[b * W + a] !== mask[k]) { edge = true; break; }
      }
      if (edge) band[k] = 1;
    }
    // the third corner of the triangles on both sides of each edge
    const want = new Map();
    for (let q = 0; q < edges.length; q += 5) {
      const a = edges[q], b = edges[q + 1];
      if (edges[q + 3] >= 0 || edges[q + 4] >= 0) want.set(a < b ? a * np + b : b * np + a, []);
    }
    for (let q = 0; q < tris.length; q += 3) for (let s = 0; s < 3; s++) {
      const a = tris[q + s], b = tris[q + ((s + 1) % 3)];
      const l = want.get(a < b ? a * np + b : b * np + a);
      if (l) l.push(triFace[q / 3], tris[q + ((s + 2) % 3)]);
    }
    const normalOf = (a, b, c) => {
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      let n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      const l = Math.hypot(...n) || 1;
      n = n.map((x) => x / l);
      return n[2] < 0 ? n.map((x) => -x) : n;
    };
    const segs = [];
    for (let q = 0; q < E.length; q += 7) {
      const ax = E[q], ay = E[q + 1], az = E[q + 2], bx = E[q + 3], by = E[q + 4], bz = E[q + 5], e = E[q + 6];
      const len = Math.hypot(bx - ax, by - ay);
      if (len < cell * 0.5) continue;
      const flags = edges[e + 2];
      if (flags & 4) continue;
      const soft = (flags & 3) !== 0;
      const ia = edges[e], ib = edges[e + 1];
      const adj = want.get(ia < ib ? ia * np + ib : ib * np + ia) ?? [];
      let draw;
      if (adj.length < 4) draw = !soft || adj.length === 2; // free edge or border of a surface
      else {
        const A = P(ia), B = P(ib), c1 = P(adj[1]), c2 = P(adj[3]);
        const full = Math.hypot(B[0] - A[0], B[1] - A[1]) || 1e-9;
        const s1 = ((B[0] - A[0]) * (c1[1] - A[1]) - (B[1] - A[1]) * (c1[0] - A[0])) / full;
        const s2 = ((B[0] - A[0]) * (c2[1] - A[1]) - (B[1] - A[1]) * (c2[0] - A[0])) / full;
        const v1 = Math.abs(s1) < 0.05, v2 = Math.abs(s2) < 0.05; // an upright face
        if (v1 && v2) draw = false;
        else if (v1 || v2 || s1 * s2 > 0) draw = true; // a rim or a fold: part of the silhouette
        else if (soft) draw = false;
        else {
          const n1 = normalOf(A, B, c1), n2 = normalOf(A, B, c2);
          const cos = n1[0] * n2[0] + n1[1] * n2[1] + n1[2] * n2[2];
          draw = cos < 0.94 || d.seams; // a crease of more than 20 degrees; flat seams only in fine detail
        }
      }
      if (!draw) continue;
      const n = Math.max(1, Math.ceil(len / cell));
      const tol = 1 + (Math.abs(bz - az) / len) * cell * 1.5;
      // 0 hidden, 1 seen, 2 seen in the border of the covered area
      const st = new Uint8Array(n + 1);
      for (let q = 0; q < n; q++) {
        const u = (q + 0.5) / n;
        const i = Math.floor((ax + u * (bx - ax) - ox) / cell), j = Math.floor((ay + u * (by - ay) - oy) / cell);
        const k = j * W + i;
        if (az + u * (bz - az) + tol >= H[k]) st[q] = band[k] ? 2 : 1;
      }
      // a stretch of 6 cells or more in the border runs along the outline: it is the outline again
      for (let q = 0; q < n;) {
        if (st[q] !== 2) { q++; continue; }
        let e2 = q;
        while (e2 < n && st[e2] === 2) e2++;
        if (e2 - q >= 6 || (q === 0 && e2 === n)) for (let x = q; x < e2; x++) st[x] = 0;
        q = e2;
      }
      for (let q = 0; q < n;) {
        if (!st[q]) { q++; continue; }
        let e2 = q;
        while (e2 < n && st[e2]) e2++;
        let inside = false;
        for (let x = q; x < e2; x++) if (st[x] === 1) { inside = true; break; }
        if (inside) segs.push([ax + (q / n) * (bx - ax), ay + (q / n) * (by - ay), ax + (e2 / n) * (bx - ax), ay + (e2 / n) * (by - ay)]);
        q = e2;
      }
    }
    const minLen = options.min_line ?? Math.max(8, 0.012 * ext);
    lines = joinSegments(segs).map((l) => ({ ...l, points: simplifyOpen(l.points, 0.2) }))
      .map((l) => ({ ...l, length: lineLen(l.points, l.closed) })).filter((l) => l.length >= minLen);
    lines.sort((a, b) => b.length - a.length);
    if (merged && lines.length > maxLines) { notes.push(`${lines.length} detail lines left out (too many small parts)`); lines = []; }
    if (lines.length > maxLines) { notes.push(`${lines.length - maxLines} short detail lines left out`); lines = lines.slice(0, maxLines); }
    lines = lines.map((l) => ({ points: l.points.map((p) => [r1(p[0]), r1(p[1])]), closed: l.closed })).filter((l) => l.points.length >= 2);
  }

  // ---- cut lines
  let cuts = [];
  if (cutSegs.length) {
    cuts = joinSegments(cutSegs).map((l) => ({ ...l, length: lineLen(l.points, l.closed) })).filter((l) => l.length >= 2 * cell);
    cuts.sort((a, b) => b.length - a.length);
    const cap = Math.max(maxLines, 40);
    if (merged && cuts.length > cap) { notes.push(`${cuts.length} cut outlines left out (drawn as one outline)`); cuts = []; }
    if (cuts.length > cap) { notes.push(`${cuts.length - cap} small cut outlines left out`); cuts = cuts.slice(0, cap); }
    cuts = cuts.map((l) => ({ points: dropCollinear(l.points, l.closed, 0.2).map((p) => [r1(p[0]), r1(p[1])]), closed: l.closed }))
      .filter((l) => l.points.length >= 2).map((l) => (l.points.length < 3 ? { ...l, closed: false } : l));
  }
  if (cuts.length) {
    // an outline that is a cut line again is drawn once, as the cut
    const near2 = (p, l) => {
      const m = l.points.length;
      for (let i = 0; i < (l.closed ? m : m - 1); i++) {
        const a = l.points[i], b = l.points[(i + 1) % m];
        const dx = b[0] - a[0], dy = b[1] - a[1], ll = dx * dx + dy * dy || 1e-9;
        const u = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / ll));
        if (Math.hypot(p[0] - a[0] - u * dx, p[1] - a[1] - u * dy) <= 1) return true;
      }
      return false;
    };
    outlines = outlines.filter((o) => !cuts.some((c) => c.closed && o.points.every((p, i) => { const q = o.points[(i + 1) % o.points.length]; return near2(p, c) && near2([(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], c); })));
  }
  return { outlines: outlines.map(({ points }) => ({ points, closed: true })), lines, cuts, box: [x0, y0, x1, y1], z: [zmin, zmax], cut: cutZ, cell, notes };
}

// ---------------------------------------------------------------- the same shape, turned or mirrored
/** The plan map Q with B = Q(A): { rot, mirror, d:[dx,dy,dz] } or null. Points are Float64Array xyz. */
export function matchPose(A, B, ia, ib) {
  const na = A.length / 3, nb = B.length / 3;
  if (!na || na !== nb) return null;
  const size = Math.hypot(ia.v[0], ia.v[1]) || 1;
  const tol = 1.5 + 2e-3 * size;
  const gk = (x, y) => Math.floor(x / (2 * tol)) * 1000003 + Math.floor(y / (2 * tol));
  const gridOf = (S) => {
    const g = new Map();
    for (let i = 0; i < S.length; i += 3) { const k = gk(S[i], S[i + 1]); const l = g.get(k); if (l) l.push(i); else g.set(k, [i]); }
    return g;
  };
  const has = (g, S, x, y, z) => {
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const l = g.get(gk(x + dx * 2 * tol, y + dy * 2 * tol));
      if (!l) continue;
      for (const i of l) if (Math.abs(S[i] - x) <= tol && Math.abs(S[i + 1] - y) <= tol && Math.abs(S[i + 2] - z) <= tol) return true;
    }
    return false;
  };
  const gA = gridOf(A), gB = gridOf(B);
  // every point, both ways: a handle that sits somewhere else on the second piece makes it another shape
  const check = (rot, mirror) => {
    const c = Math.cos(rot), s = Math.sin(rot);
    for (let i = 0; i < A.length; i += 3) {
      const x = A[i] - ia.mu[0], y = mirror * (A[i + 1] - ia.mu[1]);
      if (!has(gB, B, c * x - s * y + ib.mu[0], s * x + c * y + ib.mu[1], A[i + 2] - ia.mu[2] + ib.mu[2])) return false;
    }
    for (let i = 0; i < B.length; i += 3) {
      const u = B[i] - ib.mu[0], v = B[i + 1] - ib.mu[1];
      if (!has(gA, A, c * u + s * v + ia.mu[0], mirror * (-s * u + c * v) + ia.mu[1], B[i + 2] - ib.mu[2] + ia.mu[2])) return false;
    }
    return true;
  };
  const farthest = (S, mu, mirror, many) => {
    let best = 0;
    const r = new Float64Array(S.length / 3);
    for (let i = 0; i < r.length; i++) { r[i] = Math.hypot(S[i * 3] - mu[0], S[i * 3 + 1] - mu[1]); if (r[i] > best) best = r[i]; }
    const out = [];
    for (let i = 0; i < r.length && out.length < (many ? 64 : 1); i++) if (r[i] >= best - tol) out.push(Math.atan2(mirror * (S[i * 3 + 1] - mu[1]), S[i * 3] - mu[0]));
    return best > 4 * tol ? out : [];
  };
  for (const mirror of [1, -1]) {
    const cand = [];
    if (!ia.round) { const f = ib.axis - mirror * ia.axis; cand.push(f, f + Math.PI); }
    const fa = farthest(A, ia.mu, mirror, false)[0];
    if (fa !== undefined) for (const fb of farthest(B, ib.mu, 1, true)) cand.push(fb - fa);
    if (!cand.length) cand.push(0);
    const tried = new Set();
    for (const f of cand) {
      const key = Math.round((((f % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) * 2000);
      if (tried.has(key)) continue;
      tried.add(key);
      if (check(f, mirror)) {
        const c = Math.cos(f), s = Math.sin(f);
        const mx = ia.mu[0], my = mirror * ia.mu[1];
        return { rot: f, mirror, d: [ib.mu[0] - (c * mx - s * my), ib.mu[1] - (s * mx + c * my), ib.mu[2] - ia.mu[2]] };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------- names of blocks and layers
export function asciiName(s, max = 31) {
  const t = String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D')
    .replace(/[^A-Za-z0-9$\-]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
  return t.slice(0, max).replace(/_+$/, '');
}
export const LAYERS = { FN: 'A-FURN', DE: 'A-FURN', JN: 'A-FLOR-CASE', SN: 'A-FLOR-FIXT', EQ: 'A-EQPM', loose: 'A-FURN', tall: 'A-FLOR-CASE', cut: 'A-FURN-CUT' };

// ---------------------------------------------------------------- the whole job
/**
 * tree: the result of plan_tree; fetch(defIndexes) -> { index: geo } reads the meshes (called for the definitions of one
 * representative piece per symbol, and of the pieces whose shape has to be compared).
 * Returns { symbols, instances, unnamed, skipped, holders, notes }.
 */
export async function planSymbols(tree, fetch, options = {}) {
  const found = findItems(tree, options);
  const o = found.options;
  const hidden = !!o.include_hidden;
  const layers = { ...LAYERS, ...(options.layers ?? {}) };
  const notes = [];
  const cutWorld = options.cut === false ? null : o.z_from + o.cut_height;
  const stats = [];

  // 1. pieces that are the same definition in the same shape
  const groups = new Map();
  for (const it of found.items) {
    const ps = pose(it.t);
    const cutLocal = cutWorld !== null && it.box[5] > cutWorld + 1 && it.box[2] < cutWorld - 1 ? Math.round(cutWorld - ps.o[2]) : null;
    const key = `${it.def}${it.own_only ? 'o' : ''}|${keyR(ps.R)}|${cutLocal ?? ''}`;
    if (!groups.has(key)) groups.set(key, { def: it.def, own: !!it.own_only, R: ps.R, cutLocal, members: [] });
    groups.get(key).members.push({ it, ps, q: null });
  }
  let list = [...groups.values()];
  const ownStats = (d) => ({ m: d.m && d.m.length === 10 ? d.m : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], nf: d.nf, ne: d.ne });
  for (const g of list) g.inv = invariants(g.own ? ownStats(tree.defs[g.def]) : subtreeStats(tree, g.def, stats, hidden), g.R);

  // 2. meshes
  const geos = {};
  const maxFaces = options.max_faces ?? 3000000;
  let read = 0;
  const load = async (g) => {
    const need = new Set();
    if (g.own) need.add(g.def); else collectDefs(tree, g.def, hidden, need);
    const miss = [...need].filter((i) => !(i in geos) && tree.defs[i].nf + tree.defs[i].ne > 0);
    const faces = miss.reduce((s, i) => s + tree.defs[i].nf, 0);
    if (read + faces > maxFaces) return false;
    read += faces;
    for (let a = 0; a < miss.length;) {
      let b = a, n = 0;
      while (b < miss.length && (b === a || n + tree.defs[miss[b]].nf <= 40000)) n += tree.defs[miss[b++]].nf;
      Object.assign(geos, await fetch(miss.slice(a, b)));
      a = b;
    }
    return true;
  };
  const meshOf = (g) => gather(tree, geos, g.def, [...g.R, 0, 0, 0], hidden, g.own);

  // 3. separate definitions with the same shape (copies made unique, imports): compare the points
  if (options.match_geometry !== false) {
    const done = new Uint8Array(list.length);
    const keep = [];
    for (let i = 0; i < list.length; i++) {
      if (done[i]) continue;
      const a = list[i];
      keep.push(a);
      let ma = null;
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        if (done[j] || (a.def === b.def && a.own === b.own) || !sameInv(a.inv, b.inv)) continue;
        if ((a.cutLocal === null) !== (b.cutLocal === null)) continue;
        if (!(await load(a)) || !(await load(b))) continue;
        ma = ma ?? meshOf(a);
        const mb = meshOf(b);
        const q = matchPose(ma.pts, mb.pts, a.inv, b.inv);
        if (!q) continue;
        if (a.cutLocal !== null && Math.abs(b.cutLocal - q.d[2] - a.cutLocal) > 2) continue;
        for (const m of b.members) a.members.push({ ...m, q });
        done[j] = 1;
      }
    }
    list = keep;
  }

  // 4. one symbol per group
  const taken = new Set();
  const symbols = [], instances = [], unnamed = [];
  list.sort((a, b) => b.members.length - a.members.length);
  let serial = 0;
  for (const g of list) {
    const first = g.members[0].it;
    let sym;
    const rectangle = (why) => {
      const d = tree.defs[g.def];
      const b = boxOf(g.own ? d.ob : d.b, [...g.R, 0, 0, 0]);
      return { outlines: [{ points: [[b[0], b[1]], [b[3], b[1]], [b[3], b[4]], [b[0], b[4]]], closed: true }], lines: [], cuts: [], box: [b[0], b[1], b[3], b[4]], z: [b[2], b[5]], notes: [why] };
    };
    if (await load(g)) {
      try {
        sym = buildSymbol(meshOf(g), { detail: options.detail, max_lines: options.max_lines, cutZ: g.cutLocal ?? undefined, merge_gap: options.merge_gap });
      } catch (e) {
        sym = rectangle(`could not be drawn (${e.message}): its bounding rectangle is used`);
      }
    } else sym = rectangle('too many faces to read: drawn as its bounding rectangle (raise max_faces)');
    if (!sym.outlines.length && !sym.lines.length && !sym.cuts.length) { notes.push(`"${first.name || first.source_name || first.id}" has nothing to draw: left out`); continue; }
    const cx = Math.round((sym.box[0] + sym.box[2]) / 2), cy = Math.round((sym.box[1] + sym.box[3]) / 2);
    const size = [Math.round(sym.box[2] - sym.box[0]), Math.round(sym.box[3] - sym.box[1]), Math.round(sym.z[1] - sym.z[0])];
    // name: the tag reference and what the pieces are called, else the size
    const names = new Map();
    for (const m of g.members) if (m.it.named) names.set(m.it.name, (names.get(m.it.name) ?? 0) + 1);
    const code = first.code && o.codes.includes(first.code) ? first.code : null;
    // what most of the pieces are called; else what their item tag says
    const label = [...names.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? (code && first.tag ? first.tag : '');
    const tall = (size[2] >= 1800 && Math.max(size[0], size[1]) >= 500) || first.kind === 'long';
    const base = asciiName(label && !junkName(label) ? `${code && !fold(label).startsWith(fold(code)) ? `${code}_` : ''}${label}` : `${code ?? (tall ? 'JOIN' : 'ITEM')}_${size[0]}X${size[1]}X${size[2]}`, 26) || `ITEM_${++serial}`;
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
    taken.add(name);
    const shift = (l, layer) => ({ type: 'polyline', points: l.points.map((p) => [Math.round((p[0] - cx) * 10) / 10, Math.round((p[1] - cy) * 10) / 10]), closed: !!l.closed, layer });
    const entities = [...sym.outlines.map((l) => shift(l, '0')), ...sym.lines.map((l) => shift(l, '0')), ...sym.cuts.map((l) => shift(l, layers.cut))];
    const layer = layers[code] ?? (tall ? layers.tall : layers.loose);
    symbols.push({
      name, label: label || null, count: g.members.length, size, base: [0, 0], layer, tag: first.tag, cut_at: g.cutLocal !== null && sym.cut != null ? Math.round(sym.cut - sym.z[0]) : null,
      outlines: sym.outlines.length, lines: sym.lines.length, cuts: sym.cuts.length, points: entities.reduce((s, e) => s + e.points.length, 0),
      notes: sym.notes.length ? sym.notes : undefined, entities,
    });
    for (const m of g.members) {
      // world = o + Rot(rot) M(mirror) (Q s),  Q s = Rot(q.rot) M(q.mirror) s + d
      let rot = m.ps.rot, mir = m.ps.mirror, off = [0, 0, 0];
      if (m.q) { off = m.q.d; rot = m.ps.rot + m.ps.mirror * m.q.rot; mir = m.ps.mirror * m.q.mirror; }
      const c0 = Math.cos(m.ps.rot), s0 = Math.sin(m.ps.rot), c = Math.cos(rot), s = Math.sin(rot);
      const ax = m.ps.o[0] + c0 * off[0] - s0 * m.ps.mirror * off[1] + c * cx - s * mir * cy;
      const ay = m.ps.o[1] + s0 * off[0] + c0 * m.ps.mirror * off[1] + s * cx + c * mir * cy;
      let deg = ((rot * DEG) % 360 + 360) % 360;
      deg = Math.round(deg * 1000) / 1000;
      if (deg === 360) deg = 0;
      const inst = {
        symbol: name, at: [Math.round(ax * 10) / 10, Math.round(ay * 10) / 10], rotation: deg, scale: [1, mir], mirror: mir < 0,
        z: Math.round(m.ps.o[2] + off[2] + sym.z[0]), layer: layers[m.it.code] && o.codes.includes(m.it.code) ? layers[m.it.code] : layer,
        tag: m.it.tag, size, id: m.it.id, source_name: m.it.source_name, path: m.it.path.filter(Boolean).join(' > '), found_by: m.it.kind,
      };
      if (m.ps.tilted) inst.tilted = true;
      instances.push(inst);
    }
    if (!label || junkName(label)) unnamed.push({ symbol: name, count: g.members.length, size, tag: first.tag, ids: g.members.slice(0, 5).map((m) => m.it.id), path: first.path.filter(Boolean).join(' > ') || null });
  }
  if (read) notes.push(`${read} faces read`);
  if (tree.loose_faces) notes.push(`${tree.loose_faces} faces lie outside any group or component: they are not pieces`);
  if (found.skipped.above && found.skipped.above >= found.items.length) notes.push(`${found.skipped.above} things start more than ${o.z_top} mm above z_from = ${o.z_from}: if the floor is not at that level, give z_from`);
  return { symbols, instances, unnamed, skipped: found.skipped, holders: found.holders, notes, cut_height: cutWorld === null ? null : o.cut_height };
}

// ---------------------------------------------------------------- DXF (R12: BLOCK + INSERT, read by every CAD program)
export function toDxf(result) {
  const out = [];
  const w = (code, v) => { out.push(String(code), String(v)); };
  const n = (v) => (Math.round(v * 1000) / 1000).toString();
  // layer names in ASCII; a name without any ASCII letter gets a number
  const layerMap = new Map([['0', '0']]);
  const dxfLayer = (l) => {
    if (!layerMap.has(l)) { const a = asciiName(l); layerMap.set(l, a && a !== '0' && ![...layerMap.values()].includes(a) ? a : `LAYER_${layerMap.size}`); }
    return layerMap.get(l);
  };
  for (const s of result.symbols) for (const e of s.entities) dxfLayer(e.layer);
  for (const i of result.instances) dxfLayer(i.layer);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const i of result.instances) { const r = Math.hypot(i.size[0], i.size[1]) / 2; x0 = Math.min(x0, i.at[0] - r); y0 = Math.min(y0, i.at[1] - r); x1 = Math.max(x1, i.at[0] + r); y1 = Math.max(y1, i.at[1] + r); }
  if (!Number.isFinite(x0)) x0 = y0 = x1 = y1 = 0;
  w(0, 'SECTION'); w(2, 'HEADER');
  w(9, '$ACADVER'); w(1, 'AC1009');
  w(9, '$INSBASE'); w(10, 0); w(20, 0); w(30, 0);
  w(9, '$EXTMIN'); w(10, n(x0)); w(20, n(y0)); w(30, 0);
  w(9, '$EXTMAX'); w(10, n(x1)); w(20, n(y1)); w(30, 0);
  w(0, 'ENDSEC');
  w(0, 'SECTION'); w(2, 'TABLES');
  w(0, 'TABLE'); w(2, 'LTYPE'); w(70, 1);
  w(0, 'LTYPE'); w(2, 'CONTINUOUS'); w(70, 0); w(3, 'Solid line'); w(72, 65); w(73, 0); w(40, 0);
  w(0, 'ENDTAB');
  w(0, 'TABLE'); w(2, 'LAYER'); w(70, layerMap.size);
  for (const [l, a] of layerMap) { w(0, 'LAYER'); w(2, a); w(70, 0); w(62, l === '0' ? 7 : /CUT/.test(l) ? 2 : /CASE/.test(l) ? 30 : 8); w(6, 'CONTINUOUS'); }
  w(0, 'ENDTAB');
  w(0, 'ENDSEC');
  const poly = (e) => {
    const layer = dxfLayer(e.layer);
    w(0, 'POLYLINE'); w(8, layer); w(66, 1); w(10, 0); w(20, 0); w(30, 0); w(70, e.closed ? 1 : 0);
    for (const p of e.points) { w(0, 'VERTEX'); w(8, layer); w(10, n(p[0])); w(20, n(p[1])); w(30, 0); }
    w(0, 'SEQEND'); w(8, layer);
  };
  w(0, 'SECTION'); w(2, 'BLOCKS');
  for (const s of result.symbols) {
    w(0, 'BLOCK'); w(8, '0'); w(2, s.name); w(70, 0); w(10, 0); w(20, 0); w(30, 0); w(3, s.name);
    for (const e of s.entities) poly(e);
    w(0, 'ENDBLK'); w(8, '0');
  }
  w(0, 'ENDSEC');
  w(0, 'SECTION'); w(2, 'ENTITIES');
  for (const i of result.instances) {
    w(0, 'INSERT'); w(8, dxfLayer(i.layer)); w(2, i.symbol); w(10, n(i.at[0])); w(20, n(i.at[1])); w(30, 0);
    w(41, i.scale[0]); w(42, i.scale[1]); w(43, 1); w(50, n(i.rotation));
  }
  w(0, 'ENDSEC');
  w(0, 'EOF');
  return out.join('\r\n') + '\r\n';
}
