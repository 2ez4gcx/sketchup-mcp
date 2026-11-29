// Room layouts for furnish_room: where the furniture of a room goes, from its outline and openings. Pure functions
// (no SketchUp): the server sends the resulting list to the bridge in one command. Lengths in mm.
//
// The room is a rectangle given by 4 points. Local frame: origin = point 1, u along edge 1, v across the room.
// Walls 0..3 are edges 1..4 (as in create_room); each has a start, a direction and an inward normal.

export const ROOM_TYPES = ['living', 'dining', 'kitchen', 'bedroom', 'master_bedroom', 'bathroom', 'study'];

export const STYLES = {
  modern_warm: {
    en: 'modern warm', vi: 'hiện đại ấm',
    wood: '#b08a62', wood_dark: '#4a3a2e', front: '#ebe7df', stone: '#dedad2', fabric: '#9a938b', linen: '#f1eee8',
    duvet: '#d9d3c7', throw: '#8a7a66', pillow: '#e2d8c4', pillow2: '#b9886a', rug: '#d2cabd', curtain: '#e8e3da',
    metal: '#2d2d2d', canvas: '#efe9dd',
  },
  scandinavian: {
    en: 'Scandinavian', vi: 'Bắc Âu',
    wood: '#d4bb96', wood_dark: '#8a735a', front: '#f5f4f0', stone: '#eceae6', fabric: '#b9bcbb', linen: '#f7f6f2',
    duvet: '#dfe3e1', throw: '#9fb0a8', pillow: '#eeeae2', pillow2: '#c7a98b', rug: '#e3dfd6', curtain: '#f1efea',
    metal: '#3a3a3a', canvas: '#f3f1ec',
  },
  japandi: {
    en: 'Japandi', vi: 'Japandi',
    wood: '#c2a37c', wood_dark: '#3b322b', front: '#e4ddd0', stone: '#cfc9bd', fabric: '#a79f92', linen: '#efe9dd',
    duvet: '#cdc4b3', throw: '#6f6a5c', pillow: '#ddd3c0', pillow2: '#8c7b63', rug: '#c9c0ae', curtain: '#e6dfd1',
    metal: '#252321', canvas: '#e9e2d4',
  },
  luxury_dark: {
    en: 'dark luxury', vi: 'sang trọng tông tối',
    wood: '#6b4a35', wood_dark: '#2a211c', front: '#3a3632', stone: '#3b3936', fabric: '#5d5a58', linen: '#ece8e1',
    duvet: '#8b8580', throw: '#b08d57', pillow: '#cfc5b5', pillow2: '#b08d57', rug: '#6e6861', curtain: '#b8b0a4',
    metal: '#a8884f', canvas: '#d8cfbf',
  },
  indochine: {
    en: 'Indochine', vi: 'Đông Dương',
    wood: '#7a5236', wood_dark: '#3a2a20', front: '#efe6d3', stone: '#e3dccb', fabric: '#c9bda2', linen: '#f3ecdc',
    duvet: '#dcd0b6', throw: '#3f6b5c', pillow: '#e8dcc0', pillow2: '#3f6b5c', rug: '#b9a98a', curtain: '#ebe2cf',
    metal: '#1f1f1f', canvas: '#efe6d3',
  },
};

const ROLE_NAMES = {
  en: { wood: 'Wood', wood_dark: 'Wood dark', front: 'Cabinet front', stone: 'Worktop stone', fabric: 'Upholstery fabric', linen: 'Bed linen',
    duvet: 'Duvet', throw: 'Throw', pillow: 'Cushion fabric', pillow2: 'Cushion accent', rug: 'Rug', curtain: 'Curtain fabric',
    metal: 'Metal', canvas: 'Canvas' },
  vi: { wood: 'Gỗ', wood_dark: 'Gỗ tối', front: 'Cánh tủ', stone: 'Đá mặt bàn', fabric: 'Vải bọc', linen: 'Ga gối', duvet: 'Chăn',
    throw: 'Khăn phủ', pillow: 'Vải gối', pillow2: 'Vải gối nhấn', rug: 'Thảm', curtain: 'Vải rèm', metal: 'Kim loại', canvas: 'Tranh canvas' },
};

// Default tag of each kind of piece: [code-number, English, Vietnamese].
const TAGS = {
  sofa_track_arm: ['FN-01', 'Sofa', 'Sofa'], swivel_lounge_chair: ['FN-02', 'Lounge chair', 'Ghế thư giãn'],
  round_glass_coffee_table: ['FN-03', 'Coffee table', 'Bàn trà'], bed: ['FN-04', 'Bed', 'Giường'],
  nightstand: ['FN-05', 'Nightstand', 'Tab đầu giường'], dining_table: ['FN-06', 'Dining table', 'Bàn ăn'],
  dining_chair: ['FN-07', 'Dining chair', 'Ghế ăn'], bar_stool: ['FN-08', 'Bar stool', 'Ghế bar'], rug: ['FN-09', 'Rug', 'Thảm'],
  desk: ['FN-10', 'Desk', 'Bàn làm việc'], wardrobe: ['JN-01', 'Wardrobe', 'Tủ áo'], kitchen_run: ['JN-02', 'Kitchen units', 'Tủ bếp'],
  kitchen_island: ['JN-03', 'Kitchen island', 'Đảo bếp'], tv_unit: ['JN-04', 'TV unit', 'Kệ TV'], vanity: ['JN-05', 'Vanity unit', 'Tủ lavabo'],
  toilet: ['SN-01', 'Toilet', 'Bồn cầu'], shower: ['SN-02', 'Shower enclosure', 'Buồng tắm đứng'],
  floor_lamp: ['LT-01', 'Floor lamp', 'Đèn cây'], pendant_lamp: ['LT-02', 'Pendant lamp', 'Đèn thả'],
  potted_tree_ficus: ['DE-01', 'Plant', 'Cây xanh'], wall_art: ['DE-02', 'Wall art', 'Tranh treo tường'],
  curtain: ['CU-01', 'Curtain', 'Rèm'],
};

const ROOM_WORDS = {
  en: { living: 'Living room', dining: 'Dining room', kitchen: 'Kitchen', bedroom: 'Bedroom', master_bedroom: 'Master bedroom',
    bathroom: 'Bathroom', study: 'Study' },
  vi: { living: 'Phòng khách', dining: 'Phòng ăn', kitchen: 'Bếp', bedroom: 'Phòng ngủ', master_bedroom: 'Phòng ngủ master',
    bathroom: 'Phòng tắm', study: 'Phòng làm việc' },
};

/** How far a piece reaches from its origin: half width, to the back (+Y, the wall side) and to the front. */
export function reach(type, size = {}) {
  const w = size.width;
  const d = size.depth;
  switch (type) {
    case 'bed': return { hw: w / 2 + 70, back: size.length / 2 + 70, front: size.length / 2 + 45 };
    case 'sofa_track_arm': return { hw: w / 2, back: d / 2, front: d / 2 };
    case 'swivel_lounge_chair': return { hw: 400, back: 400, front: 400 };
    case 'round_glass_coffee_table': return { hw: size.diameter / 2, back: size.diameter / 2, front: size.diameter / 2 };
    case 'potted_tree_ficus': return { hw: 300, back: 300, front: 300 };
    case 'dining_chair': return { hw: 230, back: 260, front: 250 };
    case 'bar_stool': return { hw: 205, back: 205, front: 205 };
    case 'floor_lamp': return { hw: 215, back: 215, front: 215 };
    case 'toilet': return { hw: 265, back: 350, front: 330 };
    case 'kitchen_run': return { hw: w / 2, back: d / 2, front: d / 2 + 22 };
    case 'vanity': return { hw: w / 2 + 6, back: d / 2, front: d / 2 + 22 };
    case 'kitchen_island': return { hw: w / 2 + 25, back: d / 2, front: d / 2 };
    case 'rug': return { hw: w / 2, back: d / 2, front: d / 2 };
    case 'tv_unit': return { hw: w / 2 + 8, back: d / 2, front: d / 2 + 22 };
    case 'curtain': return { hw: w / 2 + 40, back: 55, front: 55 };
    case 'wall_art': return { hw: w / 2, back: 0, front: 32 };
    case 'pendant_lamp': return { hw: 190, back: 190, front: 190 };
    default: return { hw: w / 2, back: d / 2, front: d / 2 + 22 };
  }
}

const WALLS = (L, W) => [
  { start: [0, 0], dir: [1, 0], n: [0, 1], len: L, across: W },
  { start: [L, 0], dir: [0, 1], n: [-1, 0], len: W, across: L },
  { start: [L, W], dir: [-1, 0], n: [0, -1], len: L, across: W },
  { start: [0, W], dir: [0, -1], n: [1, 0], len: W, across: L },
];
const round = (v, k = 1) => Math.round(v / k) * k;
const floorTo = (v, k) => Math.floor(v / k) * k;

/**
 * Plan the furniture of a room. input: {room, points [[x,y] x4], level, height, openings [{edge, offset, width, type,
 * sill, height}], style, language, name, seats, bed_width, tags {type: tag}, extras}. Returns {items, assumptions,
 * warnings, not_placed, materials, material_colors, room_name}.
 */
export function planRoom(input) {
  const lang = input.language === 'vi' ? 'vi' : 'en';
  const kind = input.room;
  if (!ROOM_TYPES.includes(kind)) throw new Error(`room must be one of: ${ROOM_TYPES.join(', ')}`);
  const pts = (input.points || []).map((p) => [Number(p[0]), Number(p[1])]);
  if (pts.length !== 4 || pts.some((p) => !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) {
    throw new Error('points must be the 4 corners of a rectangular room, in order: [[x,y],[x,y],[x,y],[x,y]] (mm). ' +
      'For an L-shaped room, furnish each rectangular part on its own.');
  }
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const len = (a) => Math.hypot(a[0], a[1]);
  const e1 = sub(pts[1], pts[0]);
  const e4 = sub(pts[3], pts[0]);
  const L = Math.round(len(e1) * 100) / 100;
  const W = Math.round(len(e4) * 100) / 100;
  if (L < 1200 || W < 1200) throw new Error(`The room is too small to furnish (${Math.round(L)} x ${Math.round(W)} mm).`);
  const u = [e1[0] / L, e1[1] / L];
  const v = [e4[0] / W, e4[1] / W];
  const square = Math.abs(u[0] * v[0] + u[1] * v[1]) < 0.02
    && len(sub(pts[2], [pts[1][0] + e4[0], pts[1][1] + e4[1]])) < 0.02 * Math.max(L, W);
  if (!square) throw new Error('points must be a rectangle (4 right angles). For another shape, furnish each rectangular part on its own.');
  if (input.seats != null && ![4, 6, 8].includes(Number(input.seats))) throw new Error(`seats must be 4, 6 or 8, got ${input.seats}`);
  if (input.bed_width != null && !(Number(input.bed_width) >= 800 && Number(input.bed_width) <= 2200)) {
    throw new Error(`bed_width must be 800 to 2200 mm, got ${input.bed_width}`);
  }
  const level = Number(input.level) || 0;
  const height = Number(input.height) > 1800 ? Number(input.height) : 2700;
  const walls = WALLS(L, W);
  // the wall finish create_room builds inside the outline: furniture stands against its face
  const fin = Number.isFinite(Number(input.wall_finish)) && input.wall_finish != null ? Math.max(0, Number(input.wall_finish)) : 10;
  const area = (L * W) / 1e6;
  const assumptions = [];
  const warnings = [];
  const notPlaced = [];
  const style = STYLES[input.style] ? input.style : 'modern_warm';
  if (!input.style) assumptions.push(`Style: ${STYLES[style][lang]} (others: ${Object.keys(STYLES).join(', ')}).`);
  assumptions.push(`Ceiling height ${height} mm${Number(input.height) > 1800 ? '' : ' (assumed)'}; room ${round(L)} x ${round(W)} mm, ${area.toFixed(1)} m².`);

  // ---- openings: what each wall cannot take
  const ops = (input.openings || []).map((o) => {
    const k = Number(o.edge) - 1;
    if (!(k >= 0 && k < 4)) throw new Error(`openings: edge must be 1 to 4, got ${o.edge}`);
    const code = /^\s*(DR|WN|GL)(?![A-Za-z])/i.exec(String(o.tag || ''));
    const byTag = code ? { DR: 'door', WN: 'window', GL: 'glass' }[code[1].toUpperCase()] : null;
    const type = o.type || byTag || (Number(o.sill) >= 50 ? 'window' : 'door');
    const a = Number(o.offset) || 0;
    const wd = Number(o.width);
    if (!(wd > 0) || a < 0 || a + wd > walls[k].len + 1) {
      throw new Error(`openings: the opening on edge ${o.edge} (offset ${a}, width ${o.width}) does not fit that edge (${round(walls[k].len)} mm).`);
    }
    return { k, a, b: Math.min(walls[k].len, a + wd), type, sill: Number(o.sill) || 0, h: Number(o.height) || 2100 };
  });
  const passes = ops.filter((o) => o.type === 'door' || o.type === 'opening');
  const lights = ops.filter((o) => o.type === 'window' || o.type === 'glass');
  if (!ops.length) warnings.push('No openings given: the layout does not know where the door and the windows are. Pass openings (as for create_room) for a layout that keeps them free.');
  else if (!passes.length) warnings.push('No door among the openings: the layout does not keep a way in free.');

  // boxes in the local frame: [u0, v0, u1, v1]
  const box = (k, s, r, gap = 0) => {
    const w = walls[k];
    const g = gap + fin;
    const c = [w.start[0] + w.dir[0] * s + w.n[0] * (g + r.back), w.start[1] + w.dir[1] * s + w.n[1] * (g + r.back)];
    const along = [w.dir[0] * r.hw, w.dir[1] * r.hw];
    const p0 = [c[0] - along[0] - w.n[0] * r.back, c[1] - along[1] - w.n[1] * r.back];
    const p1 = [c[0] + along[0] + w.n[0] * r.front, c[1] + along[1] + w.n[1] * r.front];
    return { c, b: [Math.min(p0[0], p1[0]), Math.min(p0[1], p1[1]), Math.max(p0[0], p1[0]), Math.max(p0[1], p1[1])] };
  };
  const hit = (a, b, m = 0) => a[0] < b[2] + m && b[0] < a[2] + m && a[1] < b[3] + m && b[1] < a[3] + m;
  const inRoom = (b, m = 0) => b[0] >= fin - m && b[1] >= fin - m && b[2] <= L - fin + m && b[3] <= W - fin + m;
  // the floor a door needs: 1000 mm in front of it
  const keepFree = passes.map((o) => box(o.k, (o.a + o.b) / 2, { hw: (o.b - o.a) / 2 + 50, back: 0, front: 1000 }).b);
  // what a tall piece must not stand in: 600 mm in front of each window (it would cover the glass)
  const lightZones = lights.map((o) => box(o.k, (o.a + o.b) / 2, { hw: (o.b - o.a) / 2, back: 0, front: 600 }).b);
  const zones = []; // the floor kept free in front of the pieces placed so far (a wardrobe, the toilet, the shower door...)
  const placed = []; // {b, low}
  const items = [];

  const world = (c) => [pts[0][0] + u[0] * c[0] + v[0] * c[1], pts[0][1] + u[1] * c[0] + v[1] * c[1]];
  const turn = (f) => { // rotation that turns the front (-Y) of a piece towards the local direction f
    const fw = [u[0] * f[0] + v[0] * f[1], u[1] * f[0] + v[1] * f[1]];
    return round((Math.atan2(fw[1], fw[0]) * 180) / Math.PI + 90, 0.01);
  };
  const handed = u[0] * v[1] - u[1] * v[0] > 0 ? 1 : -1; // -1: the points run clockwise
  const roomName = input.name || ROOM_WORDS[lang][kind];
  const counts = {};
  const tagOf = (type) => (input.tags && input.tags[type]) || `${TAGS[type][0]} ${TAGS[type][lang === 'vi' ? 2 : 1]}`;
  const add = (type, c, front, size, extra = {}, b = null, low = false) => {
    counts[type] = (counts[type] || 0) + 1;
    const [x, y] = world(c);
    const tag = tagOf(type);
    const coded = /^([A-Za-z]{2,3}[-_ ]?\d{1,3})(?=\s|$)\s*(.*)$/.exec(tag);
    const base = coded ? `${coded[1]} ${roomName} - ${coded[2] || type}` : `${roomName} - ${tag}`;
    items.push({
      type, tag, name: `${base}${counts[type] > 1 || extra.many ? ` ${counts[type]}` : ''}`,
      size, position: [round(x), round(y), round(level + (extra.z || 0))], rotation_deg: turn(front),
      ...(extra.options ? { options: extra.options } : {}), ...(extra.decor ? { decor: true } : {}),
    });
    if (b) placed.push({ b, low, type });
    return items[items.length - 1];
  };
  const free = (b, opt = {}) => inRoom(b, 1)
    && !keepFree.some((z) => hit(b, z))
    && !zones.some((z) => hit(opt.body || b, z))
    && !(opt.high && lightZones.some((z) => hit(opt.body || b, z)))
    && !placed.some((p) => (!p.low || !opt.over) && hit(b, p.b, opt.margin || 0));

  // intervals of a wall a piece may stand against
  const solid = (k, { windows = false } = {}) => {
    const cuts = ops.filter((o) => o.k === k && (windows || o.type === 'door' || o.type === 'opening'
      || o.type === 'glass' || (o.type === 'window' && o.sill < 850)))
      .map((o) => [o.a - 50, o.b + 50]).sort((a, b) => a[0] - b[0]);
    const out = [];
    let at = fin; // the finish of the side walls
    const end = walls[k].len - fin;
    for (const [a, b] of cuts) {
      if (a > at) out.push([at, Math.min(a, end)]);
      at = Math.max(at, b);
    }
    if (at < end) out.push([at, end]);
    return out.filter(([a, b]) => b > a);
  };
  /** Put a piece against wall k: the free position nearest to `prefer` (default the middle of the wall). */
  const against = (k, type, size, o = {}) => {
    const r = reach(type, size);
    const segs = solid(k, { windows: o.tall });
    let best = null;
    for (const [a, b] of segs) {
      if (b - a < 2 * r.hw) continue;
      const want = Math.min(b - r.hw, Math.max(a + r.hw, o.prefer ?? walls[k].len / 2));
      for (let step = 0; step <= (b - a) / 50; step++) {
        for (const s of step ? [want - step * 50, want + step * 50] : [want]) {
          if (s < a + r.hw - 0.5 || s > b - r.hw + 0.5) continue;
          const bx = box(k, s, r, o.gap || 0);
          const need = o.clear ? box(k, s, { ...r, front: r.front + o.clear }, o.gap || 0).b : bx.b;
          if (!free(need, { over: o.over, high: o.high, body: bx.b })) continue;
          const cost = Math.abs(s - (o.prefer ?? walls[k].len / 2));
          if (!best || cost < best.cost) best = { cost, s, bx };
          break;
        }
        if (best && best.cost <= step * 50) break;
      }
    }
    if (!best) return null;
    const item = add(type, best.bx.c, walls[k].n, size, o.extra || {}, best.bx.b, o.low);
    if (o.clear) zones.push(box(k, best.s, { hw: r.hw, back: 0, front: o.clear }, (o.gap || 0) + r.back + r.front).b);
    return { ...best, item, k, r };
  };
  /** The longest free stretch of wall k and where a run of the given width goes in it: against the room corner. */
  const stretch = (k) => {
    const [a, b] = solid(k, { windows: true }).sort((p, q) => (q[1] - q[0]) - (p[1] - p[0]))[0] || [0, 0];
    const atStart = a <= fin + 1;
    const atEnd = b >= walls[k].len - fin - 1;
    return { a, b, room: Math.max(0, b - a), at: (w) => (atStart || !atEnd ? a + w / 2 : b - w / 2), atStart };
  };
  const wallScore = (k, need) => {
    const hasDoor = passes.some((o) => o.k === k);
    const hasLight = lights.some((o) => o.k === k);
    const longest = Math.max(0, ...solid(k, { windows: true }).map(([a, b]) => b - a));
    return (hasDoor ? -6 : 0) + (hasLight ? -3 : 0) + (longest >= need ? 4 : 0) + longest / 10000;
  };
  const byScore = (need, ok = () => true) => [0, 1, 2, 3].filter(ok).sort((a, b) => wallScore(b, need) - wallScore(a, need));
  const miss = (what, why) => notPlaced.push(`${what}: ${why}`);
  const corner = (type, size, order = [0, 1, 2, 3]) => {
    const r = reach(type, size);
    for (const k of order) {
      for (const s of [r.hw + 60 + fin, walls[k].len - r.hw - 60 - fin]) {
        const bx = box(k, s, r, 60);
        if (free(bx.b)) { add(type, bx.c, walls[k].n, size, {}, bx.b); return true; }
      }
    }
    return false;
  };
  const curtains = () => {
    for (const o of lights) {
      const w = Math.min(walls[o.k].len - 100, o.b - o.a + 300);
      const s = Math.min(walls[o.k].len - w / 2 - 50, Math.max(w / 2 + 50, (o.a + o.b) / 2));
      const bx = box(o.k, s, reach('curtain', { width: w }), 30);
      if (placed.some((p) => !p.low && p.type !== 'curtain' && hit(bx.b, p.b))) {
        miss(`curtain on edge ${o.k + 1}`, 'furniture stands within 150 mm of that window');
        continue;
      }
      add('curtain', bx.c, walls[o.k].n, { width: round(w, 10), height: height - 30 }, { many: lights.length > 1 }, bx.b);
    }
  };
  const art = (k, s, z, w = 900, h = 600) => {
    if (ops.some((o) => o.k === k && o.a < s + w / 2 + 100 && o.b > s - w / 2 - 100) || z + h > height - 150) return;
    const bx = box(k, s, reach('wall_art', { width: w }), 2);
    add('wall_art', bx.c, walls[k].n, { width: w, height: h }, { z }, null);
  };

  // ---------------------------------------------------------------- the rooms
  if (kind === 'bedroom' || kind === 'master_bedroom') {
    const master = kind === 'master_bedroom';
    const first = Number(input.bed_width) || (master ? 1800 : area < 9 ? 1200 : 1600);
    const widths = input.bed_width ? [first] : [first, 1400, 1200].filter((x, i) => i === 0 || x < first);
    // tried in turn until the wardrobe fits too: the bed in the middle of its wall, then towards a corner, then narrower
    const tries = [];
    for (const bw of widths) for (const shift of [null, 'start', 'end']) tries.push([bw, shift]);
    const mark = [items.length, placed.length, notPlaced.length, assumptions.length, zones.length];
    const attempt = ([bw, shift]) => {
      items.length = mark[0]; placed.length = mark[1]; notPlaced.length = mark[2]; assumptions.length = mark[3]; zones.length = mark[4];
      for (const key of Object.keys(counts)) delete counts[key];
      const size = { width: bw, length: 2000, height: 1100 };
      const hw = reach('bed', size).hw;
      let bed = null;
      for (const k of byScore(bw + 1300)) {
        if (walls[k].across < 2000 + 115 + 600) continue;
        const prefer = shift === 'start' ? hw + 60 : shift === 'end' ? walls[k].len - hw - 60 : undefined;
        bed = against(k, 'bed', size, { prefer, tall: lights.some((o) => o.k === k && o.sill < 1100) });
        if (bed) break;
      }
      if (!bed) miss('bed', 'no wall is free and deep enough for it');
      else {
        const onDoorWall = passes.some((o) => o.k === bed.k);
        assumptions.push(`Bed ${bw} x 2000 mm${input.bed_width ? '' : ' (pass bed_width for another size)'}, head against ` +
          `${onDoorWall ? 'the wall with the door (no other wall takes it)' : 'a wall with no door'}` +
          `${shift ? ', towards a corner so that the wardrobe fits' : ''}.`);
        for (const side of [-1, 1]) {
          const n = against(bed.k, 'nightstand', { width: 480, depth: 400, height: 480 },
            { prefer: bed.s + side * (bed.r.hw + 40 + 240), extra: { decor: true, many: true } });
          if (n && Math.abs(n.s - (bed.s + side * (bed.r.hw + 280))) > 60) { // slid away from the bed: no room for it there
            items.pop(); placed.pop(); counts.nightstand -= 1;
          }
        }
        if (!counts.nightstand) miss('nightstands', 'no room beside the bed');
      }
      const maxW = master ? 3000 : 2400;
      let wd = null;
      for (const k of byScore(1800, (i) => !bed || i !== bed.k)) {
        const st = stretch(k);
        // wall to wall when the wall is short enough, else from the corner
        for (let ww = st.room <= maxW + 600 ? floorTo(st.room, 10) : maxW; ww >= 900 && !wd; ww = ww % 100 ? floorTo(ww, 100) : ww - 300) {
          wd = against(k, 'wardrobe', { width: ww, depth: 600, height: Math.min(2400, height - 100) }, { tall: true, high: true, clear: 600, prefer: st.at(ww) });
        }
        if (wd) break;
      }
      if (!wd) miss('wardrobe', 'no wall has 900 mm free with 600 mm in front of it');
      if (bed) {
        const w = walls[bed.k];
        const rw = Math.min(w.len - 200, bw + 1100);
        const rd = Math.min(1800, w.across - 700);
        const rb = box(bed.k, Math.min(w.len - rw / 2 - 50, Math.max(rw / 2 + 50, bed.s)), { hw: rw / 2, back: rd / 2, front: rd / 2 }, 2000 + 115 - rd * 0.72);
        if (rd >= 1200 && inRoom(rb.b) && !placed.some((p) => p.type === 'wardrobe' && hit(rb.b, p.b))) {
          add('rug', rb.c, w.n, { width: round(rw, 50), depth: round(rd, 50) }, {}, null);
        }
        if (!lights.some((o) => o.k === bed.k)) art(bed.k, bed.s, 1450, Math.min(1200, bw - 300), 600);
      }
      return bed && wd ? 2 : bed ? 1 : 0;
    };
    // the first try with a bed and a wardrobe; failing that the first with a bed
    const got = [];
    for (const t of tries) { got.push(attempt(t)); if (got[got.length - 1] === 2) break; }
    if (got[got.length - 1] !== 2) attempt(tries[Math.max(0, got.indexOf(1))]);
    curtains();
    if (master && area >= 18) {
      if (corner('swivel_lounge_chair', { width: 780, height: 830 })) corner('floor_lamp', { height: 1600 });
    }
  } else if (kind === 'living') {
    let tv = null;
    for (const k of byScore(2400)) {
      const room = Math.max(0, ...solid(k, { windows: true }).map(([a, b]) => b - a));
      const tw = Math.min(2400, floorTo(room - 400, 100));
      if (tw < 1200) continue;
      tv = against(k, 'tv_unit', { width: tw, depth: 400, height: 480 }, { tall: true, high: true, extra: { decor: true } });
      if (tv) break;
    }
    if (!tv) miss('TV unit', 'no wall has 1600 mm free');
    else {
      const w = walls[tv.k];
      const D = w.across;
      const sw = Math.max(1600, Math.min(2400, floorTo(w.len - 1400, 100)));
      const sofaSize = { width: sw, depth: 950, height: 820, seats: sw >= 1900 ? 3 : 2 };
      const opp = (tv.k + 2) % 4;
      const sOpp = walls[opp].len - tv.s; // the same line, seen from the opposite wall
      let sofa = null;
      if (D <= 4600) sofa = against(opp, 'sofa_track_arm', sofaSize, { prefer: sOpp, gap: 50 });
      const onWall = !!sofa;
      if (!sofa) { // free-standing, its front about 2600 mm from the TV wall
        const dist = Math.min(D - 950 - 900, Math.max(2300, Math.min(3400, D * 0.55)));
        const r = reach('sofa_track_arm', sofaSize);
        for (const shift of [0, -300, 300, -600, 600]) {
          const bx = box(opp, sOpp + shift, r, D - dist - 950);
          if (free(bx.b)) { sofa = { bx, k: opp, s: sOpp + shift, r, item: add('sofa_track_arm', bx.c, walls[opp].n, sofaSize, {}, bx.b) }; break; }
        }
        if (sofa) {
          assumptions.push(`Sofa free-standing, ${round(dist, 50)} mm from the TV wall (the room is ${round(D)} mm deep).`);
          const behind = D - dist - 950;
          if (behind >= 2500) {
            assumptions.push(`About ${(behind * w.len / 1e6).toFixed(0)} m² behind the sofa is left free: room for a dining table or a console (furnish it as a dining room part, or ask).`);
          }
        }
      }
      if (!sofa) miss('sofa', 'no free place facing the TV');
      else {
        // between the sofa front and the TV unit front, along the normal of the TV wall
        const tvFront = 400 + 22;
        const along = (c) => (c[0] - w.start[0]) * w.n[0] + (c[1] - w.start[1]) * w.n[1];
        const sofaFront = along(sofa.bx.c) - 475;
        const gap = sofaFront - tvFront;
        const mid = tvFront + gap / 2;
        const line = tv.s + (walls[opp].len - sofa.s - tv.s); // the sofa's line on the TV wall
        if (gap >= 1500) {
          const rd = Math.min(2400, round(gap + 500, 50));
          const rugW = Math.min(sw + 500, floorTo(2 * Math.min(line - fin, w.len - fin - line) - 100, 50));
          const rb = box(tv.k, line, { hw: rugW / 2, back: rd / 2, front: rd / 2 }, sofaFront + 350 - rd - fin);
          if (rugW >= 1200 && inRoom(rb.b)) add('rug', rb.c, w.n, { width: rugW, depth: rd }, {}, null);
          const dia = gap >= 1900 ? 900 : 750;
          const tb = box(tv.k, line, reach('round_glass_coffee_table', { diameter: dia }), sofaFront - 420 - dia);
          if (free(tb.b, { over: true })) add('round_glass_coffee_table', tb.c, w.n, { diameter: dia, height: 430 }, { decor: true }, tb.b);
          for (const side of [1, -1]) { // a lounge chair beside the table, turned to it
            const cb = box(tv.k, line + side * (sw / 2 + 150), reach('swivel_lounge_chair'), mid - 400);
            if (!free(cb.b, { over: true })) continue;
            const f = [w.dir[0] * -side * 0.8 - w.n[0] * 0.25, w.dir[1] * -side * 0.8 - w.n[1] * 0.25]; // to the table, a little to the TV
            add('swivel_lounge_chair', cb.c, f, { width: 780, height: 830 }, {}, cb.b);
            break;
          }
        } else miss('coffee table and rug', `only ${round(gap)} mm between the sofa and the TV unit`);
        const lamp = reach('floor_lamp');
        for (const side of [1, -1]) {
          const lb = box(sofa.k, sofa.s + side * (sw / 2 + 300), lamp, Math.max(0, D - along(sofa.bx.c) - 475 + 100));
          if (free(lb.b, { over: true })) { add('floor_lamp', lb.c, walls[sofa.k].n, { height: 1600 }, {}, lb.b); break; }
        }
        if (onWall && !lights.some((o) => o.k === opp)) art(opp, sofa.s, 1300, Math.min(1400, sw - 600), 700);
      }
    }
    curtains();
    if (!corner('potted_tree_ficus', { height: Math.max(900, Math.min(2050, height - 300)) }, lights.length ? [(lights[0].k + 1) % 4, (lights[0].k + 3) % 4, lights[0].k, (lights[0].k + 2) % 4] : [0, 1, 2, 3])) {
      miss('plant', 'no free corner');
    }
  } else if (kind === 'dining') {
    const auto = area < 9 ? 4 : area < 16 ? 6 : 8;
    const k = L >= W ? 0 : 1; // the table runs along the longer side
    const w = walls[k];
    const grow = (b, m) => [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
    const shifts = [];
    for (let i = -4; i <= 4; i++) for (let j = -4; j <= 4; j++) shifts.push([i * 200, j * 200]);
    shifts.sort((p, q) => Math.hypot(...p) - Math.hypot(...q));
    let tb = null;
    let seats = 0;
    let tw = 0;
    let td = 0;
    // the number asked for; else the one for the size of the room, then fewer until the table and its chairs fit
    for (const n of input.seats ? [Number(input.seats)] : [8, 6, 4].filter((x) => x <= auto)) {
      seats = n;
      tw = n === 4 ? 1400 : n === 6 ? 1800 : 2400;
      td = n === 8 ? 1000 : n === 6 ? 900 : 800;
      const r = { hw: tw / 2, back: td / 2, front: td / 2 };
      for (const [da, dn] of shifts) {
        const t = box(k, w.len / 2 + da, r, w.across / 2 - td / 2 - fin + dn);
        if (inRoom(grow(t.b, 720)) && !keepFree.some((z) => hit(grow(t.b, 530), z))) { tb = t; break; }
      }
      if (tb) break;
    }
    if (tb && !input.seats) assumptions.push(`${seats} seats for ${area.toFixed(1)} m²${seats < auto ? ' (a larger table does not leave the door free)' : ''} (pass seats: 4, 6 or 8).`);
    if (!tb) {
      miss('dining table', `a table for ${seats} with its chairs (${tw + 1440} x ${td + 1440} mm) does not fit clear of the walls and of the door`);
    } else {
      add('dining_table', tb.c, w.n, { width: tw, depth: td, height: 750 }, {}, tb.b);
      const perSide = seats === 4 ? 2 : (seats - 2) / 2;
      const ch = reach('dining_chair');
      for (const side of [1, -1]) {
        for (let i = 0; i < perSide; i++) {
          const s = -tw / 2 + (tw / perSide) * (i + 0.5);
          const c = [tb.c[0] + w.dir[0] * s + w.n[0] * side * (td / 2 + 262), tb.c[1] + w.dir[1] * s + w.n[1] * side * (td / 2 + 262)];
          add('dining_chair', c, [-w.n[0] * side, -w.n[1] * side], { height: 820 }, { many: true }, [c[0] - ch.hw, c[1] - ch.hw, c[0] + ch.hw, c[1] + ch.hw]);
        }
      }
      if (seats > 4) {
        for (const side of [1, -1]) {
          const c = [tb.c[0] + w.dir[0] * side * (tw / 2 + 262), tb.c[1] + w.dir[1] * side * (tw / 2 + 262)];
          add('dining_chair', c, [-w.dir[0] * side, -w.dir[1] * side], { height: 820 }, { many: true }, [c[0] - ch.hw, c[1] - ch.hw, c[0] + ch.hw, c[1] + ch.hw]);
        }
      }
      const n = seats === 4 ? 1 : seats === 6 ? 2 : 3;
      for (let i = 0; i < n; i++) {
        const off = (i - (n - 1) / 2) * (tw / (n + 0.4));
        add('pendant_lamp', [tb.c[0] + w.dir[0] * off, tb.c[1] + w.dir[1] * off], w.n, { drop: Math.max(400, height - 1550) }, { z: height, many: n > 1 }, null);
      }
      assumptions.push(`Pendant lamps hang with their underside 1550 mm above the floor.`);
    }
    for (const kk of byScore(1500)) { if (!lights.some((o) => o.k === kk) && !passes.some((o) => o.k === kk)) { art(kk, walls[kk].len / 2, 1300, 1200, 700); break; } }
    curtains();
  } else if (kind === 'kitchen') {
    let run = null;
    for (const k of byScore(3000)) {
      const st = stretch(k);
      // wall to wall up to 4.8 m, shorter when a window or a door is in the way
      for (let rw = st.room <= 4800 ? floorTo(st.room, 10) : 4200; rw >= 1200 && !run; rw = rw % 100 ? floorTo(rw, 100) : rw - 300) {
        run = against(k, 'kitchen_run', { width: rw, depth: 600, height: Math.min(2250, height - 150) },
          { tall: true, high: true, prefer: st.at(rw), clear: 900 });
      }
      if (run) break;
    }
    if (run) {
      // the fridge stands at the end of the run that is nearer to a corner of the room
      const rw = run.item.size.width;
      const atStart = run.s - rw / 2 <= walls[run.k].len - run.s - rw / 2;
      if (rw >= 2400) run.item.options = { fridge: (atStart ? 1 : -1) * handed > 0 ? 'right' : 'left' };
      else assumptions.push('No fridge in the run (it is under 2400 mm): place one separately.');
    }
    if (!run) miss('kitchen units', 'no wall has 1200 mm free with 900 mm in front of it');
    else {
      const w = walls[run.k];
      const rw = run.item.size.width;
      if (w.across >= 600 + 1050 + 900 + 950 && rw >= 2400) {
        const iw = Math.min(2400, floorTo(rw - 600, 100));
        const ib = box(run.k, run.s, { hw: iw / 2 + 25, back: 450, front: 450 }, 622 + 1050);
        if (free(ib.b)) {
          add('kitchen_island', ib.c, w.n, { width: iw, depth: 900, height: 900 }, {}, ib.b);
          const n = iw >= 2100 ? 3 : 2;
          for (let i = 0; i < n; i++) {
            const off = (i - (n - 1) / 2) * 620;
            const c = [ib.c[0] + w.dir[0] * off + w.n[0] * 665, ib.c[1] + w.dir[1] * off + w.n[1] * 665];
            const sb = [c[0] - 205, c[1] - 205, c[0] + 205, c[1] + 205];
            if (inRoom(sb) && !keepFree.some((z) => hit(sb, z))) add('bar_stool', c, w.n, { height: 680 }, { many: true }, sb);
          }
          for (const off of [-iw / 4, iw / 4]) {
            add('pendant_lamp', [ib.c[0] + w.dir[0] * off, ib.c[1] + w.dir[1] * off], w.n, { drop: Math.max(400, height - 1650) }, { z: height, many: true }, null);
          }
        } else miss('island', 'the floor in front of the units is needed for the door');
      } else assumptions.push('No island: it needs 1050 mm to the units and 950 mm behind it.');
    }
    curtains();
  } else if (kind === 'bathroom') {
    const door = passes[0];
    const dc = door ? [walls[door.k].start[0] + walls[door.k].dir[0] * (door.a + door.b) / 2, walls[door.k].start[1] + walls[door.k].dir[1] * (door.a + door.b) / 2] : [0, 0];
    const cornersAt = [[0, 0], [L, 0], [L, W], [0, W]];
    const far = [0, 1, 2, 3].sort((a, b) => len(sub(cornersAt[b], dc)) - len(sub(cornersAt[a], dc)));
    const sh = Math.min(L, W) < 1700 ? 800 : 900;
    let shower = null;
    for (const c of far) {
      // the shower has its walls at +X and +Y: its back wall is the one whose start (or end) is this corner
      const k = handed > 0 ? c : (c + 3) % 4;
      const s = handed > 0 ? sh / 2 + fin : walls[k].len - sh / 2 - fin;
      const r = { hw: sh / 2, back: sh / 2, front: sh / 2 };
      const bx = box(k, s, r);
      const segOk = solid(k, { windows: true }).some(([a, b]) => a <= s - sh / 2 + 1 && b >= s + sh / 2 - 1);
      if (segOk && free(bx.b, { high: true })) {
        add('shower', bx.c, walls[k].n, { width: sh, depth: sh, height: Math.max(1800, Math.min(2000, height - 150)) }, {}, bx.b);
        zones.push(box(k, s + handed * 0.3 * sh, { hw: 0.2 * sh, back: 0, front: 500 }, sh).b); // in front of its door, at the open side
        shower = { k, s };
        break;
      }
    }
    if (!shower) miss('shower', 'no free corner');
    let wc = null;
    for (const k of shower ? [shower.k, (shower.k + 1) % 4, (shower.k + 3) % 4, (shower.k + 2) % 4] : byScore(900)) {
      const prefer = shower && k === shower.k ? (shower.s < walls[k].len / 2 ? shower.s + sh / 2 + 450 : shower.s - sh / 2 - 450) : undefined;
      wc = against(k, 'toilet', {}, { prefer, clear: 550, tall: false });
      if (wc) break;
    }
    if (!wc) miss('toilet', 'no wall has 550 mm free in front of it');
    let van = null;
    const order = door ? [(door.k + 1) % 4, (door.k + 3) % 4, (door.k + 2) % 4, door.k] : byScore(900);
    for (const vw of area >= 6 ? [1200, 900, 600] : [900, 600]) {
      for (const k of order) {
        const noMirror = lights.some((o) => o.k === k);
        van = against(k, 'vanity', { width: vw, depth: 500, height: 850 }, { clear: 600, tall: true, high: true, extra: noMirror ? { options: { mirror: false } } : {} });
        if (van) break;
      }
      if (van) break;
    }
    if (!van) miss('vanity', 'no wall has 600 mm free with 600 mm in front of it');
    assumptions.push('Sanitary ware is placed for the layout only: check it against the drain and water points.');
    if (lights.length) assumptions.push('No curtain at the bathroom window: frosted glass or a blind is assumed.');
  } else if (kind === 'study') {
    let desk = null;
    for (const k of byScore(1600)) {
      const st = stretch(k);
      const dw = Math.min(1600, floorTo(st.room, 100));
      if (dw < 900) continue;
      desk = against(k, 'desk', { width: dw, depth: 650, height: 750 }, { clear: 900, prefer: st.at(dw) });
      if (desk) break;
    }
    if (!desk) miss('desk', 'no wall has room for it');
    else {
      const w = walls[desk.k];
      // the knee space is on the left of the desk (its drawers on the right)
      const c = [desk.bx.c[0] + w.n[0] * 620 + w.dir[0] * 150 * handed, desk.bx.c[1] + w.n[1] * 620 + w.dir[1] * 150 * handed];
      add('dining_chair', c, [-w.n[0], -w.n[1]], { height: 820 }, {}, [c[0] - 260, c[1] - 260, c[0] + 260, c[1] + 260]);
      art(desk.k, desk.s, 1350, 900, 600);
    }
    for (const k of byScore(1500, (i) => !desk || i !== desk.k)) {
      const st = stretch(k);
      const ww = st.room <= 2400 ? floorTo(st.room, 10) : 1800;
      if (ww >= 900 && against(k, 'wardrobe', { width: ww, depth: 450, height: Math.min(2400, height - 100) }, { tall: true, high: true, clear: 600, prefer: st.at(ww) })) {
        assumptions.push('Storage wall: a cupboard 450 mm deep.');
        break;
      }
    }
    curtains();
    if (corner('swivel_lounge_chair', { width: 780, height: 830 })) corner('floor_lamp', { height: 1600 });
    corner('potted_tree_ficus', { height: Math.max(900, Math.min(1800, height - 300)) });
  }

  // ---- materials of the style, named in the language of the set
  const materials = {};
  const colors = {};
  for (const role of Object.keys(ROLE_NAMES.en)) {
    materials[role] = `${ROLE_NAMES[lang][role]} - ${STYLES[style][lang]}`;
    colors[role] = STYLES[style][role];
  }
  if (notPlaced.length) warnings.push(`Not placed: ${notPlaced.join('; ')}.`);
  return {
    room: kind, room_name: roomName, style, size_mm: [round(L), round(W)], area_m2: Math.round(area * 100) / 100,
    items, assumptions, warnings, not_placed: notPlaced, materials, material_colors: colors,
    footprints: placed.map((p) => ({ type: p.type, box: p.b.map((x) => round(x)) })),
  };
}
