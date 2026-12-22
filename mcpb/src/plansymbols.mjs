// plan_symbols: the furniture of a 3D model as 2D plan symbols, one symbol per kind of piece and one insert per piece.
// Pure functions (no SketchUp, no files): the bridge only reads the instance tree and the meshes; everything else is here.
//
// Data read from the bridge
//   tree = { defs: [{ name, group, nf, ne, b:[minx,miny,minz,maxx,maxy,maxz]|null, ob:[...]|null (own faces and edges only),
//                     m:[n, sx,sy,sz, sxx,sxy,sxz,syy,syz,szz] (moments of the own edge ends), kids:[kid] }],
//            roots:[kid], materials:[names], tags:[names] }
//   kid  = { id, def, name, tag, mat, hid, t:[xx,xy,xz, yx,yy,yz, zx,zy,zz, ox,oy,oz] }   (axes with scale, origin in mm)
//   geo  = { p:[x,y,z,...], t:[a,b,c,...], f:[triangles of face 0, of face 1, ...], e:[a,b,flags,fa,fb,...] }
//   tree.top = the faces and edges outside any group, as one more definition (without kids), when the bridge sends it
//          flags: 1 soft, 2 smooth, 4 hidden; fa/fb: faces at the edge or -1
// All lengths in mm.

import { guessPiece, kindOfName, PIECE_NAMES } from './pieceguess.mjs';
import { CEILING_NAMES, ceilingKindOfName, ceilingKindOfSize, ceilingLayer, drawCeiling, findCeiling, stripWidth, upsideDown } from './ceiling.mjs';
import { keepDepth, trimHidden } from './hiddenlines.mjs';

export const ID = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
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

export function boxOf(b, t) {
  const o = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i < 8; i++) {
    const p = ap(t, b[i & 1 ? 3 : 0], b[i & 2 ? 4 : 1], b[i & 4 ? 5 : 2]);
    for (let k = 0; k < 3; k++) { if (p[k] < o[k]) o[k] = p[k]; if (p[k] > o[k + 3]) o[k + 3] = p[k]; }
  }
  return o;
}
const boxJoin = (a, b) => (a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2]), Math.max(a[3], b[3]), Math.max(a[4], b[4]), Math.max(a[5], b[5])] : b.slice());
export const near = (a, b, g) => a[0] - g <= b[3] && b[0] - g <= a[3] && a[1] - g <= b[4] && b[1] - g <= a[4] && a[2] - g <= b[5] && b[2] - g <= a[5];

// ---------------------------------------------------------------- names and tags
// "FN-01 Sofa" -> FN; "Walls" -> null (the rule of the bridge)
export function tagCode(name) {
  const m = String(name ?? '').trim().match(/^([A-Za-z]{2,3})(?:[-_ ]?(\d{1,3}))?(?=[\s\-_.:]|$)/);
  return m ? m[1].toUpperCase() : null;
}
export const ITEM_CODES = ['FN', 'JN', 'SN', 'EQ', 'DE'];
// tags of the building itself (LT is neither: a floor lamp is a piece, a ceiling light lies above z_top)
export const ARCH_CODES = ['FL', 'SK', 'WL', 'PA', 'CL', 'CO', 'DR', 'WN', 'GL', 'CU', 'EX', 'RF'];
const SHAPE_WORDS = /^(mesh|object|obj|line|rectangle|circle|box|cylinder|shape|plane|sphere|polygon|arc|curve|solid|extrusion|loft|group|component|nhom|cum|khoi|layer|untitled|new|copy|instance|part|body|element)$/;
export const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase().trim();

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
export const words = (text) => ` ${fold(text).replace(/[^a-z0-9]+/g, ' ').trim()} `;
export const hasWord = (text, list) => { const t = words(text); return list.some((w) => t.includes(` ${w} `)); };
// "Cửa hàng" is a shop, not a door
export const bare = (name) => fold(name).replace(/\bcua (hang|hieu|tiem)\b/g, ' ');
function buildingName(text, sx, sy, sz, thick = 600) {
  if (!text) return false;
  const name = bare(text);
  if (hasWord(name, BUILDING.upright) && sz >= 1800 && (Math.min(sx, sy) <= 400 || Math.max(sx, sy) >= 2500)) return true;
  if (hasWord(name, BUILDING.flat) && sz <= thick && Math.max(sx, sy) >= 1500) return true;
  return hasWord(name, BUILDING.stair) && sz >= 1500 && Math.max(sx, sy) >= 1500;
}

/** "EX-01 Cột C1" -> { code: EX, rest: "Cột C1" }: a name made like a tag (its number is needed: "CO table" is a table). */
export function codeOfName(name) {
  const m = String(name ?? '').trim().match(/^([A-Za-z]{2,3})[-_ ]?\d{1,3}(?=[\s\-_.:]|$)(.*)$/);
  return m && ARCH_CODES.includes(m[1].toUpperCase()) ? { code: m[1].toUpperCase(), rest: m[2] } : null;
}
/**
 * The code of a group named after a tag of the building. "FL1", "GL 1", "CO1" are also what storeys and blocks of a
 * project are called: such a group is opened when it holds pieces. pieces: how many children have the size of one.
 */
function buildingCode(name, sx, sy, sz, pieces) {
  const c = codeOfName(name);
  if (!c || kindOfName(name)) return null;
  if (['FL', 'GL', 'CO', 'EX', 'PA'].includes(c.code)) {
    const what = wordKind(c.rest);
    if ((!what || what === 'flat') && (pieces >= 2 || (pieces === 1 && sz > 600 && Math.min(sx, sy) >= 1500))) return null;
  }
  return c.code;
}
/** On a tag such as "4. VÁCH KÍNH BAO" or "Walls": the thing itself, not a big group on that tag (its parts are looked at). */
function buildingTag(own, tag, name, def, sx, sy, sz, maxSize) {
  // "Tầng 1 - Sàn 1", "Ground floor" are tags of a whole storey: a low bed or a bench on them is not a floor
  if (!tag || kindOfName(name) || !buildingName(tag, sx, sy, sz, Math.max(sx, sy) > maxSize ? 600 : 150)) return false;
  if (sz <= 600) return true;
  return Math.min(sx, sy) <= (own ? 400 : 250) || !def.kids.length;
}
const KIND_WORDS = [
  ['glass', ['curtain wall', 'curtain walls', 'mat dung']],
  ['curtain', ['curtain', 'curtains', 'blind', 'blinds', 'drape', 'drapes', 'rem', 'man cua']],
  ['glass', ['window', 'windows', 'cua so']],
  ['door', ['door', 'doors', 'cua', 'cua di']],
  ['glass', ['glass', 'glazing', 'kinh']],
  ['column', ['column', 'columns', 'cot']],
  ['stair', BUILDING.stair],
  ['wall', ['wall', 'walls', 'tuong', 'vach', 'partition']],
  ['flat', BUILDING.flat],
];
export function wordKind(text) {
  if (!text) return null;
  const t = bare(text);
  return KIND_WORDS.find(([, list]) => hasWord(t, list))?.[0] ?? null;
}
const CODE_KIND = { DR: 'door', WN: 'glass', GL: 'glass', FL: 'flat', CL: 'flat', CO: 'flat', SK: 'wall', WL: 'wall', PA: 'wall', CU: 'curtain', RF: 'reference' };
// one text with its own code: the code says what it is, the words what it is made of ("DR-02 Cửa đi nhôm kính", "WL-02 Ốp cột gỗ")
function codeKind(code, text) {
  const w = wordKind(text);
  if (code === 'GL') return w === 'door' ? 'door' : 'glass';
  if (code === 'WL' || code === 'PA') return hasWord(bare(text), ['vach kinh', 'glass wall', 'glass partition', 'glazed partition', 'glazed wall']) ? 'glass' : 'wall';
  if (code === 'CO') return w ?? 'flat';
  return CODE_KIND[code] ?? w;
}
/** What a part of the building is on a plan: wall, column, door, glass, stair, curtain, or flat (floors, ceilings, beams: not cut). */
export function buildingKind(name, tag, code) {
  const c = codeOfName(name);
  const n = c ? codeKind(c.code, c.rest) : wordKind(name);
  if (code === 'CU' || code === 'DR' || code === 'WN') return CODE_KIND[code];
  if (code === 'GL') return n === 'door' ? 'door' : 'glass';
  return n ?? (code ? codeKind(code, tag) : wordKind(tag));
}

/** An air conditioner on the wall: not a cassette or a unit over the ceiling. */
function wallUnit(name, tag, box) {
  const kind = ceilingKindOfName(name) ?? ceilingKindOfName(tag);
  return kind === 'ac_unit' && Math.min(box[3] - box[0], box[4] - box[1]) <= 350
    && !hasWord(`${name ?? ''} ${tag ?? ''}`, ['cassette', 'am tran', 'giau tran', 'ap tran', 'ceiling', 'duct', 'ducted', 'ong gio', 'fcu', 'fan coil']);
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
  const building = []; // parts of the building, for planBuilding: { id, def, t, name, tag, code, box, own_only }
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
        } else { skipped.loose_faces += def.nf; loose = def.nf; building.push({ ...node(), box: lb, own_only: true }); }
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
    // (equipment on the ceiling belongs to the ceiling plan; a wall cabinet or an air conditioner on the wall that starts that
    // high is still a piece; an elevation shows all but what lies flat on the ceiling)
    if (code === 'EQ' && box[2] >= zTop && !wallUnit(own, tag, box) && !(Number.isFinite(o.look) && box[5] - box[2] >= Math.min(box[3] - box[0], box[4] - box[1]))) { skipped.above++; return; }
    if (code && codes.has(code)) { items.push({ ...node(), kind: 'tag' }); return; }
    if (code && ARCH_CODES.includes(code) && !codes.has(code)) { skipped.architecture++; building.push(node()); return; }
    const sx = box[3] - box[0], sy = box[4] - box[1], sz = box[5] - box[2];
    const shown = k.name || (def.group ? '' : def.name);
    // children of the size of a piece: counted only when a name asks for it
    const inner = () => visible(def).filter((c) => { const b = tree.defs[c.def]?.b; return b && piece(boxOf(b, mul(t, c.t))); }).length;
    const byCode = !code && codeOfName(shown) && buildingCode(shown, sx, sy, sz, inner());
    // (a group "Floor 1" that holds low furniture only is as low as a floor)
    const byWord = !code && !byCode && ((buildingName(shown, sx, sy, sz) && !(sz <= 600 && inner() > 0)) || buildingTag(k.tag === tag, tag, shown, def, sx, sy, sz, o.max_size));
    if (excluded(shown) || byCode || byWord) {
      skipped.excluded_name++;
      if (skipped.excluded.length < 30) skipped.excluded.push({ id: k.id, name: shown || tag, size: [sx, sy, sz].map(Math.round) });
      if (byCode || byWord) building.push({ ...node(), code: byCode || null });
      return;
    }
    if (box[2] >= zTop) { skipped.above++; return; }
    // (a thin slab whose top is the floor is the floor)
    if (box[5] <= o.z_from - 50 || (box[5] <= o.z_from + 1 && sz <= 100)) { skipped.below++; return; }
    const kids = visible(def);
    if (Number.isInteger(o.depth)) {
      if (depth < o.depth && kids.length) { down(); return; }
      if (Math.max(sx, sy, sz) < o.min_size) { skipped.small++; return; }
      items.push({ ...node(), kind: 'depth' });
      return;
    }
    // on a plan the footprint counts: an upright strip of glass or a trim 15 mm wide is not a piece
    if (Math.max(sx, sy) < o.min_size) { skipped.small++; return; }
    if ([sx, sy, sz].sort((p, q) => p - q)[1] <= 40) { skipped.small++; return; } // a bar, a light strip, a trim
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
      building.push(node());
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
  let list = items;
  if (!explicit && o.items !== 'as_given' && !Number.isInteger(o.depth)) {
    list = joinParts(tree, floorTiles(list, o, skipped), o);
  }
  if (o.within) {
    const [ax, ay, bx, by] = [Math.min(o.within[0], o.within[2]), Math.min(o.within[1], o.within[3]), Math.max(o.within[0], o.within[2]), Math.max(o.within[1], o.within[3])];
    const n = list.length;
    list = list.filter((i) => { const x = (i.box[0] + i.box[3]) / 2, y = (i.box[1] + i.box[4]) / 2; return x >= ax && x <= bx && y >= ay && y <= by; });
    skipped.outside = n - list.length;
  }
  if (skipped.large.length > 30) skipped.large = [...skipped.large.slice(0, 30), { more: skipped.large.length - 30 }];
  return { items: list, skipped, holders: holders.slice(0, 60), building, options: o };
}

/** Thin flat things on the floor, laid edge to edge, are the floor finish; one of them alone may be a rug. */
function floorTiles(items, o, skipped) {
  const flat = items.filter((i) => i.kind !== 'tag' && i.size[2] <= 40 && Math.abs(i.box[2] - o.z_from) <= 60 && Math.min(i.size[0], i.size[1]) >= 90);
  if (flat.length < 6) return items;
  const root = flat.map((_, i) => i);
  const find = (i) => { while (root[i] !== i) i = root[i] = root[root[i]]; return i; };
  for (let i = 0; i < flat.length; i++) for (let j = i + 1; j < flat.length; j++) if (near(flat[i].box, flat[j].box, 8)) root[find(i)] = find(j);
  const count = new Map();
  flat.forEach((_, i) => count.set(find(i), (count.get(find(i)) ?? 0) + 1));
  const out = new Set(flat.filter((_, i) => count.get(find(i)) >= 6));
  if (out.size) skipped.floor_tiles = out.size;
  return items.filter((i) => !out.has(i));
}

/**
 * A piece that lies about in numbered parts ("SOFA-X_Component_01" ... "_06", an import that was never grouped): parts of
 * the same family that lie over each other on plan are one piece. Cabinets side by side do not lie over each other.
 */
function joinParts(tree, items, o) {
  const family = (i) => {
    if (i.kind === 'tag' || !i.named || i.own_only) return null;
    const m = fold(i.name).match(/^(.*?[a-z].*?)[\s_#\-.]*\d+$/);
    const stem = m && m[1].replace(/[^a-z0-9]+/g, ' ').trim();
    // "Ghế 1", "Ghế 2" are pieces; "SOFA-X_Component_01" is a part of one
    if (stem && kindOfName(i.name) && !/\b(component|part|mesh|object|obj|group|body|chi tiet)$/.test(stem)) return null;
    return stem && stem.replace(/ /g, '').length >= 6 ? `${stem}|${i.path.slice(0, -1).join('>')}` : null;
  };
  const by = new Map();
  items.forEach((it) => { const f = family(it); if (f) { if (!by.has(f)) by.set(f, []); by.get(f).push(it); } });
  const gone = new Set(), made = [];
  const over = (a, b) => {
    const w = Math.min(a[3], b[3]) - Math.max(a[0], b[0]), d = Math.min(a[4], b[4]) - Math.max(a[1], b[1]);
    return w > 0 && d > 0 ? (w * d) / Math.max(1, Math.min((a[3] - a[0]) * (a[4] - a[1]), (b[3] - b[0]) * (b[4] - b[1]))) : 0;
  };
  for (const list of by.values()) {
    if (list.length < 2 || new Set(list.map((i) => i.def)).size < 2) continue;
    const root = list.map((_, i) => i);
    const find = (i) => { while (root[i] !== i) i = root[i] = root[root[i]]; return i; };
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      if (near(list[i].box, list[j].box, 5) && over(list[i].box, list[j].box) >= 0.25) root[find(i)] = find(j);
    }
    const sets = new Map();
    list.forEach((it, i) => { const r = find(i); if (!sets.has(r)) sets.set(r, []); sets.get(r).push(it); });
    for (const set of sets.values()) {
      if (set.length < 2) continue;
      const box = set.reduce((b, i) => boxJoin(b, i.box), null);
      const size = [box[3] - box[0], box[4] - box[1], box[5] - box[2]].map(Math.round);
      if (Math.max(size[0], size[1]) > o.max_size) continue;
      // one more definition that holds the parts where they stand
      const def = tree.defs.length;
      tree.defs.push({
        name: '', group: true, nf: 0, ne: 0, ob: null, b: box, m: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        kids: set.map((i) => ({ id: i.id, def: i.def, name: i.source_name, tag: i.tag, mat: null, hid: false, t: i.t })),
      });
      set.forEach((i) => gone.add(i));
      made.push({ ...set[0], def, t: ID.slice(), box, size, name: '', named: false, kind: 'parts', parts: set.length, ids: set.map((i) => i.id) });
    }
  }
  return made.length ? [...items.filter((i) => !gone.has(i)), ...made] : items;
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
    if (!lines.has(key)) lines.set(key, []);
    // the same bucket is not enough: far from the origin lines of slightly different directions share one
    const on = (ln) => Math.abs(s[0] * -ln.uy + s[1] * ln.ux - ln.d) <= snap && Math.abs(s[2] * -ln.uy + s[3] * ln.ux - ln.d) <= snap;
    let ln = lines.get(key).find(on);
    if (!ln) lines.get(key).push(ln = { ux, uy, d: s[0] * -uy + s[1] * ux, iv: [] });
    const a = s[0] * ln.ux + s[1] * ln.uy, b = s[2] * ln.ux + s[3] * ln.uy;
    ln.iv.push(a < b ? [a, b] : [b, a]);
  }
  const merged = [];
  for (const ln of [...lines.values()].flat()) {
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

/**
 * The outline of the union of several cut solids. regions: the section segments [x0,y0,x1,y1] of each solid.
 * Walls that touch or overlap become one outline without the lines inside the joint; walls that meet in one corner point
 * only stay two. Returns { loops: closed loops (the solid on the left: outlines counter-clockwise, holes clockwise),
 * loose: segments of sections that do not close (a wall drawn as one face, a mesh with gaps) }.
 */
export function unionOutlines(regions, { snap = 0.75, probe = 1, most = 40000 } = {}) {
  const loops = [], loose = [];
  // points closer than snap are one node
  const X = [], Y = [], grid = new Map();
  const cellKey = (i, j) => i * 67108864 + j;
  const node = (x, y) => {
    const i = Math.floor(x / snap), j = Math.floor(y / snap);
    let best = -1, bd = snap;
    for (let a = i - 1; a <= i + 1; a++) for (let b = j - 1; b <= j + 1; b++) for (const k of grid.get(cellKey(a, b)) ?? []) {
      const d = Math.hypot(X[k] - x, Y[k] - y);
      if (d <= bd) { bd = d; best = k; }
    }
    if (best >= 0) return best;
    X.push(x); Y.push(y);
    const key = cellKey(i, j);
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(X.length - 1);
    return X.length - 1;
  };
  const pair = (a, b) => (a < b ? a * 67108864 + b : b * 67108864 + a);
  // 1. a section is a region when every node of it has an even number of segments
  const solid = [];
  let total = 0;
  for (const segs of regions) {
    const seen = new Set(), edges = [], deg = new Map();
    for (const s of segs) {
      const a = node(s[0], s[1]), b = node(s[2], s[3]);
      if (a === b || seen.has(pair(a, b))) continue;
      seen.add(pair(a, b));
      edges.push([a, b]);
      deg.set(a, (deg.get(a) ?? 0) + 1); deg.set(b, (deg.get(b) ?? 0) + 1);
    }
    if (edges.length < 3 || [...deg.values()].some((n) => n % 2)) { loose.push(...segs); continue; }
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    for (const k of deg.keys()) { box[0] = Math.min(box[0], X[k]); box[1] = Math.min(box[1], Y[k]); box[2] = Math.max(box[2], X[k]); box[3] = Math.max(box[3], Y[k]); }
    solid.push({ edges, box });
    total += edges.length;
  }
  if (!solid.length) return { loops, loose };
  if (total > most) return { loops, loose: regions.flat() };
  // 2. all edges cut where they meet
  const E = solid.flatMap((r) => r.edges);
  const size = 500, cells = new Map();
  const over = (e, f) => {
    const [a, b] = e;
    for (let i = Math.floor((Math.min(X[a], X[b]) - 1) / size); i <= Math.floor((Math.max(X[a], X[b]) + 1) / size); i++) {
      for (let j = Math.floor((Math.min(Y[a], Y[b]) - 1) / size); j <= Math.floor((Math.max(Y[a], Y[b]) + 1) / size); j++) f(cellKey(i, j));
    }
  };
  E.forEach((e, q) => over(e, (k) => { if (!cells.has(k)) cells.set(k, []); cells.get(k).push(q); }));
  const parts = new Map();
  const mark = new Int32Array(E.length).fill(-1);
  E.forEach((e, q) => {
    const [a, b] = e, dx = X[b] - X[a], dy = Y[b] - Y[a], l = Math.hypot(dx, dy);
    const cuts = [[0, a], [l, b]];
    over(e, (k) => {
      for (const o of cells.get(k)) {
        if (o === q || mark[o] === q) continue;
        mark[o] = q;
        const [c, d] = E[o];
        const side = (n) => ((X[n] - X[a]) * -dy + (Y[n] - Y[a]) * dx) / l;
        const along = (n) => ((X[n] - X[a]) * dx + (Y[n] - Y[a]) * dy) / l;
        const sc = side(c), sd = side(d);
        let touch = false;
        for (const [n, s] of [[c, sc], [d, sd]]) {
          if (Math.abs(s) > snap) continue;
          const t = along(n);
          if (t > 0 && t < l) cuts.push([t, n]);
          touch = true;
        }
        if (touch || sc * sd > 0) continue;
        const u = sc / (sc - sd), x = X[c] + u * (X[d] - X[c]), y = Y[c] + u * (Y[d] - Y[c]);
        const t = ((x - X[a]) * dx + (y - Y[a]) * dy) / l;
        if (t > 0 && t < l) cuts.push([t, node(x, y)]);
      }
    });
    cuts.sort((p, r) => p[0] - r[0]);
    for (let i = 1; i < cuts.length; i++) {
      const m = cuts[i - 1][1], n = cuts[i][1];
      if (m !== n) parts.set(pair(m, n), [m, n]);
    }
  });
  // 3. what stays has the solid on one side only
  const inside = (x, y) => solid.some(({ edges, box }) => {
    if (x < box[0] || x > box[2] || y < box[1] || y > box[3]) return false;
    let odd = false;
    for (const [a, b] of edges) if ((Y[a] > y) !== (Y[b] > y) && x < X[a] + ((y - Y[a]) / (Y[b] - Y[a])) * (X[b] - X[a])) odd = !odd;
    return odd;
  });
  const next = new Map();
  let count = 0;
  for (const [a, b] of parts.values()) {
    const dx = X[b] - X[a], dy = Y[b] - Y[a], l = Math.hypot(dx, dy);
    const mx = (X[a] + X[b]) / 2, my = (Y[a] + Y[b]) / 2, nx = (-dy / l) * probe, ny = (dx / l) * probe;
    const left = inside(mx + nx, my + ny), right = inside(mx - nx, my - ny);
    if (left === right) continue;
    const [from, to] = left ? [a, b] : [b, a];
    if (!next.has(from)) next.set(from, []);
    next.get(from).push({ from, to, used: false });
    count++;
  }
  // 4. walk with the solid on the left; where several outlines meet, keep to the same solid
  for (const out of next.values()) for (const first of out) {
    if (first.used) continue;
    const pts = [];
    let e = first, closed = false;
    for (let i = 0; i <= count; i++) {
      e.used = true;
      pts.push([X[e.from], Y[e.from]]);
      const back = Math.atan2(Y[e.from] - Y[e.to], X[e.from] - X[e.to]);
      let best = null, turn = Infinity;
      for (const f of next.get(e.to) ?? []) {
        if (f.used && f !== first) continue;
        let t = back - Math.atan2(Y[f.to] - Y[f.from], X[f.to] - X[f.from]);
        while (t <= 1e-9) t += 2 * Math.PI;
        if (t < turn) { turn = t; best = f; }
      }
      if (best === first) { closed = true; break; }
      if (!best) { pts.push([X[e.to], Y[e.to]]); break; }
      e = best;
    }
    // the points where a triangle or another wall cut a straight side
    const flat = (i) => {
      const a = pts[(i + pts.length - 1) % pts.length], b = pts[i], c = pts[(i + 1) % pts.length];
      const l = Math.hypot(c[0] - a[0], c[1] - a[1]);
      return l > 0 && Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / l < 0.02;
    };
    if (closed) for (let i = pts.length - 1; i >= 0 && pts.length > 3; i--) if (i < pts.length && flat(i)) pts.splice(i, 1);
    if (closed && pts.length > 2) loops.push(pts);
    else for (let i = 1; i < pts.length; i++) loose.push([...pts[i - 1], ...pts[i]]);
  }
  return { loops, loose };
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
  return { outlines: outlines.map(({ points }) => ({ points, closed: true })), lines, cuts, box: [x0, y0, x1, y1], z: [zmin, zmax], cut: cutZ, cell, notes, map: options.keep_map ? { W, Hh, ox, oy, cell, H } : undefined };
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

// pieces of different families are never drawn as one symbol; a counter, a panel, a thing on a desk can be either
const FAMILY = Object.fromEntries(Object.entries({
  seat: ['chair', 'armchair', 'stool', 'bar_stool', 'sofa'], table: ['table', 'coffee_table', 'side_table', 'bar_table', 'workstation', 'table_top'],
  storage: ['cabinet', 'tall_cabinet', 'wall_cabinet', 'pedestal', 'shelf'], bed: ['bed'], plant: ['plant'], rug: ['rug'], lamp: ['lamp'],
}).flatMap(([family, kinds]) => kinds.map((k) => [k, family])));

// ---------------------------------------------------------------- the whole job
/** findCeiling, with the meshes of the few things whose name can mean a strip of light as well as a ceiling. */
export async function lookUp(tree, fetch, options, geos = {}) {
  const widths = new Map(), hidden = !!options.include_hidden;
  let found = findCeiling(tree, options, widths);
  // (what a board holds can ask again)
  for (let turn = 0; turn < 5 && found.ask.length; turn++) {
    for (const { def, t } of found.ask) {
      if (widths.has(def)) continue;
      const need = new Set();
      collectDefs(tree, def, hidden, need);
      const miss = [...need].filter((i) => !(i in geos) && tree.defs[i].nf + tree.defs[i].ne > 0);
      if (miss.reduce((s, i) => s + tree.defs[i].nf, 0) > 200000) { widths.set(def, 0); continue; }
      if (miss.length) Object.assign(geos, await fetch(miss));
      widths.set(def, stripWidth(gather(tree, geos, def, t, hidden)));
    }
    found = findCeiling(tree, options, widths);
  }
  return found;
}
/**
 * tree: the result of plan_tree; fetch(defIndexes) -> { index: geo } reads the meshes (called for the definitions of one
 * representative piece per symbol, and of the pieces whose shape has to be compared).
 * options.look (degrees): elevation symbols, seen along that direction. options.building: also the walls and doors.
 * options.ceiling: the lights and other things on the ceiling instead of the furniture, seen from below, and the ceiling itself.
 * Returns { symbols, instances, unnamed, building, ceiling, skipped, holders, notes }.
 */
export async function planSymbols(tree, fetch, options = {}) {
  const above = !!options.ceiling;
  const geos = {};
  const found = above ? await lookUp(tree, fetch, options, geos) : findItems(tree, options);
  if (above) {
    if (options.building) found.building = findItems(tree, { z_from: options.z_from, cut_height: options.cut_height, include_hidden: options.include_hidden }).building;
  } else if (options.building && (options.names?.length || options.tags?.length)) {
    // names and tags choose the pieces; what the walls are does not depend on them
    const ids = new Set(found.items.map((i) => i.id));
    found.building = findItems(tree, { ...options, names: undefined, tags: undefined }).building.filter((p) => !ids.has(p.id));
  }
  const o = found.options;
  const hidden = !!o.include_hidden;
  const layers = { ...LAYERS, ...(options.layers ?? {}) };
  const labels = { ...(options.labels ?? {}) };
  // elevation: the same work on the pieces turned so that the viewer looks down on them
  let origin;
  if (Number.isFinite(options.look)) {
    origin = options.origin?.slice(0, 2);
    if (!origin) {
      const { right } = lookAlong(options.look);
      const along = (b) => [0, 1, 2, 3].map((i) => b[i & 1 ? 3 : 0] * right[0] + b[i & 2 ? 4 : 1] * right[1]);
      const left = found.items.length ? Math.min(...found.items.map((i) => Math.min(...along(i.box)))) : 0;
      origin = [Math.round(left * right[0]), Math.round(left * right[1])];
    }
  }
  const view = origin ? lookAlong(options.look, origin, o.z_from) : null;
  const notes = [];
  const cutWorld = options.cut === false || view || above ? null : o.z_from + o.cut_height;
  const stats = [];

  // 1. pieces that are the same definition in the same shape
  const groups = new Map();
  for (const it of found.items) {
    const ps = pose(view ? mul(view.V, it.t) : it.t);
    const cutLocal = cutWorld !== null && it.box[5] > cutWorld + 1 && it.box[2] < cutWorld - 1 ? Math.round(cutWorld - ps.o[2]) : null;
    const fit = above ? fitting(it, o.codes) : null;
    const key = `${it.def}${it.own_only ? 'o' : ''}|${keyR(ps.R)}|${cutLocal ?? ''}|${fit ? `${fit.kind}|${fit.tag}` : ''}`;
    if (!groups.has(key)) groups.set(key, { def: it.def, own: !!it.own_only, R: ps.R, cutLocal, fit, members: [] });
    groups.get(key).members.push({ it, ps, q: null });
  }
  let list = [...groups.values()];
  const ownStats = (d) => ({ m: d.m && d.m.length === 10 ? d.m : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], nf: d.nf, ne: d.ne });
  for (const g of list) g.inv = invariants(g.own ? ownStats(tree.defs[g.def]) : subtreeStats(tree, g.def, stats, hidden), g.R);

  // 2. meshes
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
        if (done[j] || (a.def === b.def && a.own === b.own && !above) || !sameInv(a.inv, b.inv) || !sameFitting(a.fit, b.fit)) continue;
        if ((a.cutLocal === null) !== (b.cutLocal === null)) continue;
        if (!(await load(a)) || !(await load(b))) continue;
        ma = ma ?? meshOf(a);
        const mb = meshOf(b);
        const q = matchPose(ma.pts, mb.pts, a.inv, b.inv);
        if (!q) continue;
        if (a.cutLocal !== null && Math.abs(b.cutLocal - q.d[2] - a.cutLocal) > 2) continue;
        for (const m of b.members) a.members.push({ ...m, q });
        joinFitting(a.fit, b.fit);
        done[j] = 1;
      }
    }
    list = keep;
  }

  // 4. one symbol per group
  const trim = !!view && options.trim_hidden !== false;
  list.sort((a, b) => b.members.length - a.members.length);
  const drawn = [];
  for (const g of list) {
    const first = g.members[0].it;
    let sym;
    const rectangle = (why) => {
      const d = tree.defs[g.def];
      const b = boxOf(g.own ? d.ob : d.b, [...g.R, 0, 0, 0]);
      return { outlines: [{ points: [[b[0], b[1]], [b[3], b[1]], [b[3], b[4]], [b[0], b[4]]], closed: true }], lines: [], cuts: [], box: [b[0], b[1], b[3], b[4]], z: [b[2], b[5]], notes: [why] };
    };
    const whole = await load(g);
    if (whole) {
      try {
        sym = buildSymbol(above ? upsideDown(meshOf(g)) : meshOf(g), { detail: options.detail, max_lines: options.max_lines, cutZ: g.cutLocal ?? undefined, merge_gap: options.merge_gap, keep_map: trim });
        if (sym.map) sym.map = keepDepth(sym.map, sym.z[1]);
      } catch (e) {
        sym = rectangle(`could not be drawn (${e.message}): its bounding rectangle is used`);
      }
    } else sym = rectangle('too many faces to read: drawn as its bounding rectangle (raise max_faces)');
    if (above && whole && sym.cell) sym.z = [-sym.z[1], -sym.z[0]];
    if (!sym.outlines.length && !sym.lines.length && !sym.cuts.length) { notes.push(`"${first.name || first.source_name || first.id}" has nothing to draw: left out`); continue; }
    const cx = Math.round((sym.box[0] + sym.box[2]) / 2), cy = Math.round((sym.box[1] + sym.box[3]) / 2);
    const names = new Map();
    for (const m of g.members) if (m.it.named) names.set(m.it.name, (names.get(m.it.name) ?? 0) + 1);
    const code = first.code && o.codes.includes(first.code) ? first.code : null;
    // what most of the pieces are called; else what their item tag says. What the user calls it comes after the merging (6)
    const given = [...new Set(g.members.flatMap((m) => [m.it.id, ...(m.it.ids ?? [])]).map((id) => labels[String(id)]).filter(Boolean))];
    const label = [...names.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? (code && first.tag ? first.tag : '');
    drawn.push({
      g, first, sym, cx, cy, code, label: label && !junkName(label) ? label : '', given, whole, borrowed: 0,
      size: [Math.round(sym.box[2] - sym.box[0]), Math.round(sym.box[3] - sym.box[1]), Math.round(sym.z[1] - sym.z[0])],
    });
  }

  // what a piece without a name probably is
  const guessOf = (r) => {
    if (r.guess === undefined) {
      const up = pose(r.first.t);
      const kind = above && (ceilingKindOfName(r.first.tag) ?? ceilingKindOfName(r.first.name));
      if (above) r.guess = kind ? { kind, by: 'name' } : (ceilingKindOfSize(r.size, r.code) ? { kind: ceilingKindOfSize(r.size, r.code), by: 'shape' } : null);
      else r.guess = r.whole ? guessPiece(partNames(tree, r.first, hidden), gather(tree, geos, r.g.def, [...up.R, 0, 0, 0], hidden, r.g.own), r.first.box[2] - o.z_from) ?? null : null;
    }
    return r.guess;
  };
  const familyOf = (r) => (r.family ??= above ? kindAbove(r) ?? 'any' : FAMILY[kindOfName(r.label) ?? guessOf(r)?.kind] ?? 'any');

  // (a name that says nothing about lamps is no reason to take the thing for one because of its size)
  const kindAbove = (r) => (CEILING_NAMES[r.g.fit.kind] ? r.g.fit.kind : null) ?? ceilingKindOfName(r.label) ?? (r.label && r.code !== 'LT' && guessOf(r)?.by === 'shape' ? null : guessOf(r)?.kind) ?? null;

  // 5. symbols that differ by a few points only: the same piece, remodelled or exploded once; one block is enough
  const tolerance = options.similar ?? 5;
  if (tolerance > 0) {
    let joined = 0;
    for (let i = 0; i < drawn.length; i++) {
      const a = drawn[i];
      if (!a) continue;
      for (let j = i + 1; j < drawn.length; j++) {
        const b = drawn[j];
        if (!b || a.code !== b.code || (a.label && b.label && fold(a.label) !== fold(b.label)) || !sameFitting(a.g.fit, b.g.fit)) continue;
        if (a.given.length && b.given.length && a.given[0] !== b.given[0]) continue;
        if (Math.abs(a.size[2] - b.size[2]) > tolerance || (a.sym.cuts.length > 0) !== (b.sym.cuts.length > 0)) continue;
        const q = sameDrawing(a, b, Math.max(tolerance, 0.008 * Math.max(a.size[0], a.size[1])), !!view);
        if (!q) continue;
        // a cabinet and a table of one size look alike from above
        const [fa, fb] = [familyOf(a), familyOf(b)];
        if (fa !== fb && fa !== 'any' && fb !== 'any') continue;
        const [na, nb] = [a.g.members.length, b.g.members.length];
        for (const m of b.g.members) a.g.members.push({ ...m, near: { q, of: b } });
        joinFitting(a.g.fit, b.g.fit);
        if (fa === 'any') a.family = fb;
        a.similar = (a.similar ?? 0) + nb;
        if (!a.given.length) a.given = b.given;
        if (a.label && !b.label) a.borrowed += nb;
        else if (b.label && !a.label) { a.label = b.label; a.borrowed = na; } else a.borrowed += b.borrowed;
        joined += b.g.members.length;
        drawn[j] = null;
      }
    }
    if (joined) notes.push(`${joined} pieces differ from another one by a few mm (${tolerance} mm, or 0.8% of the size) and share its symbol (similar=0 keeps them apart)`);
  }

  // 6. names, inserts
  let symbols = [], instances = [], hiddenPieces;
  const unnamed = [], shapes = new Map();
  const vi = options.language === 'vi';
  const suffix = view ? `_E${view.key}` : '';
  let serial = 0;
  const rows = drawn.filter(Boolean).sort((a, b) => b.g.members.length - a.g.members.length);
  const unique = (base, taken) => { let n = base; for (let k = 2; taken.has(n); k++) n = `${base.slice(0, 31 - `_${k}`.length)}_${k}`; taken.add(n); return n; };
  const blockName = (r, text) => `${asciiName(`${r.code && !fold(text).startsWith(fold(r.code)) ? `${r.code}_` : ''}${text}`, 26 - suffix.length) || `${r.code ?? 'ITEM'}_${++serial}`}${suffix}`;
  // first the names without any label: the user may name a symbol by the name it had in the last answer
  const before = new Set();
  for (const r of rows) {
    const { first, code } = r;
    // the sizes of the piece itself, width x depth x height, also when it is seen from the side
    const size = r.own = view ? sizeOnPlan(tree, first) : r.size;
    r.tall = !above && ((size[2] >= 1800 && Math.max(size[0], size[1]) >= 500) || first.kind === 'long');
    const by = `${size[0]}X${size[1]}X${size[2]}`;
    // the name without a guess: it depends on the size only, so a drawing made earlier can be matched by it
    r.neutral = asciiName(`${code ?? (r.tall ? 'JOIN' : 'ITEM')}_${by}`, 26) + suffix;
    r.shown = !r.label && options.guess !== false ? guessOf(r) : null;
    const what = r.shown ? `${code ? `${code}_` : ''}${(above ? CEILING_NAMES : PIECE_NAMES)[r.shown.kind][vi ? 'vi' : 'en']}` : code ?? (r.tall ? 'JOIN' : 'ITEM');
    r.was = unique(r.label ? blockName(r, r.label) : `${asciiName(`${what}_${by}`, 26)}${suffix}`, before);
  }
  // (a label for the trimmed copy of a symbol, NAME_T1, is one for the symbol)
  for (const k of Object.keys(labels)) {
    const base = trim && !before.has(k) ? k.match(/^(.+)_T\d+$/)?.[1] : null;
    const full = base && (before.has(base) ? base : k.length === 31 ? [...before].find((n) => n.startsWith(base)) : null);
    if (full) { labels[full] ??= labels[k]; delete labels[k]; }
  }
  // then the labels: a symbol without one keeps its name whatever the others are called
  for (const r of rows) r.call = r.given[0] ?? labels[r.was];
  const taken = new Set(rows.filter((r) => !r.call).map((r) => r.was));
  const known = new Set([...before, ...rows.flatMap((r) => r.g.members.flatMap((m) => [String(m.it.id), ...(m.it.ids ?? []).map(String)]))]);
  const unused = Object.keys(labels).filter((k) => !known.has(k));
  if (unused.length) notes.push(`labels not used, no piece has this id and no symbol this name: ${unused.slice(0, 10).join(', ')}${unused.length > 10 ? ` and ${unused.length - 10} more` : ''}`);
  for (const r of rows) {
    if (r.given.length > 1) notes.push(`the pieces of ${r.was} are one symbol but got several labels (${r.given.slice(0, 4).join(', ')}): the first one is used`);
  }
  for (const r of rows) {
    const { g, first, sym, cx, cy, code, own: size, tall, neutral } = r;
    const label = r.call || r.label;
    const guess = label ? null : r.shown;
    const name = r.call ? unique(blockName(r, r.call), taken) : r.was;
    if (r.borrowed && !r.call) notes.push(`${r.borrowed} pieces without a name are drawn and named like "${label}" because they look the same (${name})`);
    const shift = (l, layer) => ({ type: 'polyline', points: l.points.map((p) => [Math.round((p[0] - cx) * 10) / 10, Math.round((p[1] - cy) * 10) / 10]), closed: !!l.closed, layer });
    const entities = [...sym.outlines.map((l) => shift(l, '0')), ...sym.lines.map((l) => shift(l, '0')), ...sym.cuts.map((l) => shift(l, layers.cut))];
    const kind = above ? kindAbove(r) : undefined;
    const layer = above ? ceilingLayer(kind, code, options.layers) : layers[code] ?? (tall ? layers.tall : layers.loose);
    symbols.push({
      name, label: label || null, kind: kind ?? undefined, guess: label ? undefined : guess?.kind, neutral_name: !label && guess ? neutral : undefined, count: g.members.length, size, base: [0, 0], layer, tag: first.tag, cut_at: g.cutLocal !== null && sym.cut != null ? Math.round(sym.cut - sym.z[0]) : null,
      outlines: sym.outlines.length, lines: sym.lines.length, cuts: sym.cuts.length, points: entities.reduce((n, e) => n + e.points.length, 0), similar: r.similar,
      notes: sym.notes.length ? sym.notes : undefined, entities,
    });
    if (trim) shapes.set(name, { clear: seeThrough(r.label || first.tag), map: sym.map ? { ...sym.map, ox: sym.map.ox - cx, oy: sym.map.oy - cy } : null, thick: r.size[2] });
    for (const m of g.members) {
      // world = o + Rot(rot) M(mirror) (Q s),  Q s = Rot(q.rot) M(q.mirror) s + d
      const c0 = Math.cos(m.ps.rot), s0 = Math.sin(m.ps.rot);
      let rot = m.ps.rot, mir = m.ps.mirror, off = [0, 0, 0];
      if (m.q) { off = m.q.d; rot = m.ps.rot + m.ps.mirror * m.q.rot; mir = m.ps.mirror * m.q.mirror; }
      const own = m.near?.of ?? r; // the drawing this piece had before it was joined: its base point is where the piece stands
      const c = Math.cos(rot), si = Math.sin(rot);
      const ax = m.ps.o[0] + c0 * off[0] - s0 * m.ps.mirror * off[1] + c * own.cx - si * mir * own.cy;
      const ay = m.ps.o[1] + s0 * off[0] + c0 * m.ps.mirror * off[1] + si * own.cx + c * mir * own.cy;
      if (m.near) { rot += mir * m.near.q.rot; mir *= m.near.q.mirror; }
      let deg = ((rot * DEG) % 360 + 360) % 360;
      deg = Math.round(deg * 1000) / 1000;
      if (deg === 360) deg = 0;
      const inst = {
        symbol: name, at: [Math.round(ax * 10) / 10, Math.round(ay * 10) / 10], rotation: deg, scale: [1, mir], mirror: mir < 0,
        z: view ? Math.round(m.it.box[2]) : Math.round(m.ps.o[2] + off[2] + own.sym.z[0]), layer: !above && layers[m.it.code] && o.codes.includes(m.it.code) ? layers[m.it.code] : layer,
        tag: m.it.tag, size, id: m.it.id, source_name: m.it.source_name, path: m.it.path.filter(Boolean).join(' > '), found_by: m.it.kind,
      };
      if (view) { inst.depth = Math.round(view.depth(m.it.box)); inst.seen = [r.size[0], r.size[1]]; }
      else if (m.ps.tilted) inst.tilted = true;
      if (m.it.ids) inst.parts = m.it.ids;
      if (m.near) inst.similar = true;
      instances.push(inst);
      // a lamp as large as a tray (a loop of LED strip): where its outlines really run
      if (above && Math.max(size[0], size[1]) > 1500) m.it.loops = entities.slice(0, sym.outlines.length).filter((e) => e.closed).map((e) => e.points.map(([x, y]) => { const w = (inst.rotation * Math.PI) / 180, v = y * inst.scale[1]; return [inst.at[0] + Math.cos(w) * x - Math.sin(w) * v, inst.at[1] + Math.sin(w) * x + Math.cos(w) * v]; }));
    }
    if (!label) unnamed.push({ symbol: name, count: g.members.length, size, guess: guess ? guess.kind : null, guess_by: guess?.by, tag: first.tag, ids: g.members.slice(0, 5).map((m) => m.it.id), path: first.path.filter(Boolean).join(' > ') || null });
  }
  // an elevation is drawn from the back to the front
  if (view) instances.sort((a, b) => b.depth - a.depth);
  if (trim && instances.length > 1) {
    const t = trimHidden(symbols, instances, shapes);
    ({ symbols, instances } = t);
    for (const u of unnamed) if (!symbols.some((s) => s.name === u.symbol)) u.symbol = symbols.find((s) => s.of === u.symbol)?.name ?? u.symbol;
    if (t.trimmed) notes.push(`${t.trimmed} pieces are partly hidden by others: their blocks (NAME_T1, ...) hold only the lines in sight (trim_hidden=false draws every piece whole)`);
    if (t.hidden.length) { hiddenPieces = t.hidden; notes.push(`${t.hidden.length} pieces are wholly hidden by others and not drawn (hidden_pieces)`); }
  }

  // 7. walls, doors, glass
  let building;
  let ceiling;
  if (above) {
    ceiling = await drawCeiling(tree, found, load, geos, { layers: options.layers, hidden, items: found.items });
    notes.push(...ceiling.notes);
    delete ceiling.notes;
    if (found.opened.length) notes.push(`${found.opened.length} groups on a light or equipment tag hold several pieces, drawn one by one here; interior_takeoff counts such a group as one: tag the pieces, not the group`);
    if (found.skipped.low) notes.push('skipped.low: things without a name or a tag that hang lower than 2 m (pendant lamps? wall cabinets?). Name them, tag them LT, or pass their ids in entity_ids with items=as_given');
    if (found.skipped.above && found.skipped.above >= found.items.length) notes.push(`${found.skipped.above} things lie above the floor of the next storey, or more than ${o.z_top} mm above z_from = ${o.z_from}: if they belong to this ceiling, give z_top (the height of the storey)`);
  }
  if (options.building && !view) building = await planBuilding(tree, found.building, load, geos, { cutZ: o.z_from + (o.cut_height ?? DEFAULTS.cut_height), z_from: o.z_from, hidden, layers, within: o.within });
  if (read) notes.push(`${read} faces read`);
  if (tree.loose_faces && !building && !above) notes.push(`${tree.loose_faces} faces lie outside any group or component: they are not pieces`);
  if (!above && found.skipped.above && found.skipped.above >= found.items.length) notes.push(`${found.skipped.above} things start more than ${o.z_top} mm above z_from = ${o.z_from}: if the floor is not at that level, give z_from`);
  return { symbols, instances, hidden_pieces: hiddenPieces, unnamed, building, ceiling, origin, skipped: found.skipped, holders: found.holders, notes, cut_height: cutWorld === null ? null : o.cut_height };
}

/** What a thing on the ceiling is, and its tag: things that differ in one of them never share a block, whatever they look like. */
function fitting(it, codes) {
  const coded = it.code && codes.includes(it.code);
  const byName = ceilingKindOfName(it.name), byTag = ceilingKindOfName(it.tag);
  return { kind: (byName === 'light' ? byTag ?? byName : byName ?? byTag) ?? (coded ? it.code : ''), tag: coded ? it.tag ?? '' : '' };
}
const sameFitting = (a, b) => !a || !b || ((a.kind === b.kind || !a.kind || !b.kind) && (a.tag === b.tag || !a.tag || !b.tag));
const joinFitting = (a, b) => { if (a && b) { a.kind ||= b.kind; a.tag ||= b.tag; } };
/** Glass screens hide nothing in an elevation; a cabinet with a glass front has a back, "vách tấm" is a board and "vách tắm" a shower screen. */
function seeThrough(name) {
  if (!name) return false;
  const t = ` ${String(name).normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  return (wordKind(name) === 'glass' && !kindOfName(name)) || / (vách|cabin|buồng) tắm | (vach|buong) tam kinh | cabin tam | tắm đứng /.test(t)
    || (/ shower /.test(t) && / (screen|screens|glass|cabin|cubicle|enclosure|door|doors|panel|partition|stall|box) /.test(t));
}

/** width x depth x height of a piece in its own axes, for the name of a symbol seen from the side. */
function sizeOnPlan(tree, it) {
  const d = tree.defs[it.def], b = boxOf(it.own_only ? d.ob : d.b, [...pose(it.t).R, 0, 0, 0]);
  return [b[3] - b[0], b[4] - b[1], b[5] - b[2]].map(Math.round);
}

/** The names found in a piece, the largest parts first, each with the share of the plan of the piece it covers. */
function partNames(tree, it, hidden) {
  const area = (b) => Math.max(1, b[3] - b[0]) * Math.max(1, b[4] - b[1]);
  const all = area(it.box);
  const out = [];
  if (it.source_name) out.push({ name: it.source_name, share: 1 });
  let left = 400;
  (function walk(i, t, depth) {
    for (const k of tree.defs[i].kids) {
      if ((k.hid && !hidden) || left-- <= 0) continue;
      const d = tree.defs[k.def];
      if (!d?.b) continue;
      const kt = mul(t, k.t);
      const share = Math.min(1, area(boxOf(d.b, kt)) / all);
      for (const n of [k.name, d.group ? '' : d.name]) if (n) out.push({ name: n, share });
      if (depth < 4) walk(k.def, kt, depth + 1);
    }
  })(it.def, it.t, 0);
  return out.sort((a, b) => b.share - a.share);
}

// ---------------------------------------------------------------- nearly the same drawing
/** Points along the lines, one every `step`, and the segments themselves in a grid, for the distance of one to the other. */
function strokes(lines, cx, cy, step) {
  const pts = [], cells = new Map(), size = 60;
  const cell = (i, j) => i * 67108864 + j;
  const segs = [];
  for (const l of lines) {
    const n = l.points.length;
    for (let i = 0; i < (l.closed ? n : n - 1); i++) {
      const a = l.points[i], b = l.points[(i + 1) % n];
      const ax = a[0] - cx, ay = a[1] - cy, bx = b[0] - cx, by = b[1] - cy;
      const len = Math.hypot(bx - ax, by - ay), m = Math.max(1, Math.ceil(len / step));
      for (let q = 0; q < m; q++) pts.push([ax + ((bx - ax) * (q + 0.5)) / m, ay + ((by - ay) * (q + 0.5)) / m]);
      const id = segs.push([ax, ay, bx, by]) - 1;
      const w = Math.max(1, Math.ceil(len / size));
      let last = null;
      for (let q = 0; q <= w; q++) {
        const k = cell(Math.floor((ax + ((bx - ax) * q) / w) / size), Math.floor((ay + ((by - ay) * q) / w) / size));
        if (k === last) continue;
        last = k;
        if (!cells.has(k)) cells.set(k, []);
        cells.get(k).push(id);
      }
    }
  }
  const near = (x, y, tol) => {
    const i = Math.floor(x / size), j = Math.floor(y / size);
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) for (const id of cells.get(cell(i + di, j + dj)) ?? []) {
      const [ax, ay, bx, by] = segs[id];
      const dx = bx - ax, dy = by - ay, u = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1e-9)));
      if (Math.hypot(x - ax - u * dx, y - ay - u * dy) <= tol) return true;
    }
    return false;
  };
  return { pts, near };
}
/**
 * The turn (and mirror) that lays drawing a over drawing b within `tol` mm, about their base points, or null:
 * b = Rot(rot) M(mirror) a. All of the lines have to fit; when the shortest ones were left out
 * of both (max_lines), most of them.
 * upright: elevations are not turned, only mirrored.
 */
function sameDrawing(a, b, tol, upright = false) {
  const [aw, ad] = a.size, [bw, bd] = b.size;
  const turns = [];
  if (Math.abs(aw - bw) <= tol && Math.abs(ad - bd) <= tol) turns.push(...(upright ? [0] : [0, 2]));
  if (!upright && Math.abs(aw - bd) <= tol && Math.abs(ad - bw) <= tol) turns.push(1, 3);
  if (!turns.length) return null;
  const step = Math.max(6, Math.max(aw, ad) / 80);
  const own = (r) => (r.strokes ??= { edge: strokes([...r.sym.outlines, ...r.sym.cuts], r.cx, r.cy, step), inner: strokes(r.sym.lines, r.cx, r.cy, step) });
  const A = own(a), B = own(b);
  const lost = (from, to, f, most, t) => {
    let miss = 0;
    for (const p of from.pts) { const [x, y] = f(p); if (!to.near(x, y, t) && ++miss > most) return true; }
    return false;
  };
  const short = (r) => r.sym.notes.some((n) => /short detail lines/.test(n));
  const loose = short(a) && short(b) ? 0.15 : 0.02;
  for (const mirror of [1, -1]) for (const q of turns) {
    const c = [1, 0, -1, 0][q], s = [0, 1, 0, -1][q];
    const fwd = ([x, y]) => [c * x - s * mirror * y, s * x + c * mirror * y];
    const back = ([x, y]) => [c * x + s * y, mirror * (-s * x + c * y)];
    if (lost(A.inner, B.inner, fwd, loose * (A.edge.pts.length + A.inner.pts.length), tol) || lost(B.inner, A.inner, back, loose * (B.edge.pts.length + B.inner.pts.length), tol)) continue;
    if (lost(A.edge, B.edge, fwd, 0.01 * A.edge.pts.length, tol) || lost(B.edge, A.edge, back, 0.01 * B.edge.pts.length, tol)) continue;
    return { rot: (q * Math.PI) / 2, mirror };
  }
  return null;
}

// ---------------------------------------------------------------- looking at the pieces from the side
/** Looking along `angle` (degrees from +X, counter-clockwise): x to the right, y up, z towards the viewer. */
export function lookAlong(angle, origin = [0, 0], floor = 0) {
  const a = angle / DEG;
  const L = [Math.cos(a), Math.sin(a)].map((v) => (Math.abs(v) < 1e-12 ? 0 : v));
  const right = [L[1], -L[0]];
  const V = [right[0], 0, -L[0], right[1], 0, -L[1], 0, 1, 0, -(origin[0] * right[0] + origin[1] * right[1]), -floor, 0];
  const deg = ((Math.round(angle) % 360) + 360) % 360;
  return {
    V, right, key: { 0: 'E', 90: 'N', 180: 'W', 270: 'S' }[deg] ?? String(deg),
    // how far from the viewer the near side of a box is
    depth: (b) => Math.min(...[0, 1, 2, 3].map((i) => b[i & 1 ? 3 : 0] * L[0] + b[i & 2 ? 4 : 1] * L[1])),
  };
}

/** The smallest rectangle around points of the plan: { c, w, d, rot } with w >= d and rot (degrees, 0-180) the way w runs. */
function smallestRect(points) {
  const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list) => {
    const out = [];
    for (const q of list) {
      while (out.length > 1) {
        const [a, b] = [out[out.length - 2], out[out.length - 1]];
        if ((b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]) > 1e-6) break;
        out.pop();
      }
      out.push(q);
    }
    return out.slice(0, -1);
  };
  const hull = [...half(p), ...half(p.reverse())];
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length], l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l < 1) continue;
    const ux = (b[0] - a[0]) / l, uy = (b[1] - a[1]) / l;
    let s0 = Infinity, s1 = -Infinity, t0 = Infinity, t1 = -Infinity;
    for (const q of hull) { const s = q[0] * ux + q[1] * uy, t = q[1] * ux - q[0] * uy; s0 = Math.min(s0, s); s1 = Math.max(s1, s); t0 = Math.min(t0, t); t1 = Math.max(t1, t); }
    const area = (s1 - s0) * (t1 - t0);
    if (best && area > best.area * (1 - 1e-6)) continue;
    const s = (s0 + s1) / 2, t = (t0 + t1) / 2, along = s1 - s0 >= t1 - t0;
    let rot = Math.round((Math.atan2(uy, ux) * DEG + (along ? 0 : 90)) * 100) / 100;
    rot = ((rot % 180) + 180) % 180;
    best = { area, c: [s * ux - t * uy, s * uy + t * ux], w: Math.max(s1 - s0, t1 - t0), d: Math.min(s1 - s0, t1 - t0), rot: Math.round(rot * 100) / 100 };
  }
  return best;
}

// ---------------------------------------------------------------- walls, doors and glass, cut at the height of the plan
/**
 * The building around the pieces: what a horizontal cut at cutZ goes through, as polylines on wall / column / door / glass /
 * stair layers in model coordinates, and the doors with their place, width and direction.
 */
export async function planBuilding(tree, parts, load, geos, o) {
  const { cutZ, hidden } = o;
  const layers = { wall: 'A-WALL', column: 'S-COLS', door: 'A-DOOR', glass: 'A-GLAZ', stair: 'A-FLOR-STRS', curtain: 'A-FURN', ...Object.fromEntries(Object.entries(o.layers ?? {}).filter(([k]) => ['wall', 'column', 'door', 'glass', 'stair', 'curtain'].includes(k))) };
  const segs = { wall: [], column: [], door: [], glass: [], stair: [], curtain: [] };
  const cutSolids = { wall: [], column: [] }; // the segments of each solid by itself
  const openings = [];
  let unread = 0;
  const list = parts.slice();
  if (tree.top && tree.top.ob) {
    const def = tree.defs.length;
    tree.defs.push({ ref: 0, name: '', group: true, kids: [], ...tree.top, b: tree.top.ob });
    list.push({ id: null, def, t: ID, name: '', tag: null, code: null, box: tree.top.ob, own_only: true });
  }
  const inside = (b) => !o.within || (b[0] <= Math.max(o.within[0], o.within[2]) && b[3] >= Math.min(o.within[0], o.within[2]) && b[1] <= Math.max(o.within[1], o.within[3]) && b[4] >= Math.min(o.within[1], o.within[3]));
  const crosses = (b) => b && b[2] < cutZ - 1 && b[5] > cutZ + 1 && inside(b);
  const section = (def, t, kind) => {
    const m = gather(tree, geos, def, t, hidden, true);
    const into = cutSolids[kind] ? [] : segs[kind];
    if (cutSolids[kind]) cutSolids[kind].push(into);
    for (let q = 0; q < m.tris.length; q += 3) {
      const hit = [];
      for (let i = 0; i < 3; i++) {
        const a = m.tris[q + i] * 3, b = m.tris[q + ((i + 1) % 3)] * 3;
        const za = m.pts[a + 2] - cutZ - 0.01, zb = m.pts[b + 2] - cutZ - 0.01;
        if (za * zb < 0) { const u = za / (za - zb); hit.push(m.pts[a] + u * (m.pts[b] - m.pts[a]), m.pts[a + 1] + u * (m.pts[b + 1] - m.pts[a + 1])); }
      }
      if (hit.length === 4) into.push(hit);
    }
  };
  // the size of a door on the plan: the smallest rectangle around it, at whatever angle it stands or was drawn
  const door = (i, t) => {
    const box = boxOf(tree.defs[i].b, t), h = box[5] - box[2];
    if (h < 1700 || h > 4200 || Math.max(box[3] - box[0], box[4] - box[1]) < 300 || Math.hypot(box[3] - box[0], box[4] - box[1]) > 4500) return null;
    const m = gather(tree, geos, i, t, hidden, false);
    const plan = [];
    for (const q of m.tris) plan.push([m.pts[q * 3], m.pts[q * 3 + 1]]);
    const r = smallestRect(plan);
    if (!r || r.w < 450 || r.w > 2600 || r.d > 450) return null;
    return { at: [Math.round(r.c[0] * 10) / 10, Math.round(r.c[1] * 10) / 10], rotation: r.rot, width: Math.round(r.w), thickness: Math.round(r.d), height: Math.round(h) };
  };
  for (const p of list) {
    if (!crosses(p.box)) continue;
    if (!(await load({ def: p.def, own: !!p.own_only }))) { unread++; continue; }
    (function walk(i, t, name, tag, code, kind, inDoor, depth, own, id) {
      const d = tree.defs[i];
      if (!d?.b || depth > 40 || !crosses(boxOf(own ? d.ob : d.b, t))) return;
      kind = buildingKind(name, tag, code) ?? kind;
      if (kind === 'flat' || kind === 'reference') kind = depth ? 'wall' : null; // a slab does not reach the cut; what does is a wall on its tag
      if (!kind) return;
      if (kind === 'door' && !inDoor) {
        const f = door(i, t);
        // a sheet of glass next to the doors, on their tag
        if (f && f.thickness <= 15 && buildingKind(name) !== 'door') kind = 'glass';
        else if (f) { openings.push({ kind: 'door', id: id ?? p.id, name: name || null, ...f }); inDoor = true; }
      }
      if (d.nf) section(i, t, kind);
      if (own) return;
      for (const k of d.kids) {
        if (k.hid && !hidden) continue;
        const kd = tree.defs[k.def];
        const own2 = k.tag && k.tag !== 'Untagged' && k.tag !== 'Layer0' ? k.tag : null;
        walk(k.def, mul(t, k.t), k.name || (kd?.group ? '' : kd?.name) || '', own2, tagCode(own2), kind, inDoor, depth + 1, false, k.id);
      }
      // (its own name only: the walls of a group "Glass house" are walls)
    })(p.def, p.t, (p.named ? p.name : p.source_name) || '', p.tag, p.code, 'wall', false, 0, !!p.own_only, p.id);
  }
  const entities = [];
  const r1 = (v) => Math.round(v * 10) / 10;
  for (const [kind, all] of Object.entries(segs)) {
    let whole = [];
    if (cutSolids[kind]) {
      const { loops, loose } = unionOutlines(cutSolids[kind].filter((r) => r.length));
      whole = loops.map((points) => ({ points, closed: true }));
      all.push(...loose);
    }
    for (const l of [...whole, ...(all.length ? joinSegments(all) : [])]) {
      if (lineLen(l.points, l.closed) < 20) continue;
      const pts = dropCollinear(l.points, l.closed, 0.2).map((q) => [r1(q[0]), r1(q[1])]);
      if (pts.length >= 2) entities.push({ type: 'polyline', kind, points: pts, closed: l.closed && pts.length > 2, layer: layers[kind] });
    }
  }
  // the frame and the leaf of one door are one opening: its width, and that of the leaf
  const doors = [];
  for (const d of openings.sort((a, b) => b.width - a.width)) {
    const a = d.rotation / DEG, c = Math.cos(a), s = Math.sin(a);
    const same = doors.find((e) => {
      const turn = Math.abs(e.rotation - d.rotation), dx = d.at[0] - e.at[0], dy = d.at[1] - e.at[1];
      if (Math.min(turn, 180 - turn) > 5 || Math.abs(-dx * s + dy * c) > 250) return false;
      return (e.width + d.width) / 2 - Math.abs(dx * c + dy * s) >= 0.5 * d.width;
    });
    if (same) { same.leaf = d.width; same.height = Math.max(same.height, d.height); same.thickness = Math.max(same.thickness, d.thickness); same.name ??= d.name; } else doors.push(d);
  }
  const lines = {};
  for (const e of entities) lines[e.kind] = (lines[e.kind] ?? 0) + 1;
  return { cut_at: cutZ, lines, openings: doors, entities, unread: unread || undefined };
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
  const building = [...(result.building?.entities ?? []), ...(result.ceiling?.entities ?? [])];
  for (const e of building) dxfLayer(e.layer);
  // the height of each part of the ceiling, where there is room for the text
  const heights = (result.ceiling?.levels ?? []).filter((l) => l.room >= 350);
  if (heights.length) dxfLayer(result.ceiling.level_layer);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const i of result.instances) { const r = Math.hypot(i.size[0], i.size[1]) / 2; x0 = Math.min(x0, i.at[0] - r); y0 = Math.min(y0, i.at[1] - r); x1 = Math.max(x1, i.at[0] + r); y1 = Math.max(y1, i.at[1] + r); }
  for (const e of building) for (const p of e.points) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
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
  for (const e of building) poly(e);
  for (const l of heights) {
    w(0, 'TEXT'); w(8, dxfLayer(result.ceiling.level_layer)); w(10, n(l.at[0])); w(20, n(l.at[1])); w(30, 0); w(40, 150); w(1, `+${l.height}${l.height_max ? `...+${l.height_max}` : ''}`); w(72, 1); w(11, n(l.at[0])); w(21, n(l.at[1])); w(31, 0); w(73, 2);
  }
  for (const i of result.instances) {
    w(0, 'INSERT'); w(8, dxfLayer(i.layer)); w(2, i.symbol); w(10, n(i.at[0])); w(20, n(i.at[1])); w(30, 0);
    w(41, i.scale[0]); w(42, i.scale[1]); w(43, 1); w(50, n(i.rotation));
  }
  w(0, 'ENDSEC');
  w(0, 'EOF');
  return out.join('\r\n') + '\r\n';
}
