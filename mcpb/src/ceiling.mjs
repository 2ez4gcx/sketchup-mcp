// The ceiling of a model as a reflected ceiling plan (plan_symbols ceiling=true): the lights, air outlets, sprinklers and
// other things that hang from the ceiling, the lines of the ceiling itself (outlines, steps, drops, bulkheads) and the
// height of each part of it. Seen from below, but not mirrored: it lies over the floor plan.
// Pure functions on the tree of the bridge, like plansymbols.mjs.
import {
  ID, mul, boxOf, near, tagCode, junkName, fillBounds, gather, buildSymbol, hasWord, words, bare, fold, wordKind, codeOfName, ARCH_CODES,
} from './plansymbols.mjs';
import { kindOfName } from './pieceguess.mjs';
import { cutLine, lowestOver } from './trimlines.mjs';

// ---------------------------------------------------------------- names
export const CEILING_NAMES = {
  downlight: { en: 'DOWNLIGHT', vi: 'DEN_AM_TRAN' }, spotlight: { en: 'SPOTLIGHT', vi: 'DEN_ROI' }, track_light: { en: 'TRACK_LIGHT', vi: 'DEN_RAY' },
  pendant: { en: 'PENDANT', vi: 'DEN_THA' }, chandelier: { en: 'CHANDELIER', vi: 'DEN_CHUM' }, linear_light: { en: 'LINEAR_LIGHT', vi: 'DEN_THANH' },
  light_strip: { en: 'LED_STRIP', vi: 'LED_DAY' }, light_panel: { en: 'LIGHT_PANEL', vi: 'DEN_PANEL' }, wall_light: { en: 'WALL_LIGHT', vi: 'DEN_TUONG' },
  exit_sign: { en: 'EXIT_SIGN', vi: 'DEN_EXIT' }, light: { en: 'LIGHT', vi: 'DEN' }, diffuser: { en: 'AIR_GRILLE', vi: 'MIENG_GIO' },
  ac_unit: { en: 'AC_UNIT', vi: 'DIEU_HOA' }, fan: { en: 'CEILING_FAN', vi: 'QUAT_TRAN' }, exhaust_fan: { en: 'EXHAUST_FAN', vi: 'QUAT_HUT' },
  sprinkler: { en: 'SPRINKLER', vi: 'DAU_PHUN' }, detector: { en: 'DETECTOR', vi: 'DAU_BAO' }, speaker: { en: 'SPEAKER', vi: 'LOA' },
  camera: { en: 'CAMERA', vi: 'CAMERA' }, wifi: { en: 'WIFI_AP', vi: 'WIFI' }, projector: { en: 'PROJECTOR', vi: 'MAY_CHIEU' }, hatch: { en: 'ACCESS_PANEL', vi: 'NAP_THAM' },
};
// the layers of AutoCAD MCP
export const CEILING_LAYERS = {
  light: 'E-LITE', light_strip: 'E-LITE-STRP', exit_sign: 'F-EXIT', diffuser: 'M-DIFF', ac_unit: 'M-EQPM', fan: 'M-EQPM', exhaust_fan: 'M-EQPM',
  sprinkler: 'F-SPRN-HEAD', detector: 'F-ALRM', speaker: 'E-COMM', camera: 'E-COMM', wifi: 'E-COMM', projector: 'E-COMM', hatch: 'A-CLNG',
  LT: 'E-LITE', EQ: 'A-EQPM', loose: 'A-CLNG', ceiling: 'A-CLNG', level: 'A-ANNO-SYMB',
};
const LIGHTS = new Set(['downlight', 'spotlight', 'track_light', 'pendant', 'chandelier', 'linear_light', 'light_panel', 'wall_light', 'light']);

// most specific first; Latin words without accents, Vietnamese ones with them
const WORDS = [
  ['exit_sign', ['exit', 'exit sign', 'emergency light'], ['đèn thoát hiểm', 'đèn thoát nạn', 'đèn sự cố', 'đèn chỉ dẫn']],
  ['light_strip', ['led strip', 'led strips', 'strip light', 'strip lights', 'light strip', 'cove light', 'cove lighting', 'led tape', 'led profile'], ['led dây', 'dây led', 'đèn hắt', 'led hắt', 'hắt trần', 'hắt khe']],
  ['wall_light', ['wall light', 'wall lights', 'wall lamp', 'sconce', 'sconces'], ['đèn tường', 'đèn vách', 'đèn gắn tường']],
  ['track_light', ['track light', 'track lights', 'tracklight', 'track lighting', 'rail light', 'light track', 'magnetic track'], ['đèn ray', 'đèn rọi ray', 'ray nam châm', 'ray đèn', 'thanh ray']],
  ['downlight', ['downlight', 'downlights', 'down light', 'down lights', 'recessed light', 'recessed lights'], ['đèn âm trần', 'đèn lon', 'đèn mắt trâu', 'đèn mắt ếch']],
  ['spotlight', ['spotlight', 'spotlights', 'spot light', 'spot lights', 'spot', 'spots'], ['đèn rọi', 'đèn chiếu điểm']],
  ['chandelier', ['chandelier', 'chandeliers'], ['đèn chùm']],
  ['pendant', ['pendant', 'pendants', 'pendant light', 'pendant lamp', 'hanging lamp', 'hanging light', 'suspension lamp'], ['đèn thả', 'đèn treo']],
  ['light_panel', ['light panel', 'panel light', 'led panel', 'troffer'], ['đèn panel', 'đèn tấm', 'đèn máng']],
  ['linear_light', ['linear light', 'linear lights', 'tube light', 'led tube', 'batten light', 'fluorescent'], ['đèn tuýp', 'đèn thanh', 'led thanh', 'đèn huỳnh quang']],
  ['fan', ['ceiling fan', 'ceiling fans'], ['quạt trần']],
  ['exhaust_fan', ['exhaust fan', 'extractor fan', 'extract fan', 'ventilation fan'], ['quạt hút', 'quạt thông gió', 'quạt âm trần']],
  ['ac_unit', ['air conditioner', 'air conditioning', 'aircon', 'ac unit', 'ac cassette', 'cassette', 'fcu', 'fan coil', 'fan coil unit'], ['điều hòa', 'điều hoà', 'máy lạnh', 'dàn lạnh']],
  ['diffuser', ['diffuser', 'diffusers', 'air grille', 'grille', 'grilles', 'air outlet', 'air vent', 'supply air', 'return air', 'louver', 'louvre'], ['miệng gió', 'cửa gió', 'lưới gió', 'khe gió', 'gió hồi', 'gió cấp']],
  ['sprinkler', ['sprinkler', 'sprinklers', 'splinker', 'sprinker', 'springkler'], ['đầu phun', 'đầu chữa cháy']],
  ['detector', ['smoke detector', 'heat detector', 'detector', 'detectors', 'smoke alarm', 'fire alarm'], ['đầu báo', 'báo khói', 'báo cháy', 'báo nhiệt']],
  ['speaker', ['speaker', 'speakers', 'loudspeaker'], ['loa']],
  ['camera', ['camera', 'cameras', 'cctv'], []],
  ['wifi', ['wifi', 'access point'], []],
  ['projector', ['projector'], ['máy chiếu']],
  ['hatch', ['access panel', 'access hatch', 'access door', 'inspection hatch'], ['nắp thăm', 'lỗ thăm', 'cửa thăm']],
  ['light', ['light', 'lights', 'lamp', 'lamps', 'luminaire', 'luminaires', 'lighting'], ['đèn']],
];
const accented = (s) => ` ${String(s ?? '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

/** What a name says a thing on the ceiling is, or null: "LT-02 Đèn âm trần 9W" -> downlight, "FCU 01" -> ac_unit. */
export function ceilingKindOfName(name) {
  if (!name) return null;
  const s = String(name);
  let kind = known.get(s);
  if (kind === undefined) {
    if (known.size > 50000) known.clear();
    known.set(s, kind = readKind(s));
  }
  return kind;
}
const known = new Map();
// "light oak", "light grey" are colours
const PALE = / light (?=(?:grey|gray|oak|wood|brown|blue|green|beige|walnut|pink|yellow|cream|stone|marble|concrete|fabric|metal|steel|ash|maple|birch|teak|veneer|cherry|pine|cedar|beech|elm|mahogany|rosewood|bamboo|timber|plywood|mdf|laminate|leather|linen|rattan|granite|terrazzo|gold|tan|khaki|olive|red|orange|purple|colou?r|colou?red|finish|weight|duty) )/g;
function readKind(name) {
  const a = words(name).replace(PALE, ' '), b = accented(name);
  for (const [kind, latin, viet] of WORDS) if (latin.some((w) => a.includes(` ${w} `)) || viet.some((w) => b.includes(` ${w} `))) return kind;
  return /灯/.test(name) ? 'light' : null;
}
// the words of a name without its code and its numbers: "LT-02 Đèn tủ 9W" -> den, tu
const nameWords = (name) => words(name).trim().split(' ').filter((w) => w && !/^\d+[a-z]{0,2}$/.test(w) && !/^(lt|eq|cl|co|fn|jn)$/.test(w));
const LAMP_FIRST = new Set(['den', 'led', 'light', 'lights', 'lamp', 'lamps', 'strip', 'lighting', 'luminaire', 'luminaires']);
const LAMP_LAST = new Set(['light', 'lights', 'lamp', 'lamps', 'strip', 'strips', 'lighting', 'luminaire', 'luminaires']);
const NO_LAMP = ['mirror', 'mirrors', 'guong', 'picture', 'pictures', 'tranh', 'headboard'];
// what follows one of these only says where a thing is or what it has: "Dropped ceiling over dining table", "Trần WC có đèn hắt"
const JOIN = new Set(['over', 'above', 'under', 'below', 'beneath', 'for', 'with', 'in', 'of', 'at', 'to', 'and', 'near', 'by', 'from',
  'trên', 'dưới', 'cho', 'có', 'và', 'kèm', 'với', 'trong', 'tại', 'ở', 'tren', 'duoi', 'co', 'va', 'kem', 'voi']);
/** The words of a name up to the first of those, without its code and its numbers. */
function headWords(name) {
  const w = accented(name).trim().split(' ').filter((x) => x && !/^\d/.test(x));
  while (w.length > 1 && /^(lt|eq|cl|co|fn|jn)$/.test(w[0])) w.shift();
  const i = w.findIndex((x, k) => k > 0 && JOIN.has(x));
  return i < 0 ? w : w.slice(0, i);
}
/** Is a name with a word for a lamp in it that of a lamp? "Đèn tủ bếp", "Cabinet light": yes; "Gương đèn LED", "Tủ bếp có led dây", "Light teak cabinet": no. */
function lampHead(name) {
  const w = nameWords(name), last = headWords(name).pop() ?? '';
  // (an English name ends with the thing itself)
  if (w[0] !== 'den' && /^[a-z]+$/.test(last) && !/[^\x00-\x7f]/.test(name)) {
    const kind = kindOfName(last);
    if ((kind && kind !== 'lamp' && kind !== 'plant') || NO_LAMP.includes(last)) return false;
  }
  return LAMP_FIRST.has(w[0]) || (LAMP_LAST.has(w[w.length - 1]) && !w.some((x) => ['with', 'and', 'co', 'va', 'kem'].includes(x)));
}
/** The kind for a thing in the model: furniture with a light in it, or in a light colour, is not one. */
function saysOf(name) {
  const kind = ceilingKindOfName(name);
  if (kind !== 'light' && kind !== 'light_strip') return kind;
  const piece = kindOfName(name);
  return ((piece && piece !== 'lamp') || hasWord(name, NO_LAMP)) && !lampHead(name) ? null : kind;
}

/** The kind from the sizes of a thing without a telling name (mm), or null. */
export function ceilingKindOfSize([sx, sy, h], code) {
  const a = Math.max(sx, sy), b = Math.min(sx, sy);
  if (code === 'EQ') return null;
  if (a <= 260 && b >= 0.7 * a && h <= 260) return 'downlight';
  if (b <= 200 && a >= 400 && a >= 4 * b && h <= 250) return 'linear_light';
  if (h >= 600 && a <= 1500) return 'pendant';
  return code === 'LT' ? 'light' : null;
}

export const ceilingLayer = (kind, code, layers) => layers?.[kind] ?? (LIGHTS.has(kind) ? layers?.light : undefined) ?? layers?.[code]
  ?? CEILING_LAYERS[kind] ?? (LIGHTS.has(kind) ? CEILING_LAYERS.light : null) ?? CEILING_LAYERS[code] ?? layers?.loose ?? CEILING_LAYERS.loose;

// ---------------------------------------------------------------- finding the things on the ceiling
const BOARD_WORDS = ['ceiling', 'ceilings', 'tran', 'beam', 'beams', 'dam', 'bulkhead', 'soffit', 'cornice', 'coving', 'phao', 'giat cap', 'coffer'];
const SLAB_WORDS = ['floor', 'floors', 'san', 'slab', 'roof', 'mai'];
const isBoard = (name) => !!name && hasWord(bare(name), BOARD_WORDS);
// "Trần gỗ", "Bedroom ceiling": a ceiling; "Tủ sát trần" is a cupboard
function boardHead(name) {
  const w = headWords(name), t = words(w.join(' '));
  if (/^ceilings?$/.test(w[0]) && kindOfName(w.join(' ')) && (w.length === 2 || /^(height|high|hung|mounted)$/.test(w[1]))) return false; // "Ceiling height wardrobe"
  return BOARD_WORDS.some((b) => t.startsWith(` ${b} `)) || /^(ceilings?|soffit|bulkhead|coffer)$/.test(w[w.length - 1] ?? '');
}
// a Vietnamese name starts with the thing itself: "Hạ trần khu bàn ăn" is a ceiling, "Tủ sát trần" a cupboard (also written "Tu sat tran")
const TU = /^(tu|ke|ban|ghe|giuong|rem|quay) /;
const furnitureName = (name) => kindOfName(name) ?? (!/[^\x00-\x7f]/.test(name) && / tran /.test(words(name)) && TU.test(headWords(name).join(' ')) ? 'cabinet' : null);
function boardName(name) {
  if (boardHead(name) || !furnitureName(name)) return true;
  const w = headWords(name), i = w.findIndex((x) => x === 'trần');
  return i > 0 && !kindOfName(w.slice(0, i).join(' '));
}
// "Ceiling LED strip", "Ceiling fan", "Đèn trần": a thing on the ceiling; "Trần WC có đèn hắt", "Corridor ceiling with LED strip": a ceiling
const ENGLISH_BOARD = /^(ceilings?|beams?|bulkhead|soffit|cornice|coving|coffer)$/;
function thingHead(name) {
  const w = headWords(name);
  let i = w.length - 1;
  while (i >= 0 && !ENGLISH_BOARD.test(w[i])) i--;
  if (i >= 0 && i < w.length - 1) {
    const rest = w.slice(i + 1).join(' ');
    if (ceilingKindOfName(rest) || hasWord(rest, ['fan', 'fans', 'vent', 'vents', 'led', 'track', 'strip', 'spot'])) return true;
  }
  return lampHead(name);
}
const LONG = new Set(['light_strip', 'track_light', 'linear_light']);
const DEFAULTS = { z_from: 0, low: 2000, hang: 1200, z_top: 4500, min_size: 40, max_size: 3200, gap: 60, codes: ['LT', 'EQ'] };

/** How wide a thing would be as a strip laid once round its box (mm): a loop of LED strip is narrow, a board with lamps in it is not. */
export function stripWidth({ pts, tris }) {
  let area = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let q = 0; q < tris.length; q += 3) {
    const [a, b, c] = [tris[q] * 3, tris[q + 1] * 3, tris[q + 2] * 3];
    area += Math.abs((pts[b] - pts[a]) * (pts[c + 1] - pts[a + 1]) - (pts[b + 1] - pts[a + 1]) * (pts[c] - pts[a])) / 2;
    for (const i of [a, b, c]) { x0 = Math.min(x0, pts[i]); x1 = Math.max(x1, pts[i]); y0 = Math.min(y0, pts[i + 1]); y1 = Math.max(y1, pts[i + 1]); }
  }
  return area ? area / 4 / (x1 - x0 + y1 - y0) : 0;
}

/** The groups of boxes that overlap or nearly touch on the plan, whatever their heights: how many things stand apart. */
function apart(boxes, gap) {
  const flat = boxes.map((b) => [b[0], b[1], 0, b[3], b[4], 0]);
  const root = flat.map((_, i) => i);
  const find = (i) => { while (root[i] !== i) i = root[i] = root[root[i]]; return i; };
  for (let i = 0; i < flat.length; i++) for (let j = i + 1; j < flat.length; j++) if (near(flat[i], flat[j], gap)) root[find(i)] = find(j);
  return new Set(root.map((_, i) => find(i))).size;
}

/**
 * The things that hang from the ceiling, in the form of findItems, and the parts of the ceiling:
 * { items, parts (own geometry only), slabs (floors and roofs above: the ceiling where there is no other), skipped, holders, options }.
 * widths: Map from a definition to its stripWidth; ask: the definitions whose name leaves open whether they are a strip of
 * light or a ceiling, { def, t } (without a width they are taken for a strip).
 */
export function findCeiling(tree, options = {}, widths = null) {
  const given = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined && v !== null));
  const o = { ...DEFAULTS, ...given };
  o.codes = o.codes.map((c) => String(c).toUpperCase());
  const codes = new Set(o.codes);
  const hidden = !!o.include_hidden;
  fillBounds(tree, hidden);
  const items = [], parts = [], slabs = [], holders = [];
  const skipped = { hidden: 0, architecture: 0, furniture: 0, excluded_name: 0, excluded: [], above: 0, below: 0, small: 0, low: [], large: [], empty: 0 };
  const lowTag = [], ask = [];
  const list = (key, k, name, size) => { if (skipped[key].length < 30) skipped[key].push({ id: k.id, name: name || '', size }); else skipped[`${key}_more`] = (skipped[`${key}_more`] ?? 0) + 1; };
  const visible = (d) => d.kids.filter((k) => !k.hid || hidden);
  // (a word in Chinese has no spaces round it)
  const has = (text, p) => (/[^\x00-\x7f]/.test(fold(p)) ? fold(text).includes(fold(p)) : words(p).trim() !== '' && words(text).includes(words(p).trim()));
  const wanted = (pats) => { const l = (pats ?? []).filter((p) => fold(p)); return l.length ? (text) => l.some((p) => has(text, p)) : null; };
  const wantName = wanted(o.names), wantTag = wanted(o.tags), notName = (o.exclude_names ?? []).filter(Boolean);
  const explicit = !!(wantName || wantTag);
  const zLow = o.z_from + o.low, zHang = o.z_from + o.hang;

  // the floors above: what stands on one of them does not belong to this ceiling (a gallery covers a part of the plan only)
  const cap = o.z_from + o.z_top;
  const decks = [];
  if (given.z_top === undefined) {
    (function look(kids, pt, upTag, depth) {
      if (depth > 40) return;
      for (const k of kids) {
        const d = tree.defs[k.def];
        if (!d?.b || (k.hid && !hidden)) continue;
        const t = mul(pt, k.t), b = boxOf(d.b, t);
        if (b[5] < zLow || b[2] > cap) continue;
        const own = k.tag && k.tag !== 'Untagged' && k.tag !== 'Layer0' ? k.tag : null;
        const name = k.name || (d.group ? '' : d.name);
        const code = tagCode(own ?? upTag);
        const floor = code === 'FL' || codeOfName(name)?.code === 'FL' || (code !== 'CL' && code !== 'CO' && hasWord(bare(name ?? ''), ['floor', 'san', 'slab']) && !isBoard(name) && !ceilingKindOfName(name));
        if (floor && b[5] - b[2] <= 600 && b[2] >= zLow && Math.min(b[3] - b[0], b[4] - b[1]) >= 1000) { decks.push(b); continue; }
        look(d.kids, t, own ?? upTag, depth + 1);
      }
    })(tree.roots ?? [], ID, null, 0);
  }
  o.z_roof = cap + 600;
  o.z_deck = decks.length ? Math.max(...decks.map((d) => d[5])) + 1 : o.z_roof;
  const over = (b) => {
    if (b[2] >= cap) return true;
    const x = (b[0] + b[3]) / 2, y = (b[1] + b[4]) / 2, wide = Math.max(b[3] - b[0], b[4] - b[1]) > o.max_size;
    return decks.some((d) => b[2] >= d[5] - 1 && x >= d[0] - 50 && x <= d[3] + 50 && y >= d[1] - 50 && y <= d[4] + 50
      && (!wide || (b[0] >= d[0] - 500 && b[1] >= d[1] - 500 && b[3] <= d[3] + 500 && b[4] <= d[4] + 500)));
  };

  // quiet: inside a wall unit or another thing that stands on the floor only what has a tag or a telling name counts
  function visit(k, pt, path, depth, upName, upTag, state) {
    if (k.hid && !hidden) { skipped.hidden++; return; }
    const def = tree.defs[k.def];
    if (!def?.b) { skipped.empty++; return; }
    if (depth > 60) return;
    const t = mul(pt, k.t), box = boxOf(def.b, t);
    const size = [box[3] - box[0], box[4] - box[1], box[5] - box[2]].map(Math.round);
    const [sx, sy, sz] = size;
    const shown = k.name || (def.group ? '' : def.name) || '';
    const own = junkName(shown) ? '' : shown;
    const given = o.items === 'as_given' && depth === 0;
    if (!given && box[5] <= zLow) { skipped.below++; return; }
    if (!given && over(box)) { skipped.above++; return; }
    const ownTag = k.tag && k.tag !== 'Untagged' && k.tag !== 'Layer0' ? k.tag : null;
    const tag = ownTag ?? upTag;
    const code = tagCode(ownTag), eff = code ?? tagCode(tag);
    const here = [...path, shown];
    const kids = visible(def);
    const hangs = box[2] >= zHang;
    const node = (kind) => ({ id: k.id, def: k.def, t, path: here, name: own || upName || '', named: !!own, source_name: shown, tag: tag || null, code: eff, box, size, kind });
    const boxes = () => { const l = kids.map((c) => tree.defs[c.def]?.b && boxOf(tree.defs[c.def].b, mul(t, c.t))).filter(Boolean); if (def.ob) l.push(boxOf(def.ob, t)); return l; };
    const down = (why, next = state) => {
      if (why) holders.push({ id: k.id, name: own, why, pieces: kids.length });
      if (def.nf && def.ob) {
        const b = boxOf(def.ob, t), w = b[3] - b[0], d = b[4] - b[1];
        if (next.board || (!next.quiet && b[2] >= zLow && b[5] - b[2] <= 1200 && Math.min(w, d) >= 900)) parts.push({ id: k.id, def: k.def, t, box: b, name: own || upName || '', tag });
      }
      skipped.hidden += def.kids.length - kids.length;
      for (const c of kids) visit(c, t, here, depth + 1, own || upName, tag, next);
    };
    // one thing, or a group of things that carries their tag or name
    const take = (kind) => {
      if (kids.length > 1 && apart(boxes(), o.gap) > 1 && (def.group || Math.max(sx, sy) > o.max_size)) {
        if (eff && codes.has(eff)) lowTag.push(k.id);
        for (const c of kids) visit(c, t, here, depth + 1, own || upName, tag, { ...state, quiet: false, item: kind });
        return;
      }
      if (Math.max(sx, sy) < o.min_size) { skipped.small++; return; }
      items.push(node(kind));
    };
    if (notName.length && own && notName.some((w) => (/[^\x00-\x7f]/.test(fold(w)) ? has(own, w) : hasWord(own, [bare(w)])))) { skipped.excluded_name++; list('excluded', k, own, size); return; }
    if (explicit) {
      if ((wantName && (wantName(k.name) || (!def.group && wantName(def.name)))) || (wantTag && ownTag && wantTag(ownTag))) { take('named'); return; }
    }
    if (given) { items.push(node('given')); return; }
    if (state.item) { take(state.item); return; } // a part of a tagged group that was opened
    // a tag without a code can say it as well: "Lighting", "Ceiling"
    let says = saysOf(own) ?? (tag && !tagCode(tag) ? saysOf(tag) : null);
    if (own && says && isBoard(own) && !thingHead(own)) {
      const long = LONG.has(says) && sz <= 300, head = boardHead(own);
      let strip = false;
      if (long && !(strip = Math.min(sx, sy) <= 200)) {
        const w = widths?.get(k.def);
        if (w === undefined) ask.push({ def: k.def, t });
        strip = w === undefined || w <= (head ? 100 : 250);
      }
      if (!strip && (head || long)) says = null;
    }
    if (!explicit && eff && codes.has(eff)) {
      // (a range hood or a television on EQ is not on the ceiling, a camera or an air conditioner can hang lower)
      const known = says ?? saysOf(tag);
      if (box[2] >= (eff === 'EQ' && !known ? zLow : zHang)) take('tag');
      else if (kids.length && (Math.max(sx, sy) > o.max_size || (kids.length > 1 && apart(boxes(), o.gap) > 1))) down(Math.max(sx, sy) > o.max_size ? 'large' : 'apart', { ...state, quiet: true }); // a whole circuit, from the floor lamp to the ceiling
      else if ((eff !== 'EQ' || known) && box[2] > o.z_from + 150) take('tag'); // one long pendant
      else skipped.below++;
      return;
    }
    if (code === 'CL' || code === 'CO') { down(null, { board: true, quiet: true }); return; }
    if (code && ['FN', 'JN', 'SN', 'DE'].includes(code) && !codes.has(code)) { skipped.furniture++; return; }
    const word = bare(own);
    if (code && ARCH_CODES.includes(code)) {
      // of the building only beams and slabs show on a ceiling plan
      if (code === 'FL' || hasWord(word, SLAB_WORDS)) { slabs.push({ id: k.id, def: k.def, t, box, name: own, tag, whole: true }); return; }
      if (hasWord(word, BOARD_WORDS) && box[2] >= zLow) { down(null, { board: true, quiet: true }); return; }
      skipped.architecture++;
      return;
    }
    // ("Light grey ceiling" is a ceiling: a lamp is not that wide)
    if (Number.isInteger(o.depth) && !explicit) {
      if (depth < o.depth && kids.length) { down(null, state); return; }
      if (hangs && !boardHead(own)) items.push(node('depth')); else skipped.below++;
      return;
    }
    // (a loop of LED strip is as wide as the tray it lies in)
    if (says && hangs && !explicit && (Math.min(sx, sy) <= 1500 || (LONG.has(says) && sz <= 300)) && !(says === 'light' && hasWord(word, ['ceiling', 'tran']) && Math.max(sx, sy) > 2000)) { take('name'); return; }
    if (state.board) { down(null, state); return; }
    const named = codeOfName(own);
    // (a sloped ceiling can start low)
    if (named?.code === 'CL' || (own && !says && isBoard(own) && Math.max(sx, sy) >= 600 && boardName(own) && (box[2] >= zLow || (box[2] > o.z_from + 300 && hasWord(word, ['ceiling', 'ceilings', 'tran']))))) { down(null, { board: true, quiet: true }); return; }
    const furniture = own && !says && furnitureName(own);
    if (own && sz <= 800 && box[2] >= zLow && Math.max(sx, sy) >= 1500 && !(furniture && Math.max(sx, sy) <= o.max_size) && (named?.code === 'FL' || hasWord(word, SLAB_WORDS))) {
      if (!kids.length || !visibleLights(def, 0)) { slabs.push({ id: k.id, def: k.def, t, box, name: own, tag, whole: true }); return; }
    }
    if (furniture && Math.max(sx, sy) <= o.max_size) { skipped.furniture++; return; }
    if (own && !says && ['wall', 'door', 'column', 'glass', 'curtain', 'stair'].includes(wordKind(own)) && Math.min(sx, sy) <= 600) { skipped.architecture++; return; }
    if (!hangs) {
      if (!kids.length) { skipped.below++; return; }
      // a room or a storey is opened; in a wardrobe or a wall unit only named and tagged things are looked for
      down(Math.max(sx, sy) > o.max_size ? 'large' : null, Math.min(sx, sy) < 1000 ? { quiet: true } : state);
      return;
    }
    if (Math.max(sx, sy) > o.max_size) {
      if (kids.length) { down('large'); return; }
      if (box[2] >= zLow && sz <= 1200 && Math.min(sx, sy) >= 900) { (sz >= 80 && !own ? slabs : parts).push({ id: k.id, def: k.def, t, box, name: own, tag, whole: true }); return; }
      if (!state.quiet) list('large', k, shown, size);
      return;
    }
    if (kids.length > 1 && apart(boxes(), o.gap) > 1) { down('apart'); return; }
    if (state.quiet || explicit) { if (kids.length) down(null); return; }
    if (def.nf + def.ne === 0 && !kids.length) { skipped.empty++; return; }
    if (Math.max(sx, sy) < o.min_size || size.slice().sort((p, q) => p - q)[1] < 20) { skipped.small++; return; }
    // a flat board without a name: a part of the ceiling; a thing that hangs lower may be a wall cabinet: the user says
    if (sz <= 60 && Math.min(sx, sy) >= 900) { parts.push({ id: k.id, def: k.def, t, box, name: '', tag, whole: true }); return; }
    if (box[2] < zLow) { list('low', k, shown, size); return; }
    items.push(node('shape'));
  }
  // does a slab hold lights? (a storey named "Floor 2 slab" with its lights inside)
  function visibleLights(def, depth) {
    return depth < 6 && def.kids.some((c) => (!c.hid || hidden) && (codes.has(tagCode(c.tag)) || ceilingKindOfName(c.name) || (tree.defs[c.def] && visibleLights(tree.defs[c.def], depth + 1))));
  }
  for (const r of tree.roots ?? []) visit(r, ID, [], 0, '', null, {});
  // what lies over a floor without a name, or stands on a ceiling, belongs to the storey above (over an open ceiling there
  // are ducts and lamps one sees from below)
  const lies = (i, p, by) => { const x = (i.box[0] + i.box[3]) / 2, y = (i.box[1] + i.box[4]) / 2; return x > p.box[0] && x < p.box[3] && y > p.box[1] && y < p.box[4] && by(i.box[2] - p.box[5]); };
  let found = items.filter((i) => {
    const up = i.kind === 'shape' ? slabs.some((p) => lies(i, p, (d) => d >= -5)) || parts.some((p) => lies(i, p, (d) => d >= -5 && d <= 50))
      : i.kind !== 'given' && i.kind !== 'named' && slabs.some((p) => p.box[5] - p.box[2] >= 80 && lies(i, p, (d) => d >= -5 && d <= 50));
    if (up) skipped.above++;
    return !up;
  });
  if (o.within) {
    const [ax, ay, bx, by] = frame(o.within);
    const all = found.length;
    found = found.filter((i) => { const x = (i.box[0] + i.box[3]) / 2, y = (i.box[1] + i.box[4]) / 2; return x >= ax && x <= bx && y >= ay && y <= by; });
    skipped.outside = all - found.length;
  }
  for (const key of ['low', 'large', 'excluded']) if (!skipped[key].length) delete skipped[key];
  return { items: found, parts, slabs, skipped, holders: holders.slice(0, 60), building: [], options: o, opened: lowTag, ask };
}
const frame = (w) => [Math.min(w[0], w[2]), Math.min(w[1], w[3]), Math.max(w[0], w[2]), Math.max(w[1], w[3])];

// ---------------------------------------------------------------- the ceiling itself
/** A mesh turned upside down: what lay lowest is now on top, so a view from above shows what is seen from below. */
export function upsideDown(mesh) {
  const pts = Float64Array.from(mesh.pts);
  for (let i = 2; i < pts.length; i += 3) pts[i] = -pts[i];
  return { ...mesh, pts };
}

/** The faces of several parts, as one mesh, from height z0 to z1. */
function joinMeshes(list, z0, z1) {
  const pts = [], tris = [], triFace = [], edges = [];
  let faces = 0;
  for (const m of list) {
    const base = pts.length / 3;
    for (const v of m.pts) pts.push(v);
    const ok = (i) => m.pts[i * 3 + 2] >= z0 && m.pts[i * 3 + 2] <= z1;
    const slope = (q) => {
      const [a, b, c] = [0, 1, 2].map((i) => { const p = m.tris[q + i] * 3; return [m.pts[p], m.pts[p + 1], m.pts[p + 2]]; });
      if (Math.max(a[2], b[2], c[2]) <= z0 || Math.min(a[2], b[2], c[2]) >= z1) return false;
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      return Math.abs(n[2]) > 0.15 * Math.hypot(...n);
    };
    const sloped = new Set();
    for (let q = 0; q < m.tris.length; q += 3) {
      if (!ok(m.tris[q]) || !ok(m.tris[q + 1]) || !ok(m.tris[q + 2])) { if (!slope(q)) continue; sloped.add(m.triFace[q / 3]); }
      tris.push(base + m.tris[q], base + m.tris[q + 1], base + m.tris[q + 2]);
      triFace.push(faces + m.triFace[q / 3]);
    }
    for (let q = 0; q < m.edges.length; q += 5) {
      if ((ok(m.edges[q]) && ok(m.edges[q + 1])) || sloped.has(m.edges[q + 3]) || sloped.has(m.edges[q + 4])) edges.push(base + m.edges[q], base + m.edges[q + 1], m.edges[q + 2], m.edges[q + 3] < 0 ? -1 : faces + m.edges[q + 3], m.edges[q + 4] < 0 ? -1 : faces + m.edges[q + 4]);
    }
    faces += m.faces;
  }
  // only the points in use: the height range of the mesh is that of the ceiling
  const map = new Map(), out = [];
  const at = (i) => { let n = map.get(i); if (n === undefined) { n = out.length / 3; map.set(i, n); out.push(pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]); } return n; };
  const T = tris.map(at);
  for (let q = 0; q < edges.length; q += 5) { edges[q] = at(edges[q]); edges[q + 1] = at(edges[q + 1]); }
  return { pts: Float64Array.from(out), tris: Int32Array.from(T), triFace: Int32Array.from(triFace), edges, faces };
}

/** The parts of the ceiling at one height each: [{ height, height_max?, area_m2, at }], the largest first. */
export const ceilingLevels = (mesh, zFrom, blocks = [], within = null) => regionsOf(mesh, zFrom, blocks, within).levels;

/**
 * The same, with cover(x, y, z): the places where something else hangs lower. rooms: only what is left wider than a wall
 * counts; near(x, y) says whether a point belongs to it. blocks: { box, loops? } of the lamps, no place for a text.
 */
function regionsOf(mesh, zFrom, blocks, within, cover = null, rooms = false) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const i of mesh.tris) { const x = mesh.pts[i * 3], y = mesh.pts[i * 3 + 1]; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  if (within) { const f = frame(within); x0 = Math.max(x0, f[0]); y0 = Math.max(y0, f[1]); x1 = Math.min(x1, f[2]); y1 = Math.min(y1, f[3]); }
  if (!(x1 > x0) || !(y1 > y0)) return { levels: [], near: () => false };
  const cell = Math.max(25, Math.sqrt(((x1 - x0) * (y1 - y0)) / 400000));
  const W = Math.ceil((x1 - x0) / cell), H = Math.ceil((y1 - y0) / cell);
  const Z = new Float32Array(W * H).fill(Infinity), steep = new Float32Array(W * H);
  for (let q = 0; q < mesh.tris.length; q += 3) {
    const [a, b, c] = [0, 1, 2].map((i) => { const p = mesh.tris[q + i] * 3; return [mesh.pts[p], mesh.pts[p + 1], mesh.pts[p + 2]]; });
    const den = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
    if (Math.abs(den) < 1e-6) continue;
    // how much the height changes from one cell to the next
    const gx = ((b[1] - c[1]) * (a[2] - c[2]) + (c[1] - a[1]) * (b[2] - c[2])) / den, gy = ((c[0] - b[0]) * (a[2] - c[2]) + (a[0] - c[0]) * (b[2] - c[2])) / den;
    const rise = Math.min(4, Math.max(Math.abs(gx), Math.abs(gy))) * cell * 1.2;
    const i0 = Math.max(0, Math.floor((Math.min(a[0], b[0], c[0]) - x0) / cell)), i1 = Math.min(W - 1, Math.floor((Math.max(a[0], b[0], c[0]) - x0) / cell));
    const j0 = Math.max(0, Math.floor((Math.min(a[1], b[1], c[1]) - y0) / cell)), j1 = Math.min(H - 1, Math.floor((Math.max(a[1], b[1], c[1]) - y0) / cell));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const x = x0 + (i + 0.5) * cell, y = y0 + (j + 0.5) * cell;
      const l1 = ((b[1] - c[1]) * (x - c[0]) + (c[0] - b[0]) * (y - c[1])) / den, l2 = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (y - c[1])) / den;
      if (l1 < -1e-9 || l2 < -1e-9 || l1 + l2 > 1 + 1e-9) continue;
      const z = l1 * a[2] + l2 * b[2] + (1 - l1 - l2) * c[2];
      if (z < Z[j * W + i]) { Z[j * W + i] = z; steep[j * W + i] = rise; }
    }
  }
  if (cover) for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) { const k = j * W + i; if (Z[k] !== Infinity && cover(x0 + (i + 0.5) * cell, y0 + (j + 0.5) * cell, Z[k])) Z[k] = Infinity; }
  const busy = new Uint8Array(W * H);
  for (const { box: b, loops } of blocks) {
    if (loops) { // a loop of LED strip: the strip, not all it goes round
      for (const l of loops) for (let q = 0; q < l.length; q++) {
        const p = l[q], r = l[(q + 1) % l.length], n = Math.max(1, Math.ceil((2 * Math.hypot(r[0] - p[0], r[1] - p[1])) / cell));
        for (let s = 0; s <= n; s++) { const i = Math.floor((p[0] + (s / n) * (r[0] - p[0]) - x0) / cell), j = Math.floor((p[1] + (s / n) * (r[1] - p[1]) - y0) / cell); if (i >= 0 && j >= 0 && i < W && j < H) busy[j * W + i] = 1; }
      }
      continue;
    }
    for (let j = Math.max(0, Math.floor((b[1] - y0) / cell)); j <= Math.min(H - 1, Math.floor((b[4] - y0) / cell)); j++) {
      for (let i = Math.max(0, Math.floor((b[0] - x0) / cell)); i <= Math.min(W - 1, Math.floor((b[3] - x0) / cell)); i++) busy[j * W + i] = 1;
    }
  }
  const mark = new Int32Array(W * H).fill(-1);
  let regions = [];
  for (let s = 0; s < Z.length; s++) {
    if (mark[s] >= 0 || Z[s] === Infinity) continue;
    const id = regions.length, cells = [s];
    // (from edge to edge of a sloped cell, not between the middles)
    const half = (k) => (steep[k] > 1 ? steep[k] / 2.4 : 0);
    let lo = Z[s] - half(s), hi = Z[s] + half(s);
    mark[s] = id;
    for (let q = 0; q < cells.length; q++) {
      const k = cells[q], i = k % W, j = (k - i) / W;
      for (const n of [i > 0 ? k - 1 : -1, i < W - 1 ? k + 1 : -1, j > 0 ? k - W : -1, j < H - 1 ? k + W : -1]) {
        if (n < 0 || mark[n] >= 0 || Z[n] === Infinity || Math.abs(Z[n] - Z[k]) > 20 + Math.max(steep[n], steep[k])) continue; // (a slope is one part)
        mark[n] = id; lo = Math.min(lo, Z[n] - half(n)); hi = Math.max(hi, Z[n] + half(n)); cells.push(n);
      }
    }
    regions.push({ cells, lo, hi });
  }
  // the hole cut for a panel or a cassette is no room without a ceiling
  if (rooms) regions = regions.filter((r) => { const lamp = r.cells.filter((k) => busy[k]).length >= 0.6 * r.cells.length; if (lamp) for (const k of r.cells) mark[k] = -1; return !lamp; });
  // the place for the height: the cell of the region farthest from its border and from the lamps
  // the distance (cells) to the nearest cell where zero(k), or to the border of the region
  const distance = (zero, border) => {
    const far = new Float32Array(W * H);
    const step = (k, i, j, di, dj, w) => { const a = i + di, b = j + dj; if (a < 0 || b < 0 || a >= W || b >= H) return border ? w : Infinity; const n = b * W + a; return border && mark[n] !== mark[k] ? w : far[n] + w; };
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) { const k = j * W + i; far[k] = zero(k) ? 0 : Math.min(step(k, i, j, -1, 0, 1), step(k, i, j, 0, -1, 1), step(k, i, j, -1, -1, 1.4), step(k, i, j, 1, -1, 1.4)); }
    for (let j = H - 1; j >= 0; j--) for (let i = W - 1; i >= 0; i--) { const k = j * W + i; if (far[k]) far[k] = Math.min(far[k], step(k, i, j, 1, 0, 1), step(k, i, j, 0, 1, 1), step(k, i, j, 1, 1, 1.4), step(k, i, j, -1, 1, 1.4)); }
    return far;
  };
  const far = distance((k) => mark[k] < 0 || busy[k], true);
  let own = null;
  if (rooms) {
    // a strip over the walls between the rooms is no ceiling
    const open = distance((k) => mark[k] < 0, true);
    own = distance((k) => mark[k] >= 0 && open[k] * cell >= 300, false);
    for (let k = 0; k < own.length; k++) own[k] = own[k] * cell <= 450 ? 1 : 0;
    for (const r of regions) r.cells = r.cells.filter((k) => own[k]);
  }
  const levels = regions.filter((r) => r.cells.length).map(({ cells, lo, hi }) => {
    let best = cells[0];
    for (const k of cells) if (far[k] > far[best]) best = k;
    const i = best % W, j = (best - i) / W;
    const height = Math.round(lo - zFrom);
    return {
      height, height_max: hi - lo > 20 ? Math.round(hi - zFrom) : undefined, area_m2: Math.round((cells.length * cell * cell) / 1e4) / 100,
      at: [Math.round(x0 + (i + 0.5) * cell), Math.round(y0 + (j + 0.5) * cell)], room: Math.round(far[best] * cell),
    };
  }).filter((r) => r.area_m2 >= 0.3).sort((a, b) => b.area_m2 - a.area_m2);
  const near = (x, y) => { const i = Math.max(0, Math.min(W - 1, Math.floor((x - x0) / cell))), j = Math.max(0, Math.min(H - 1, Math.floor((y - y0) / cell))); return !own || !!own[j * W + i]; };
  return { levels, near };
}

const inLoops = (loops, x, y) => {
  let odd = false;
  for (const l of loops) for (let i = 0, j = l.length - 1; i < l.length; j = i++) if ((l[j][1] > y) !== (l[i][1] > y) && x < l[j][0] + ((y - l[j][1]) / (l[i][1] - l[j][1])) * (l[i][0] - l[j][0])) odd = !odd;
  return odd;
};
const areaOf = (l) => Math.abs(l.reduce((s, p, i) => { const q = l[(i + 1) % l.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;
const onLoops = (loops, x, y, d) => loops.some((l) => l.some((p, i) => {
  const q = l[(i + 1) % l.length], dx = q[0] - p[0], dy = q[1] - p[1], u = Math.max(0, Math.min(1, ((x - p[0]) * dx + (y - p[1]) * dy) / (dx * dx + dy * dy || 1e-9)));
  return Math.hypot(x - p[0] - u * dx, y - p[1] - u * dy) <= d;
}));

/**
 * The lines of the ceiling as seen from below, and its heights. load(part) reads the meshes of a part; geos holds them.
 * items: the lamps (the holes cut for them are not drawn again); loops: the outlines of a large one, where it stands.
 */
export async function drawCeiling(tree, found, load, geos, { layers, hidden, items }) {
  const o = found.options;
  const notes = [];
  const f = o.within ? frame(o.within) : null;
  const inFrame = (p) => !f || (p.box[0] < f[2] && p.box[3] > f[0] && p.box[1] < f[3] && p.box[4] > f[1]);
  let parts = found.parts.filter(inFrame), slabs = found.slabs.filter(inFrame);
  if (!parts.length && slabs.length) { parts = slabs; slabs = []; notes.push('No ceiling found: the undersides of the floors or roofs above are drawn instead.'); }
  if (!parts.length && tree.top?.ob && tree.top.ob[5] > o.z_from + o.low) {
    const def = tree.defs.length;
    tree.defs.push({ ref: 0, name: '', group: true, kids: [], ...tree.top, b: tree.top.ob });
    parts = [{ id: null, def, t: ID, box: tree.top.ob }];
    notes.push('No ceiling found in a group: the faces drawn outside any group above 2 m are taken for it.');
  }
  let unread = 0;
  const read = async (list, top = o.z_roof) => {
    const out = [];
    for (const p of list) {
      if (!(await load({ def: p.def, own: !p.whole }))) { unread++; continue; }
      out.push(gather(tree, geos, p.def, p.t, hidden, !p.whole));
    }
    return joinMeshes(out, o.z_from + o.low - 1, top);
  };
  const mesh = await read(parts, parts[0]?.id === null ? o.z_deck : o.z_roof), slab = slabs.length ? await read(slabs) : null;
  if (unread) notes.push(`${unread} parts of the ceiling were not read (too many faces: raise max_faces)`);
  if (!mesh.tris.length && !slab?.tris.length) return { entities: [], levels: [], notes: notes.length ? notes : ['No ceiling found (tag it CL-01..., or name it "ceiling").'] };
  const symbolOf = (m) => (m?.tris.length ? buildSymbol(upsideDown(m), { detail: 'normal', max_lines: 4000, max_outlines: 1500, res: 2048, min_line: 30 }) : { outlines: [], lines: [] });
  const sym = symbolOf(mesh);
  const bounds = (p) => p.reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);
  // boards that meet at one height: their seam is not a line of the ceiling (a groove between them is)
  const low = lowestOver(mesh), r1 = (v) => Math.round(v * 10) / 10;
  const seams = (under) => (x, y, ux, uy) => { const a = under(x - uy * 3, y + ux * 3), b = under(x + uy * 3, y - ux * 3); return a !== Infinity && b !== Infinity && Math.abs(a - b) <= 1; };
  const cut = (list, test, least) => list.flatMap((l) => cutLine(l.points, l.closed, test, { step: 50, least })?.map((c) => ({ ...c, points: c.points.map((p) => p.map(r1)) })) ?? [l]);
  const blocks = items.map((i) => ({ box: i.box, loops: i.loops }));
  // a gallery hangs below the ceiling over it
  const lowSlab = slab?.tris.length ? lowestOver(slab) : null;
  const behind = lowSlab && ((x, y, z) => lowSlab(x, y) < (z ?? low(x, y)) - 1);
  const seam = seams(low);
  const drawn = behind
    ? [...cut(sym.outlines, (x, y) => behind(x, y), 30), ...cut(sym.lines, (x, y, ux, uy) => behind(x, y) || seam(x, y, ux, uy), 30)]
    : [...sym.outlines, ...cut(sym.lines, seam, 30)];
  const levels = mesh.tris.length ? regionsOf(mesh, o.z_from, blocks, o.within, behind).levels : [];
  if (lowSlab) {
    // rooms without a ceiling of their own: the floor above is what one sees there
    const covered = (x, y, z) => { const l = low(x, y); return l !== Infinity && l <= (z ?? lowSlab(x, y)) + 1; };
    const bareRooms = regionsOf(slab, o.z_from, blocks, o.within, covered, true);
    if (bareRooms.levels.length) {
      const s = symbolOf(slab), away = (x, y) => covered(x, y) || !bareRooms.near(x, y), joint = seams(lowSlab);
      drawn.push(...cut(s.outlines, away, 100), ...cut(s.lines, (x, y, ux, uy) => away(x, y) || joint(x, y, ux, uy), 30));
      levels.push(...bareRooms.levels.map((l) => ({ ...l, slab: true })));
      levels.sort((a, b) => b.area_m2 - a.area_m2);
      notes.push(`${bareRooms.levels.length} parts of the plan have no ceiling: the underside of the floor above is drawn there (levels with slab: true; their areas reach over the walls)`);
    }
  }
  // the hole of a lamp; what a large loop of LED strip goes round is not one
  const hole = (l, b, i) => {
    if (!(b[0] >= i.box[0] - 40 && b[2] <= i.box[3] + 40 && b[1] >= i.box[1] - 40 && b[3] <= i.box[4] + 40)) return false;
    if (!i.loops?.length) return true;
    const by = (d) => l.points.every((p, k) => { const q = l.points[(k + 1) % l.points.length] ?? p; return [p, [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]].every(([x, y]) => inLoops(i.loops, x, y) || onLoops(i.loops, x, y, d)); });
    if (by(5)) return true;
    // cut a little wider than a long lamp; the edge of the tray that a strip runs along goes round much more than the strip
    const sizes = i.loops.map(areaOf), most = Math.max(...sizes), lamp = Math.max(0, 2 * most - sizes.reduce((s, a) => s + a, 0));
    const round = i.loops.reduce((s, q) => s + q.reduce((t, p, k) => t + Math.hypot(q[(k + 1) % q.length][0] - p[0], q[(k + 1) % q.length][1] - p[1]), 0), 0);
    return (lamp >= 0.5 * (i.box[3] - i.box[0]) * (i.box[4] - i.box[1]) || (l.closed && areaOf(l.points) <= lamp + 40 * round)) && by(40);
  };
  const entities = drawn.filter((l) => {
    const b = bounds(l.points);
    if (f && (b[0] > f[2] || b[2] < f[0] || b[1] > f[3] || b[3] < f[1])) return false;
    return !items.some((i) => hole(l, b, i));
  }).map((l) => ({ type: 'polyline', kind: 'ceiling', points: l.points, closed: !!l.closed, layer: layers?.ceiling ?? layers?.CL ?? CEILING_LAYERS.ceiling }));
  if (levels.length > 100) { notes.push(`${levels.length - 100} small parts of the ceiling are not in the list of heights`); levels.length = 100; }
  return { entities, levels, level_layer: layers?.level ?? CEILING_LAYERS.level, parts: parts.length + slabs.length, notes };
}
