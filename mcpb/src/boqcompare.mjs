// Two bills of quantities compared: the CSV file of an earlier interior_takeoff (either language, either separator, also
// saved again by Excel) against the rows measured now. Pure functions.

/** CSV text to rows of cells. The separator is the one that splits the first line most. */
export function parseCsv(text) {
  const s = String(text).replace(/^\ufeff/, '');
  const first = s.slice(0, s.search(/\r|\n|$/));
  const sep = [';', ',', '\t'].map((c) => [c, first.split(c).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === sep) { row.push(cell); cell = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return { sep, rows };
}

const norm = (s) => String(s ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
const digitsOf = (cell) => String(cell ?? '').trim().replace(/[\s\u00a0\u202f]/g, '');
/** The decimal sign of a table: what its numbers show, else what goes with its separator ("1.234" alone says nothing). */
function decimalSign(cells, sep, lang) {
  const seen = { ',': 0, '.': 0 };
  for (const c of cells) {
    const s = digitsOf(c).replace(/^[-+]/, '');
    if (!/^\d[\d.,]*$/.test(s)) continue;
    for (const [dec, tho] of [[',', '.'], ['.', ',']]) {
      const at = s.lastIndexOf(dec);
      if (at < 0 || s.indexOf(dec) !== at || s.lastIndexOf(tho) > at) continue; // (1,234,567: not a decimal sign)
      const whole = s.slice(0, at);
      if (s.includes(tho) || s.length - at - 1 !== 3 || /^0+$/.test(whole) || whole.length > 3) seen[dec]++;
    }
  }
  if (!!seen[','] !== !!seen['.']) return seen[','] ? ',' : '.';
  return sep === ';' ? ',' : sep === ',' ? '.' : lang === 'vi' ? ',' : '.';
}
/** null: no number in the cell; NaN: something that is not one ("12 m2", a date Excel made of it). */
function number(cell, dec) {
  const s = digitsOf(cell);
  if (!s) return null;
  const tho = dec === ',' ? '.' : ',';
  // ("12.5" typed into a table with decimal commas: not 125)
  if (s.includes(tho) && !new RegExp(`^[-+]?\\d{1,3}(\\${tho}\\d{3})+(\\${dec}\\d*)?$`).test(s)) return NaN;
  const t = s.split(tho).join('').replace(dec, '.');
  return /^[-+]?\d*\.?\d+(e[-+]?\d+)?$|^[-+]?\d+\.$/i.test(t) ? Number(t) : NaN;
}
const UNITS = { m2: 'm2', 'm²': 'm2', sqm: 'm2', m3: 'm3', 'm³': 'm3', cbm: 'm3' };

/**
 * The rows of a takeoff CSV: { rows: [{ code, tag, category, quantity, unit, unit_text, measured_as, by_room }], rooms, settings,
 * unreadable: ["FL-01 Oak: \"12 m2\"", ...] }. A quantity that is not a number is NaN.
 * texts: CSV_TEXT of the server ({ en, vi }: headers, units, names of the measures).
 */
export function readBoq(text, texts) {
  const { sep, rows } = parseCsv(text);
  const head = (rows[0] ?? []).map(norm);
  let L = null, lang = null;
  for (const [k, t] of Object.entries(texts)) if (head[0] === norm(t.head[0]) && head[1] === norm(t.head[1])) { L = t; lang = k; }
  if (!L) throw new Error('this file does not start with the header of a takeoff table ("Code, Tag, Category..." or "Mã, Tag, Hạng mục...")');
  // the columns by their places first: a room can be called "Total", "Difference" or "Measured as"
  const col = (t) => head.indexOf(norm(t));
  const split = head[3] === norm(L.head[4]) && head[4] === norm(L.total);
  const total = split ? 4 : head[3] === norm(L.head[3]) ? -1 : col(L.total);
  const quantity = total >= 0 ? total : col(L.head[3]), unit = split ? 3 : col(L.head[4]);
  if (quantity < 0 || unit < 0) throw new Error('the columns of the quantity and its unit are missing');
  let measured = head.lastIndexOf(norm(L.head[5]));
  for (let i = head.length - 2; i > quantity; i--) if (head[i] === norm(L.head[5]) && head[i + 1] === norm(L.head[6])) { measured = i; break; }
  const own = L.compare.map(norm);
  const extra = own.every((t, i) => head[quantity + 1 + i] === t) ? own.length : 0;
  const plain = (v) => String(v ?? '').replace(/^'(?=[=+\-@])/, '').trim();
  const rooms = [];
  if (total >= 0) for (let i = total + 1 + extra; i < (measured < 0 ? head.length : measured); i++) if (head[i]) rooms.push([i, plain(rows[0][i])]);
  const back = (map, v) => { for (const t of Object.values(texts)) for (const [k, name] of Object.entries(t[map])) if (norm(name) === norm(v)) return k; return null; };
  const none = Object.values(texts).map((l) => norm(l.no_room));
  const body = rows.slice(1).filter((r) => plain(r[1])); // (the notes below the table have no tag)
  const dec = decimalSign(body.flatMap((r) => [r[quantity], ...rooms.map(([i]) => r[i])]), sep, lang);
  const out = [], unreadable = [];
  for (const r of body) {
    const tag = plain(r[1]);
    const read = (i, what) => { const v = number(r[i], dec); if (Number.isNaN(v)) unreadable.push(`${tag}${what}: "${plain(r[i]).slice(0, 40)}"`); return v; };
    const q = read(quantity, '');
    if (q === 0 && measured >= 0 && !plain(r[measured])) continue; // gone already at that time (an earlier comparison)
    const byRoom = {};
    for (const [i, name] of rooms) { const v = read(i, ` in ${name}`); if (v !== null) { const k = none.includes(norm(name)) ? '' : name; byRoom[k] = (byRoom[k] ?? 0) + v; } }
    out.push({
      code: plain(r[0]) || null, tag, category: plain(r[2]) || null, quantity: q, unit: back('unit', r[unit]) ?? UNITS[norm(r[unit])] ?? null, unit_text: plain(r[unit]) || null,
      measured_as: measured >= 0 ? back('measure', r[measured]) : null, by_room: rooms.length ? byRoom : null,
    });
  }
  return { rows: out, rooms: rooms.map(([, n]) => n), settings: readSettings(text), unreadable };
}

/** How a takeoff was measured, as one mark in its table; what is left at its default is not written. */
export function settingsMark(s) {
  return `[${Object.entries(s).filter(([k, v]) => ALWAYS.includes(k) || String(v) !== String(DEFAULTS[k] ?? '')).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join(' ')}]`;
}
const ALWAYS = ['surfaces', 'min_deduction_m2', 'decimals'];
const DEFAULTS = { selection_only: 'false', include_hidden: 'false', thin_ratio: '0.5', max_thickness_mm: '600', measures: '' };
function readSettings(text) {
  const m = String(text).match(/\[(surfaces=[^\]\r\n]*)\]/);
  if (!m) return null;
  const out = { ...DEFAULTS };
  for (const p of m[1].split(' ')) { const i = p.indexOf('='); if (i > 0) { try { out[p.slice(0, i)] = decodeURIComponent(p.slice(i + 1)); } catch { out[p.slice(0, i)] = p.slice(i + 1); } } }
  return out;
}
/** The settings of the earlier takeoff that differ from the ones used now: ["surfaces=main", ...]. */
export const settingsChanged = (then, now) => Object.entries(now).filter(([k, v]) => then[k] !== undefined && String(then[k]) !== String(v)).map(([k]) => `${k}=${then[k] === '' ? '(none)' : then[k]}`);

const round = (v, d) => Math.round(v * 10 ** d + Math.sign(v) * 1e-9) / 10 ** d;

/**
 * before, after: rows { code, tag, category, quantity, unit, measured_as, by_room }. A line is found again by its tag, then by
 * its number (FL-01 with another description) when only one line has it on both sides. A quantity that could not be read (NaN)
 * is never compared.
 * Returns { summary, changes } - changes in the order of the table, the removed lines last.
 */
export function compareBoq(before, after, { noRoom = '' } = {}) {
  const left = new Map(before.map((r, i) => [i, r]));
  const pairs = new Map();
  const take = (key) => {
    const count = (list) => { const m = new Map(); for (const [i, r] of list) { const k = key(r); if (k) m.set(k, m.has(k) ? null : i); } return m; };
    const a = count([...left]), b = count(after.map((r, i) => [i, r]).filter(([i]) => !pairs.has(i)));
    for (const [k, i] of b) if (i !== null && a.get(k) !== null && a.get(k) !== undefined) { pairs.set(i, left.get(a.get(k))); left.delete(a.get(k)); }
  };
  take((r) => String(r.tag).normalize('NFC').trim());
  take((r) => norm(r.tag)); // (typed again in other capitals)
  take((r) => (/\d/.test(r.code ?? '') ? norm(r.code) : null));
  const digits = (r) => (r.unit === 'pcs' ? 0 : 3);
  const val = (v) => (Number.isNaN(v) ? null : v);
  const summary = { increased: 0, decreased: 0, added: 0, removed: 0, unchanged: 0 };
  const changes = [];
  const rooms = (b, a, d) => {
    if (!b?.by_room && !a?.by_room) return undefined;
    if ((b && !b.by_room) || (a && !a.by_room)) return undefined; // one of the two has no rooms
    const all = (r) => Object.fromEntries(Object.entries(r?.by_room ?? {}).map(([k, v]) => [k === '' ? noRoom : k, v]));
    const x = all(b), y = all(a), out = {};
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
      if (Number.isNaN(x[k])) continue;
      const diff = round((y[k] ?? 0) - (x[k] ?? 0), d);
      if (diff) out[k] = { before: x[k] ?? 0, after: y[k] ?? 0, difference: diff };
    }
    return Object.keys(out).length ? out : undefined;
  };
  after.forEach((a, i) => {
    const b = pairs.get(i);
    const base = { code: a.code, tag: a.tag, category: a.category ?? undefined, unit: a.unit };
    if (!b) { summary.added++; changes.push({ ...base, status: 'added', before: 0, after: a.quantity, difference: a.quantity, by_room: rooms(null, a, digits(a)) }); return; }
    const was = norm(b.tag) !== norm(a.tag) ? b.tag : undefined;
    if (Number.isNaN(b.quantity)) {
      changes.push({ ...base, status: 'unreadable', was_tag: was, before: null, after: a.quantity });
      summary.unreadable = (summary.unreadable ?? 0) + 1;
      return;
    }
    // (a unit written another way, "sq.m", is not a change)
    if (b.unit !== a.unit && (b.unit || !b.unit_text)) {
      changes.push({ ...base, status: 'unit_changed', was_tag: was, before: b.quantity, before_unit: b.unit, after: a.quantity });
      summary.unit_changed = (summary.unit_changed ?? 0) + 1;
      return;
    }
    const diff = round((a.quantity ?? 0) - (b.quantity ?? 0), digits(a));
    const moved = rooms(b, a, digits(a));
    if (!diff && !was && !moved) { summary.unchanged++; return; }
    const status = diff > 0 ? 'increased' : diff < 0 ? 'decreased' : was ? 'renamed' : 'moved';
    summary[status] = (summary[status] ?? 0) + 1;
    changes.push({ ...base, status, was_tag: was, before: b.quantity, after: a.quantity, difference: diff, percent: b.quantity ? round((100 * diff) / b.quantity, 1) : undefined, by_room: moved });
  });
  for (const b of left.values()) {
    summary.removed++;
    changes.push({ code: b.code, tag: b.tag, category: b.category ?? undefined, unit: b.unit, status: 'removed', before: val(b.quantity), after: 0, difference: b.quantity === null || Number.isNaN(b.quantity) ? null : round(-b.quantity, 3), percent: b.quantity ? -100 : undefined, by_room: rooms(b, null, digits(b)) });
  }
  return { summary, changes };
}
