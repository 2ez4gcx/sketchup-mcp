// What a piece without a name probably is, for plan_symbols: first the words found inside it (a part called "Chair_back",
// a component "GHẾ XOAY"), then its shape: sizes, how high its horizontal surfaces lie, how closed its sides are.
// The guess only makes a readable block name (CHAIR_506X465X772); it is reported as a guess, for the user to check.

export const PIECE_NAMES = {
  chair: { en: 'CHAIR', vi: 'GHE' }, armchair: { en: 'ARMCHAIR', vi: 'GHE_BANH' }, stool: { en: 'STOOL', vi: 'DON' },
  bar_stool: { en: 'BAR_STOOL', vi: 'GHE_BAR' }, sofa: { en: 'SOFA', vi: 'SOFA' }, bed: { en: 'BED', vi: 'GIUONG' },
  table: { en: 'TABLE', vi: 'BAN' }, coffee_table: { en: 'COFFEE_TABLE', vi: 'BAN_TRA' }, side_table: { en: 'SIDE_TABLE', vi: 'BAN_GOC' },
  bar_table: { en: 'BAR_TABLE', vi: 'BAN_BAR' }, counter: { en: 'COUNTER', vi: 'QUAY' }, cabinet: { en: 'CABINET', vi: 'TU' },
  tall_cabinet: { en: 'TALL_CABINET', vi: 'TU_CAO' }, wall_cabinet: { en: 'WALL_CABINET', vi: 'TU_TREO' }, shelf: { en: 'SHELF', vi: 'KE' },
  pedestal: { en: 'PEDESTAL', vi: 'HOC_TU' }, workstation: { en: 'WORKSTATION', vi: 'BAN_LAM_VIEC' }, table_top: { en: 'TABLE_TOP', vi: 'MAT_BAN' },
  desk_item: { en: 'DESK_ITEM', vi: 'DO_TREN_BAN' }, panel: { en: 'PANEL', vi: 'TAM' }, plant: { en: 'PLANT', vi: 'CAY' }, rug: { en: 'RUG', vi: 'THAM' }, lamp: { en: 'LAMP', vi: 'DEN' },
};

// Words that name a piece, most specific first. Latin words are whole words on the text without accents; words that only
// mean something with their Vietnamese accents ("bàn", "tủ") are looked for with them.
const WORDS = [
  ['lamp', ['table lamp', 'desk lamp', 'floor lamp'], ['đèn bàn', 'đèn cây', 'đèn đứng'], ['台灯', '落地灯']],
  ['side_table', ['bedside table', 'nightstand', 'night stand'], [], ['床头柜']],
  ['cabinet', ['bedside cabinet'], ['tủ đầu giường', 'tab đầu giường', 'táp đầu giường'], []],
  ['sofa', ['sofa bed', 'sofa chair'], ['ghế sofa', 'ghế sô pha', 'ghế xô pha'], ['沙发床']],
  ['bar_table', ['bar table', 'high table'], ['bàn bar'], ['吧桌']],
  ['bar_stool', ['bar stool', 'barstool', 'bar chair', 'tabouret bar'], ['ghế bar', 'ghế quầy'], ['吧椅']],
  ['armchair', ['armchair', 'lounge chair', 'fauteuil'], ['ghế bành', 'ghế thư giãn'], ['扶手椅']],
  ['chair', ['chair', 'chairs', 'seat', 'silla', 'chaise', 'stuhl'], ['ghế'], ['椅']],
  ['sofa', ['sofa', 'sofas', 'couch', 'settee', 'loveseat'], [], ['沙发']],
  ['stool', ['stool', 'stools', 'pouf', 'ottoman', 'tabouret'], ['đôn'], ['凳']],
  ['coffee_table', ['coffee table', 'cocktail table', 'tea table'], ['bàn trà', 'bàn sofa'], ['茶几']],
  ['side_table', ['side table', 'end table'], ['bàn góc'], ['边几']],
  ['table', ['table', 'tables', 'desk', 'desks', 'workstation'], ['bàn'], ['桌']],
  ['bed', ['bed', 'beds'], ['giường'], ['床']],
  ['tall_cabinet', ['wardrobe', 'closet'], ['tủ áo', 'tủ quần áo'], ['衣柜']],
  ['shelf', ['shelf', 'shelves', 'bookcase', 'bookshelf', 'rack'], ['kệ'], ['书架', '架子']],
  ['cabinet', ['cabinet', 'cabinets', 'cupboard', 'credenza', 'sideboard', 'locker'], ['tủ'], ['柜']],
  ['counter', ['counter', 'reception desk'], ['quầy'], ['吧台']],
  ['plant', ['plant', 'plants', 'tree', 'fern', 'monstera', 'ficus', 'palm', 'bamboo', 'leaves'], ['cây', 'chậu cây'], ['植物', '绿植', '树']],
  ['rug', ['rug', 'carpet'], ['thảm'], ['地毯']],
  ['lamp', ['lamp', 'lamps', 'floor lamp'], ['đèn'], ['灯']],
];
const plain = (s) => ` ${String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase().replace(/([a-z])([0-9])/g, '$1 $2').replace(/[^a-z0-9]+/g, ' ').trim()} `;
const accented = (s) => ` ${String(s ?? '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

/** The kind a name says, or null: "JANINGE chair" -> chair, "Tủ hồ sơ" -> cabinet, "Group#12" -> null. */
export function kindOfName(name) {
  if (!name) return null;
  const a = plain(name), b = accented(name);
  // the first line of the list that fits wins: "bàn trà" is not a "bàn", "table lamp" is not a table
  for (const [kind, latin, viet, han] of WORDS) {
    if (latin.some((w) => a.includes(` ${w} `)) || viet.some((w) => b.includes(` ${w} `)) || han.some((w) => b.includes(w))) return kind;
  }
  return null;
}

/** Numbers the shape rules look at. mesh as from gather() (Z up, mm). */
export function shapeFeatures(mesh) {
  const { pts, tris, triFace } = mesh;
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (const i of tris) {
    const x = pts[i * 3], y = pts[i * 3 + 1], z = pts[i * 3 + 2];
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; if (z < z0) z0 = z; if (z > z1) z1 = z;
  }
  if (!tris.length || !(x1 > x0) || !(y1 > y0)) return null;
  const w = x1 - x0, d = y1 - y0, h = z1 - z0;
  const cell = Math.max(5, Math.max(w, d) / 72);
  const W = Math.max(1, Math.ceil(w / cell)), D = Math.max(1, Math.ceil(d / cell));
  const top = new Float32Array(W * D).fill(-1);
  let side = 0, area = 0, sloped = 0;
  const put = (x, y, z) => { const i = Math.min(W - 1, Math.max(0, Math.floor((x - x0) / cell))), j = Math.min(D - 1, Math.max(0, Math.floor((y - y0) / cell))); const k = j * W + i; if (z > top[k]) top[k] = z; };
  for (let q = 0; q < tris.length; q += 3) {
    const a = tris[q] * 3, b = tris[q + 1] * 3, c = tris[q + 2] * 3;
    const ux = pts[b] - pts[a], uy = pts[b + 1] - pts[a + 1], uz = pts[b + 2] - pts[a + 2], vx = pts[c] - pts[a], vy = pts[c + 1] - pts[a + 1], vz = pts[c + 2] - pts[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, l = Math.hypot(nx, ny, nz);
    if (l < 1e-9) continue;
    const A = l / 2, cz = Math.abs(nz) / l;
    area += A;
    if (cz < 0.2) side += A;
    if (cz > 0.15 && cz < 0.95) sloped += A;
    if (cz < 0.05) continue;
    // sample the triangle on the grid
    const n = Math.min(80, Math.max(1, Math.ceil(Math.max(Math.hypot(ux, uy), Math.hypot(vx, vy), Math.hypot(ux - vx, uy - vy)) / cell * 1.5)));
    for (let i = 0; i <= n; i++) for (let j = 0; j <= n - i; j++) {
      const s = i / n, t = j / n;
      put(pts[a] + s * ux + t * vx, pts[a + 1] + s * uy + t * vy, pts[a + 2] + s * uz + t * vz - z0);
    }
  }
  const zs = Array.from(top).filter((z) => z >= 0);
  const share = (lo, hi) => (zs.length ? zs.filter((z) => z >= lo && z <= hi).length / zs.length : 0);
  // the height, in a range, around which most of the plan lies
  const level = (lo, hi, band = 45) => {
    let best = 0, at = 0;
    for (let z = lo; z <= hi; z += 15) { const s = share(z - band, z + band); if (s > best + 1e-9) { best = s; at = z; } }
    return { share: best, at };
  };
  return { a: Math.max(w, d), b: Math.min(w, d), h, cover: zs.length / (W * D), share, level, side: side / (2 * (w + d) * Math.max(h, 1)), sloped: area ? sloped / area : 0, faces: triFace.length ? triFace[triFace.length - 1] + 1 : 0 };
}

/** The kind of a piece from its shape, or null. lift: height of its underside above the floor (mm). */
export function kindOfShape(f, lift = 0) {
  if (!f) return null;
  const { a, b, h } = f;
  const topShare = f.share(h - 45, h + 1);
  if (h <= 60 && lift >= 600 && lift <= 1150) return a >= 600 && b >= 350 && f.cover > 0.6 ? 'table_top' : null;
  if (b <= 60 && h >= 250 && a >= 300) return 'panel';
  if (lift > 300) {
    if (b <= 150 && a >= 400 && h >= 250) return 'panel';
    if (lift >= 600 && lift <= 1150 && h <= 800 && a <= 1000) return 'desk_item'; // a screen, a printer: it stands on a table
    return lift >= 1150 && b >= 200 && b <= 500 && a >= 400 && h >= 250 && f.side >= 0.6 ? 'wall_cabinet' : null;
  }
  if (h <= 45) return a >= 900 && b >= 600 && f.cover > 0.6 ? 'rug' : null;
  if (f.side >= 0.8 && topShare >= 0.8 && a <= 700 && b >= 250 && b <= 500 && h >= 450 && h <= 760) return 'pedestal';
  // something to sit on: a seat with a back higher than it over a smaller part of the plan
  if (h >= 600 && h <= 1350) {
    const seat = f.level(330, 560, 60), above = f.share(seat.at + 150, h + 1);
    if (seat.share >= 0.3 && above >= 0.03 && above <= 0.62) {
      if (a <= 760) return 'chair';
      if (a <= 1200 && b >= 550) return 'armchair';
      if (b >= 1250 && a >= 1700 && seat.share >= 0.5) return 'bed';
      if (a <= 3600 && b >= 600 && b <= 1250) return 'sofa';
    }
    const high = f.level(580, 850, 60);
    if (a <= 620 && f.side < 0.62 && high.share >= 0.35 && (h - high.at < 60 || f.share(high.at + 120, h + 1) <= 0.5)) return h <= 650 ? 'stool' : 'bar_stool';
  }
  // a table top with something on it or a chair at it: a desk drawn with its chair, a row of desks with screens
  if (h >= 800 && h <= 1500 && a >= 1000 && b >= 550 && f.level(690, 790, 40).share >= 0.35) return 'workstation';
  if (a >= 1800 && a <= 2400 && b >= 800 && b <= 2200 && h >= 250 && h <= 700 && f.level(250, 700, 60).share >= 0.7) return 'bed';
  if (f.sloped >= 0.55 && f.faces >= 200 && h >= 200 && a <= 3000) return 'plant';
  // a top over legs or a base; a box closed on all sides is a cabinet
  if (topShare >= 0.6 && f.side < 0.62) {
    if (a <= 560 && h >= 350 && h <= 520 && b >= 250) return 'stool';
    if (h >= 220 && h <= 580) return a <= 650 ? 'side_table' : 'coffee_table';
    if (h > 580 && h <= 840) return 'table';
    if (h > 840 && h <= 1200 && b >= 350) return 'bar_table';
  }
  if (h >= 900 && b <= 130 && a >= 500) return 'panel';
  if (h >= 1150 && a <= 700 && b <= 700 && f.side < 0.35) return 'lamp';
  if (b >= 180 && b <= 1000 && f.side >= 0.62) {
    if (h >= 1600 && a >= 350) return 'tall_cabinet';
    if (h >= 820 && h <= 1250 && a >= 1800 && b >= 450) return 'counter';
    if (h >= 350 && h < 1600 && a >= 300) return 'cabinet';
  }
  if (h >= 1000 && b >= 180 && b <= 650 && a >= 500) return 'shelf';
  return null;
}

/**
 * The guess for one piece. names: [{ name, share }] of the piece and its parts, share = part of the plan of the piece the
 * part covers (a name on a small part - "table lamp" on a desk - says nothing about the whole).
 */
export function guessPiece(names, mesh, lift) {
  for (const n of names) {
    if (n.share < 0.4) continue;
    const kind = kindOfName(n.name);
    if (kind) return { kind, by: 'name' };
  }
  const kind = kindOfShape(shapeFeatures(mesh), lift);
  return kind ? { kind, by: 'shape' } : null;
}
