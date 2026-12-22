// Unit tests that need no SketchUp: run the built server against a "fake bridge" (TCP) and check each behaviour.
//   node scripts/unit-test.mjs [path-to-server.mjs]
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkVersions } from './versions.mjs';
import { planRoom, reach, ROOM_TYPES, STYLES } from '../src/furnish.mjs';
import { buildingKind, findItems, gather, junkName, planSymbols, scopeTree, toDxf, unionOutlines } from '../src/plansymbols.mjs';
import { kindOfName } from '../src/pieceguess.mjs';
import { drawPreview, placed } from '../src/planpreview.mjs';
import { ceilingKindOfName, ceilingKindOfSize, findCeiling } from '../src/ceiling.mjs';
import { cutLine } from '../src/trimlines.mjs';
import { compareBoq, parseCsv, settingsChanged, settingsMark } from '../src/boqcompare.mjs';
import { checkServerJson } from './check-server-json.mjs';
import { FakeModel, ceilingRoom, chair } from './plan-model.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = process.argv[2] || path.join(ROOT, 'dist', 'bundle', 'server', 'index.mjs');
// Version of the build under test (build.mjs bakes package.json's version into the bundle as the bundled bridge version).
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const BOM = String.fromCharCode(0xfeff);
const PNG_1PX =Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let failed = 0;
let passed = 0;
function check(name, cond, detail = '') {
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || !detail ? '' : `\n      -> ${detail}`}`);
}

// ---------------------------------------------------------------- fake bridge
const received = [];
const behaviours = new Map(); // cmd -> array of behaviours used in order; default: reply ok + echo params
const fake = net.createServer((sock) => {
  let buf = '';
  sock.on('error', () => {});
  sock.on('data', (d) => {
    buf += d;
    if (!buf.includes('\n')) return;
    const req = JSON.parse(buf.split('\n')[0]);
    received.push(req);
    const queue = behaviours.get(req.cmd) || [];
    const b = queue.length ? queue.shift() : { reply: { echo: req.params } };
    if (b.hang) return; // never reply
    if (b.destroy) { sock.destroy(); return; }
    if (b.raw !== undefined) { sock.end(b.raw); return; }
    if (b.writePng) fs.writeFileSync(req.params.path, PNG_1PX);
    const resp = b.error !== undefined
      ? { id: req.id, ok: false, error: b.error, backtrace: b.backtrace, ...(b.code ? { code: b.code } : {}) }
      : { id: req.id, ok: true, result: typeof b.reply === 'function' ? b.reply(req) : b.reply };
    sock.end(JSON.stringify(resp) + '\n');
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const FAKE_PORT = fake.address().port;

// ---------------------------------------------------------------- MCP client over stdio
function startServer(env) {
  const child = spawn(process.execPath, [ENTRY], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  child.stderr.on('data', () => {});
  let out = '';
  const pending = new Map();
  let id = 0;
  child.stdout.on('data', (d) => {
    out += d;
    let i;
    while ((i = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, i);
      out = out.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      pending.get(m.id)?.(m);
      pending.delete(m.id);
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const rid = ++id;
    const t = setTimeout(() => reject(new Error(`rpc timeout ${method}`)), 30_000);
    pending.set(rid, (m) => { clearTimeout(t); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: rid, method, params }) + '\n');
  });
  const tool = async (name, args = {}) => {
    const m = await rpc('tools/call', { name, arguments: args });
    const content = (m.result && m.result.content) || [];
    const txt = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    return { m, content, txt, isError: !!(m.result && m.result.isError) };
  };
  return {
    child, rpc, tool,
    async init() {
      const r = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'unit', version: '1' } });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      return r;
    },
  };
}

const appdata = fs.mkdtempSync(path.join(os.tmpdir(), 'sumcp-unit-'));
fs.mkdirSync(path.join(appdata, 'SketchUp', 'SketchUp 2026', 'SketchUp'), { recursive: true });
const S = startServer({ SKETCHUP_MCP_PORT: String(FAKE_PORT), SKETCHUP_MCP_TIMEOUT: '1', APPDATA: appdata });
await S.init();

// 1-3: "may have already run" messages
behaviours.set('create_box', [{ hang: true }]);
let r = await S.tool('create_box', { width: 100, depth: 100, height: 100 });
check('edit command timeout -> "MAY HAVE ALREADY RUN"', r.isError && r.txt.includes('MAY HAVE ALREADY RUN'), r.txt);
behaviours.set('model_info', [{ hang: true }]);
r = await S.tool('model_info');
check('read command timeout -> "does not modify the model", no warning', r.isError && r.txt.includes('does not modify the model') && !r.txt.includes('MAY HAVE ALREADY RUN'), r.txt);
behaviours.set('set_tag', [{ destroy: true }]);
r = await S.tool('set_tag', { tag: 'A', entity_ids: [1] });
check('bridge closes the connection after receiving an edit command -> "MAY HAVE ALREADY RUN"', r.isError && r.txt.includes('MAY HAVE ALREADY RUN'), r.txt);

// 5-6: run_ruby backtrace, upgrade hint
behaviours.set('run_ruby', [{ error: 'NameError: undefined local variable x', backtrace: ['mcp_run_ruby:3:in `<main>`', 'x.rb:1'] }]);
r = await S.tool('run_ruby', { code: 'x' });
check('run_ruby error -> "Location in run_ruby code" with mcp_run_ruby:3, without x.rb', r.isError && r.txt.includes('Location in run_ruby code') && r.txt.includes('mcp_run_ruby:3') && !r.txt.includes('x.rb'), r.txt);
behaviours.set('list_tags', [{ error: 'ArgumentError: Unsupported command: list_tags. Available commands: ping' }]);
r = await S.tool('list_tags');
check('unsupported command -> suggests install_sketchup_bridge', r.isError && r.txt.includes('install_sketchup_bridge'), r.txt);
behaviours.set('list_materials', [{ error: '' }]);
r = await S.tool('list_materials');
check('empty error -> "Unknown error from SketchUp"', r.isError && r.txt.includes('Unknown error from SketchUp'), r.txt);
behaviours.set('list_components', [{ raw: 'not json\n' }]);
r = await S.tool('list_components');
check('non-JSON response -> isError "Invalid JSON"', r.isError && r.txt.includes('Invalid JSON'), r.txt);

// 7-8: the queue keeps working, compact JSON
behaviours.set('ping', [{ reply: { bridge: PKG_VERSION, sketchup: '23.0', model: 'x' } }]);
r = await S.tool('ping');
check('after the errors, ping still works (queue not stuck)', !r.isError && r.txt.includes('"mcp_server"'), r.txt);
behaviours.set('list_tags', [{ reply: [{ name: 'A' }, { name: 'B' }] }]);
r = await S.tool('list_tags');
check('result is compact JSON (no indentation)', !r.isError && !r.txt.includes('\n  ') && r.txt === '[{"name":"A"},{"name":"B"}]', r.txt);

// 10: version check via ping
const pingWith = async (bridge) => {
  behaviours.set('ping', [{ reply: bridge === undefined ? { sketchup: '23.0' } : { bridge, sketchup: '23.0' } }]);
  return S.tool('ping');
};
r = await pingWith('1.0.0');
check('ping: older bridge -> warning + install_sketchup_bridge', !r.isError && r.txt.includes('"warning"') && r.txt.includes('install_sketchup_bridge'), r.txt);
r = await pingWith(PKG_VERSION);
check(`ping: same bridge version (${PKG_VERSION}) -> no warning`, !r.isError && !r.txt.includes('warning') && !r.txt.includes('"note"'), r.txt);
r = await pingWith('9.9.9');
check('ping: newer bridge -> note, no error', !r.isError && r.txt.includes('"note"'), r.txt);
r = await pingWith(undefined);
check('ping: no bridge field -> no error', !r.isError, r.txt);

// 11-12: ids as strings, scale <= 0
received.length = 0;
r = await S.tool('delete_entities', { entity_ids: ['123', 45] });
const del = received.find((q) => q.cmd === 'delete_entities');
check('string id "123" -> sent as number 123', !r.isError && del && JSON.stringify(del.params.entity_ids) === '[123,45]', JSON.stringify(del && del.params));
received.length = 0;
r = await S.tool('transform_entities', { entity_ids: [1], scale: 0 });
check('scale=0 -> parameter validation error, not sent to the bridge', r.isError && !received.some((q) => q.cmd === 'transform_entities'), r.txt);
r = await S.tool('transform_entities', { entity_ids: [1], scale: 2 });
check('scale=2 -> sent normally', !r.isError && received.some((q) => q.cmd === 'transform_entities' && q.params.scale === 2), r.txt);
r = await S.tool('create_shape', { points: '[[0,0,0],[1000,0,0],[1000,1000,0]]' });
const shape = received.find((q) => q.cmd === 'create_shape');
check('points as a JSON string -> sent as a real array', !r.isError && shape && Array.isArray(shape.params.points) && shape.params.points.length === 3, r.txt);

// 13: screenshot restores the view
received.length = 0;
behaviours.set('export_png', [{ writePng: true, reply: (q) => ({ ok: true, width: 1024, height: 576, restored: q.params.restore_view === true && !!q.params.view }) }]);
r = await S.tool('screenshot', { view: 'iso' });
let ex = received.find((q) => q.cmd === 'export_png');
const img = r.content.find((c) => c.type === 'image');
check('screenshot: sends restore_view=true, max_size=1024, no width', ex && ex.params.restore_view === true && ex.params.max_size === 1024 && ex.params.width === undefined, JSON.stringify(ex && ex.params));
check('screenshot: returns image + info', !r.isError && img && img.mimeType === 'image/png' && r.txt.includes('"restored":true'), r.txt);
check('screenshot: deletes the temp file', ex && !fs.existsSync(ex.params.path));
received.length = 0;
behaviours.set('export_png', [{ writePng: true, reply: { ok: true, width: 640, height: 400 } }]);
r = await S.tool('screenshot', { width: 640, height: 400 });
ex = received.find((q) => q.cmd === 'export_png');
check('screenshot width/height -> sends width/height, no max_size', ex && ex.params.width === 640 && ex.params.height === 400 && ex.params.max_size === undefined, JSON.stringify(ex && ex.params));

// 14: set_material update_existing
received.length = 0;
await S.tool('set_material', { material: 'Wood', color: '#ff0000', entity_ids: [1] });
await S.tool('set_material', { material: 'Wood', color: '#00ff00', entity_ids: [1], update_existing: true });
const sm = received.filter((q) => q.cmd === 'set_material');
check('set_material: does not send update_existing unless requested', sm[0] && !('update_existing' in sm[0].params), JSON.stringify(sm[0] && sm[0].params));
check('set_material: sends update_existing=true when requested', sm[1] && sm[1].params.update_existing === true, JSON.stringify(sm[1] && sm[1].params));

// 16: hint per command type, old bridge does not restore the view, width only, negative limit
behaviours.set('export_png', [{ hang: true }]);
r = await S.tool('screenshot', {});
check('screenshot timeout -> safe to retry, named "screenshot"', r.isError && r.txt.includes("'screenshot'") && r.txt.includes('does not modify the model') && !r.txt.includes('MAY HAVE ALREADY RUN'), r.txt);
behaviours.set('undo', [{ hang: true }]);
r = await S.tool('undo');
check('undo timeout -> "MAY HAVE ALREADY RUN" + "do NOT use undo"', r.isError && r.txt.includes('MAY HAVE ALREADY RUN') && r.txt.includes('do NOT use undo'), r.txt);
behaviours.set('create_box', [{ raw: '{"id":1,"ok":tru' }]);
r = await S.tool('create_box', { width: 1, depth: 1, height: 1 });
check('truncated response to an edit command -> "Invalid JSON" + "MAY HAVE ALREADY RUN"', r.isError && r.txt.includes('Invalid JSON') && r.txt.includes('MAY HAVE ALREADY RUN'), r.txt);
behaviours.set('export_png', [{ writePng: true, reply: { ok: true, path: 'x' } }]);
r = await S.tool('screenshot', { view: 'top' });
check('old bridge (no restored field) + view -> warning to update the bridge', !r.isError && r.txt.includes('"warning"') && r.txt.includes('install_sketchup_bridge'), r.txt);
received.length = 0;
behaviours.set('export_png', [{ writePng: true, reply: { ok: true, restored: false } }]);
await S.tool('screenshot', { width: 800 });
ex = received.find((q) => q.cmd === 'export_png');
check('screenshot with width only -> max_size = width', ex && ex.params.max_size === 800 && ex.params.width === undefined, JSON.stringify(ex && ex.params));
r = await S.tool('selection_info', { limit: -1 });
check('selection_info negative limit -> parameter validation error', r.isError, r.txt);

// 17: interior tag standard (setup_tags, tag_style on create_*/set_tag)
received.length = 0;
r = await S.tool('setup_tags', { tags: ['FL-01 Engineered oak floor 12mm', 'FL-02 Porcelain tile 600x600', 'CL-01 Trần thạch cao phẳng',
  'Walls', { name: 'LT-01 Downlight', folder: 'Lighting plan', color: '#ff0000' }] });
let ct = received.find((q) => q.cmd === 'create_tags');
const ctTags = ct ? ct.params.tags : [];
check('setup_tags: FL-01 -> folder "FL Floor finishes", folder_code FL, RGB color', ctTags[0] && ctTags[0].folder === 'FL Floor finishes'
  && ctTags[0].folder_code === 'FL' && Array.isArray(ctTags[0].color) && ctTags[0].color.length === 3, JSON.stringify(ctTags[0]));
check('setup_tags: FL-02 gets another shade than FL-01', ctTags[1] && JSON.stringify(ctTags[1].color) !== JSON.stringify(ctTags[0].color), JSON.stringify(ctTags.slice(0, 2)));
check('setup_tags: Vietnamese name -> Vietnamese folder "CL Trần"', ctTags[2] && ctTags[2].folder === 'CL Trần', JSON.stringify(ctTags[2]));
check('setup_tags: tag without a code -> no folder, no color', ctTags[3] && ctTags[3].name === 'Walls' && !ctTags[3].folder && !ctTags[3].color, JSON.stringify(ctTags[3]));
check('setup_tags: explicit folder/color win, no folder_code', ctTags[4] && ctTags[4].folder === 'Lighting plan' && ctTags[4].color === '#ff0000'
  && !ctTags[4].folder_code, JSON.stringify(ctTags[4]));
check('setup_tags: update_existing defaults to false', ct && ct.params.update_existing === false, JSON.stringify(ct && ct.params));
received.length = 0;
await S.tool('setup_tags', { tags: ['WL-01 Sơn nước'], language: 'en' });
ct = received.find((q) => q.cmd === 'create_tags');
check('setup_tags: language=en overrides the guess', ct && ct.params.tags[0].folder === 'WL Wall finishes', JSON.stringify(ct && ct.params));
received.length = 0;
await S.tool('create_box', { width: 10, depth: 10, height: 10, tag: 'WL-03 Ốp gỗ veneer' });
await S.tool('create_box', { width: 10, depth: 10, height: 10, tag: 'Walls' });
await S.tool('set_tag', { tag: 'sk-1 skirting', entity_ids: [1] });
const boxes = received.filter((q) => q.cmd === 'create_box');
const st = received.find((q) => q.cmd === 'set_tag');
check('create_box with a standard tag -> tag_style with its category folder', boxes[0] && boxes[0].params.tag_style
  && boxes[0].params.tag_style.folder === 'WL Tường hoàn thiện', JSON.stringify(boxes[0] && boxes[0].params));
check('create_box with a non-standard tag -> no tag_style', boxes[1] && !('tag_style' in boxes[1].params), JSON.stringify(boxes[1] && boxes[1].params));
check('set_tag "sk-1 ..." -> code is case-insensitive (SK folder)', st && st.params.tag_style && st.params.tag_style.folder === 'SK Skirting', JSON.stringify(st && st.params));

// 18: interior_takeoff (units per category, warnings, totals, CSV)
const mt = (tag, o = {}) => ({ tag, count: 0, items: {}, nested_components: {}, plan_area_m2: 0, wall_area_m2: 0, sheet_area_m2: 0,
  side_area_m2: 0, length_m: 0, elevation_area_m2: 0, volume_m3: 0, not_solid: 0, not_thin: [], not_upright: [], uneven_sides: [],
  loose_faces: 0, ids: [], ...o });
const MT_REPLY = { tags: [
  mt('FL-01 Engineered oak floor 12mm', { count: 2, plan_area_m2: 24.3456, sheet_area_m2: 24.3456, side_area_m2: 0.2 }),
  mt('FL-02 Porcelain tile 600x600', { count: 1, plan_area_m2: 5.5 }),
  mt('WL-01 Paint, white', { count: 3, wall_area_m2: 30.126, sheet_area_m2: 34.126, side_area_m2: 61,
    not_thin: [{ id: 77, name: 'Room box', size_mm: [4000, 3000, 2800] }], not_upright: [{ id: 88, name: 'Shelf', size_mm: [2000, 2000, 18] }],
    uneven_sides: [{ id: 90, name: 'Wall C', size_mm: [4000, 2800, 100], sides_m2: [11.2, 9.31] }],
    not_straight: [{ id: 91, name: 'Curved wall', size_mm: [3000, 2800, 400] }],
    nested_components: { Socket: 2, '(opening) Door D1': 1 } }),
  mt('SK-01 Oak skirting 80mm', { count: 4, length_m: 15.234 }),
  mt('FN-01 Sofa', { count: 2, items: { Sofa: 2 } }),
  mt('Kitchen', { count: 1, plan_area_m2: 3 }),
  mt('Untagged', { plan_area_m2: 1 }),
], untagged: [{ id: 5, name: 'Table', room: 'Living room', faces: 6 }, { id: null, name: '(top level)', room: '', faces: 2 }],
rooms: [
  { ...mt('FL-01 Engineered oak floor 12mm', { plan_area_m2: 20.004 }), room: 'Living room' },
  { ...mt('FL-01 Engineered oak floor 12mm', { plan_area_m2: 4.3416 }), room: 'Level 2 / Bedroom 1' },
  { ...mt('FN-01 Sofa', { count: 2 }), room: 'Living room' },
  { ...mt('SK-01 Oak skirting 80mm', { length_m: 15.234 }), room: '' },
  { ...mt('Untagged', { plan_area_m2: 1 }), room: '' },
  { ...mt('FN-01 Sofa', { count: 1 }), room: 'Bedroom 10' },
  { ...mt('FN-01 Sofa', { count: 1 }), room: 'Bedroom 2' },
], hidden: [{ tag: 'CL-01 Gypsum', objects: 3, hidden_tag: true, names: [] },
  { tag: 'Untagged', objects: 1, hidden_tag: false, names: [{ id: 321, name: 'Tầng 2' }] }], excluded: { 'RF-01 CAD plan': 1 }, selection_only: false };
received.length = 0;
behaviours.set('measure_tags', [{ reply: MT_REPLY }]);
r = await S.tool('interior_takeoff', {});
let boq = JSON.parse(r.txt);
const row = (tag) => boq.rows.find((x) => x.tag === tag);
const mq = received.find((q) => q.cmd === 'measure_tags');
check('interior_takeoff: asks the bridge to skip RF tags', mq && JSON.stringify(mq.params.exclude_codes) === '["RF"]', JSON.stringify(mq && mq.params));
check('interior_takeoff: FL -> plan area m2, rounded to 2 decimals', row('FL-01 Engineered oak floor 12mm').quantity === 24.35
  && row('FL-01 Engineered oak floor 12mm').unit === 'm2' && row('FL-01 Engineered oak floor 12mm').code === 'FL-01', r.txt);
const wlw = (row('WL-01 Paint, white').warnings || []).join(' ');
check('interior_takeoff: WL -> wall area (one side) m2', row('WL-01 Paint, white').quantity === 30.13 && row('WL-01 Paint, white').measured_as === 'wall_area', r.txt);
check('interior_takeoff: WL warnings: not thin, lying flat, uneven sides, nested components, untagged openings', /Not thin.*Room box/.test(wlw)
  && /Curved or segmented.*Curved wall/.test(wlw) && /lying flat.*Shelf/.test(wlw) && /sides differ/.test(wlw) && wlw.includes('11.2 / 9.31') && wlw.includes('Socket x2') && wlw.includes('Door D1 x1'), wlw);
check('interior_takeoff: hidden objects are reported, not silently dropped', (boq.warnings || []).some((w) => w.includes('Hidden, so NOT measured: CL-01 Gypsum (3 object(s), tag or tag folder hidden)'))
  && boq.hidden && boq.hidden.length === 2, JSON.stringify(boq.warnings));
check('interior_takeoff: a hidden untagged group holding tagged objects (hidden room/level) is named in the warnings', (boq.warnings || []).some((w) => w.includes('Hidden groups without a tag') && w.includes('Tầng 2 (id 321)')), JSON.stringify(boq.warnings));
check('interior_takeoff: SK -> length m', row('SK-01 Oak skirting 80mm').quantity === 15.23 && row('SK-01 Oak skirting 80mm').unit === 'm', r.txt);
check('interior_takeoff: FN -> count pcs', row('FN-01 Sofa').quantity === 2 && row('FN-01 Sofa').unit === 'pcs', r.txt);
check('interior_takeoff: tag without a code -> no unit + warning', row('Kitchen').quantity === null && /known code/.test((row('Kitchen').warnings || []).join(' ')), r.txt);
check('interior_takeoff: no Untagged row; warning names the untagged geometry with id and room', !boq.rows.some((x) => x.tag === 'Untagged')
  && /no tagged object/.test((boq.warnings || []).join(' ')) && boq.warnings[0].includes("Table (id 5) in Living room"), r.txt);
check('interior_takeoff: by_room not requested -> no by_room data in the answer (the bridge is still asked, for the cross-checks)', !boq.rooms && !row('FN-01 Sofa').by_room
  && mq && mq.params.by_room === true, r.txt);
check('interior_takeoff: totals per category (FL = 24.35 + 5.5)', boq.totals.FL && boq.totals.FL.quantity === 29.85 && boq.totals.FL.lines === 2
  && boq.totals.FL.category === 'Floor finishes', JSON.stringify(boq.totals));
behaviours.set('measure_tags', [{ reply: MT_REPLY }]);
r = await S.tool('interior_takeoff', { measures: { Kitchen: 'plan_area', fn: 'elevation_area', 'ZZ-09': 'count' }, language: 'vi' });
boq = JSON.parse(r.txt);
check('interior_takeoff: measures override by tag name and by code (case-insensitive code key)', row('Kitchen').quantity === 3 && row('FN-01 Sofa').measured_as === 'elevation_area', r.txt);
check('interior_takeoff: a measures key that matches no tag is reported', (boq.warnings || []).some((w) => w.includes('matching no tag: ZZ-09')), JSON.stringify(boq.warnings));
check('interior_takeoff: language=vi -> Vietnamese category names', boq.totals.FL && boq.totals.FL.category === 'Sàn', JSON.stringify(boq.totals));
received.length = 0;
behaviours.set('measure_tags', [{ reply: MT_REPLY }]);
r = await S.tool('interior_takeoff', { by_room: true });
boq = JSON.parse(r.txt);
const mq2 = received.find((q) => q.cmd === 'measure_tags');
check('interior_takeoff by_room: asks the bridge for rooms', mq2 && mq2.params.by_room === true, JSON.stringify(mq2 && mq2.params));
check('interior_takeoff by_room: FL-01 split per room in its unit, the rooms adding up to the row (20.004 + 4.3416 -> 20.01 + 4.34 = 24.35)', row('FL-01 Engineered oak floor 12mm').by_room
  && row('FL-01 Engineered oak floor 12mm').by_room['Living room'] === 20.01 && row('FL-01 Engineered oak floor 12mm').by_room['Level 2 / Bedroom 1'] === 4.34
  && row('FL-01 Engineered oak floor 12mm').quantity === 24.35, r.txt);
check('interior_takeoff by_room: counts per room, objects outside rooms under "(no room)" listed last', row('FN-01 Sofa').by_room['Living room'] === 2
  && row('SK-01 Oak skirting 80mm').by_room['(no room)'] === 15.23 && boq.rooms[boq.rooms.length - 1] === '(no room)', JSON.stringify(boq.rooms) + r.txt);
check('interior_takeoff by_room: rooms in natural order (Bedroom 2 before Bedroom 10)', boq.rooms.indexOf('Bedroom 2') >= 0
  && boq.rooms.indexOf('Bedroom 2') < boq.rooms.indexOf('Bedroom 10'), JSON.stringify(boq.rooms));
check('interior_takeoff: max_thickness_mm sent to the bridge (default 600)', mq2 && mq2.params.max_thickness_mm === 600, JSON.stringify(mq2 && mq2.params));
behaviours.set('measure_tags', [{ reply: { ...MT_REPLY, rooms: undefined } }]);
r = await S.tool('interior_takeoff', { by_room: true });
check('interior_takeoff by_room with an old bridge (no rooms) -> asks to update the bridge', r.isError && r.txt.includes('install_sketchup_bridge'), r.txt);
const roomCsv = path.join(appdata, 'boq', 'rooms.csv');
behaviours.set('measure_tags', [{ reply: MT_REPLY }]);
r = await S.tool('interior_takeoff', { by_room: true, csv_path: roomCsv, language: 'vi' });
const rc = fs.existsSync(roomCsv) ? fs.readFileSync(roomCsv, 'utf8').split('\r\n') : [];
check('interior_takeoff by_room csv: one column per room after Tổng, then Cách đo, Diễn giải and Cảnh báo; last line says it comes from software', !r.isError
  && rc[0] === BOM + 'Mã,Tag,Hạng mục,Đơn vị,Tổng,Bedroom 2,Bedroom 10,Level 2 / Bedroom 1,Living room,(chưa có phòng),Cách đo,Diễn giải,Cảnh báo'
  && rc.some((l) => l.startsWith('FL-01,') && l.includes(',24.35,,,4.34,20.01,,')) && rc.some((l) => l.startsWith('Khối lượng đo bằng phần mềm')), rc.slice(0, 3).join(' | '));
const csvCells = (line) => { let n = 1; let q = false; for (const ch of line) { if (ch === '"') q = !q; else if (ch === ',' && !q) n++; } return n; };
check('interior_takeoff by_room csv: every line has as many cells as the header', rc.filter(Boolean).every((l) => csvCells(l) === csvCells(rc[0])),
  rc.map(csvCells).join(','));
received.length = 0;
await S.tool('make_group', { entity_ids: [3, '4'], name: 'Living room' });
await S.tool('make_group', { entity_ids: [3], name: 'Skirting', tag: 'SK-01 Oak skirting' });
const mg = received.filter((q) => q.cmd === 'make_group');
check('make_group: room without tag -> no tag_style; with a standard tag -> tag_style', mg[0] && JSON.stringify(mg[0].params.entity_ids) === '[3,4]'
  && !('tag_style' in mg[0].params) && mg[1] && mg[1].params.tag_style && mg[1].params.tag_style.folder === 'SK Skirting', JSON.stringify(mg.map((q) => q.params)));
r = await S.tool('make_group', { name: 'x' });
check('make_group without entity_ids -> validation error', r.isError, r.txt);
const csvFile = path.join(appdata, 'boq', 'takeoff.csv');
behaviours.set('measure_tags', [{ reply: MT_REPLY }]);
r = await S.tool('interior_takeoff', { csv_path: csvFile, csv_format: 'semicolon', language: 'vi' });
const csv = fs.existsSync(csvFile) ? fs.readFileSync(csvFile, 'utf8') : '';
check('interior_takeoff csv: written with BOM, Vietnamese headers, ";" and decimal comma', !r.isError && csv.startsWith(BOM + 'Mã;Tag;')
  && csv.includes(';24,35;') && csv.includes('\r\n'), r.txt + ' | ' + csv.slice(0, 120));
received.length = 0;
r = await S.tool('interior_takeoff', { csv_path: csvFile });
check('interior_takeoff csv: existing file is not replaced without overwrite, and the bridge is not asked first', r.isError
  && r.txt.includes('overwrite=true') && !received.some((q) => q.cmd === 'measure_tags'), r.txt);
behaviours.set('measure_tags', [{ reply: MT_REPLY }]);
r = await S.tool('interior_takeoff', { csv_path: csvFile, overwrite: true });
check('interior_takeoff csv: overwrite=true replaces it (comma format)', !r.isError && fs.readFileSync(csvFile, 'utf8').startsWith(BOM + 'Code,Tag,'), r.txt);
r = await S.tool('interior_takeoff', { csv_path: 'boq.csv' });
check('interior_takeoff csv: relative path -> error', r.isError && r.txt.includes('absolute path'), r.txt);
r = await S.tool('interior_takeoff', { csv_path: path.join(appdata, 'boq', 'takeoff.skp') });
check('interior_takeoff csv: only .csv files are written', r.isError && r.txt.includes('.csv'), r.txt);
if (process.platform === 'win32') {
  r = await S.tool('interior_takeoff', { csv_path: '/BOQ/takeoff.csv' });
  check('interior_takeoff csv: Windows path without a drive letter -> error', r.isError && r.txt.includes('drive letter'), r.txt);
  behaviours.set('measure_tags', [{ reply: MT_REPLY }]);
  r = await S.tool('interior_takeoff', { csv_path: '//no-such-server-sumcp/share/boq.csv' });
  check('interior_takeoff csv: UNC path accepted; a write failure keeps the BOQ and reports csv.error', !r.isError
    && JSON.parse(r.txt).rows.length > 0 && JSON.parse(r.txt).csv && JSON.parse(r.txt).csv.error, r.txt.slice(0, 300));
}

// 19: create_room (tag styles, language guess, labels)
received.length = 0;
r = await S.tool('create_room', {
  name: 'Phòng khách', points: [[0, 0], [5000, 0], [5000, 4000], [0, 4000]], height: 2800,
  floor: { tag: 'FL-01 Sàn gỗ' }, walls: { tag: 'WL-01 Sơn trắng', by_edge: { 2: { tag: 'WL-02 Ốp gỗ' } } },
  openings: [{ edge: 1, offset: 500, width: 900, height: 2100, tag: 'DR-01 Cửa gỗ' }],
});
let cr = received.find((q) => q.cmd === 'create_room');
check('create_room: tag_styles for every standard tag (also by_edge and openings)', cr && cr.params.tag_styles
  && ['FL-01 Sàn gỗ', 'WL-01 Sơn trắng', 'WL-02 Ốp gỗ', 'DR-01 Cửa gỗ'].every((t) => cr.params.tag_styles[t] && cr.params.tag_styles[t].folder_code),
  JSON.stringify(cr && cr.params.tag_styles));
check('create_room: Vietnamese room name -> language vi; defaults level 0', cr && cr.params.language === 'vi' && cr.params.level === 0
  && cr.params.openings[0].sill === 0, JSON.stringify(cr && cr.params));
received.length = 0;
await S.tool('create_room', { name: 'Wohnzimmer', points: [[0, 0], [3000, 0], [3000, 3000]], labels: { wall: 'Wand' } });
cr = received.find((q) => q.cmd === 'create_room');
check('create_room: other languages -> en + custom labels passed', cr && cr.params.language === 'en' && cr.params.labels.wall === 'Wand', JSON.stringify(cr && cr.params));
r = await S.tool('create_room', { name: 'x', points: [[0, 0], [1, 0]] });
check('create_room: fewer than 3 points -> validation error', r.isError, r.txt);
r = await S.tool('create_room', { name: 'x', points: [[0, 0], [1000, 0], [0, 1000]], openings: [{ edge: 0, width: 900, height: 2100 }] });
check('create_room: edge numbers start at 1', r.isError, r.txt);

// 20: check_model messages
behaviours.set('check_model', [{ reply: {
  summary: { length_unit: 'inch', saved: false, max_nesting: 8, file_mb: null },
  raw_top_faces: 12,
  untagged_geometry: { count: 1, in: [{ id: 5, name: 'Table', faces: 6 }] },
  raw_tagged: { count: 3, in: [{ id: 7, name: 'Wall', count: 3 }] },
  inside_out: { count: 1, items: [{ id: 8, name: 'Box', definition: 'Box' }] },
  duplicates: { count: 1, items: [{ id: 9, same_as: 4, name: 'Chair', in: '(top level)' }] },
  stray_edges: { count: 4, in: [{ id: null, name: '(top level)', edges: 4 }] }, tiny_edges: 2,
  unused: { definitions: ['Old'], definitions_n: 1, materials: [], materials_n: 0, tags: ['Temp'], tags_n: 1 },
  heavy_textures: [{ name: 'Marble', px: [8000, 8000] }], heavy_definitions: [],
  hidden: { objects: 2, tags: ['CL-01 Ceiling'] },
  tags_in_use: ['FL-01 Oak', 'Walls', 'ZZ-01 Odd'], purged: null,
} }]);
r = await S.tool('check_model', {});
const hm = JSON.parse(r.txt);
const hid = (id) => hm.issues.find((i) => i.id === id);
check('check_model: warnings first, with messages naming ids', !r.isError && hm.issues[0].severity === 'warning' && hid('duplicates')
  && hid('duplicates').message.includes('copy of id 4') && hid('inside_out').message.includes('Box (id 8)'), r.txt);
check('check_model: tag naming and unknown codes from the tag standard', hid('tag_names') && hid('tag_names').message.includes('Walls')
  && hid('unknown_codes') && hid('unknown_codes').message.includes('ZZ-01 Odd') && !hid('tag_names').message.includes('FL-01'), r.txt);
check('check_model: units, nesting, never saved, unused, textures reported as info', ['units', 'nesting', 'not_saved', 'unused', 'heavy_textures', 'hidden']
  .every((k) => hid(k) && hid(k).severity === 'info') && hm.counts.warning === 5, JSON.stringify(hm.counts));
check('check_model: is read only (no purge parameter is sent)', received.some((q) => q.cmd === 'check_model' && !('purge' in q.params)
  && !('purge_only' in q.params)), JSON.stringify(received.map((q) => q.params)));
received.length = 0;
behaviours.set('check_model', [{ reply: { purged: { definitions: 1, materials: 0, tags: 1 } } }]);
r = await S.tool('purge_unused', {});
check('purge_unused: sends purge_only to the bridge and reports what was removed', received.some((q) => q.cmd === 'check_model'
  && q.params.purge_only === true) && JSON.parse(r.txt).purged.tags === 1, r.txt);
behaviours.set('check_model', [{ hang: true }]);
r = await S.tool('purge_unused', {});
check('purge_unused timeout -> "MAY HAVE ALREADY RUN" (not the read-only hint)', r.isError && r.txt.includes('MAY HAVE ALREADY RUN')
  && !r.txt.includes('does not modify the model'), r.txt);
const listed = await S.rpc('tools/list', {});
const ann = (n) => (listed.result.tools.find((t) => t.name === n) || {}).annotations || {};
check('annotations: check_model read only; purge_unused and create_scenes destructive', ann('check_model').readOnlyHint === true
  && ann('purge_unused').destructiveHint === true && ann('create_scenes').destructiveHint === true, JSON.stringify([ann('check_model'), ann('create_scenes')]));

// 20b: strict schemas, by_edge keys, language
r = await S.tool('create_room', { name: 'x', points: [[0, 0], [3000, 0], [3000, 3000]], openings: [{ edge: 1, width: 900, height: 1200, sill_mm: 900 }] });
check('create_room: a misspelt key (sill_mm) is an error, not silently dropped', r.isError && /sill_mm/.test(r.txt), r.txt);
r = await S.tool('create_room', { name: 'x', points: [[0, 0], [3000, 0], [3000, 3000]], walls: { tag: 'WL-01', by_edge: { north: { tag: 'WL-02' } } } });
check('create_room: by_edge keys must be edge numbers', r.isError, r.txt);
r = await S.tool('create_room', { name: 'x', points: [[0, 0], [3000, 0], [3000, 3000]], floor: { thickness_mm: 20 } });
check('create_room: floor.thickness_mm (unknown key) -> error', r.isError, r.txt);
received.length = 0;
await S.tool('create_room', { name: 'Bucătărie', points: [[0, 0], [3000, 0], [3000, 3000]], floor: { tag: 'FL-01 Gresie' } });
await S.tool('create_room', { name: 'Living', points: [[0, 0], [3000, 0], [3000, 3000]], floor: { tag: 'FL-01 Oak' }, language: 'vi' });
const crs = received.filter((q) => q.cmd === 'create_room');
check('create_room: Romanian "Bucătărie" is not taken for Vietnamese', crs[0] && crs[0].params.language === 'en'
  && crs[0].params.tag_styles['FL-01 Gresie'].folder === 'FL Floor finishes', JSON.stringify(crs[0] && crs[0].params));
check('create_room: explicit language=vi also names the tag folders in Vietnamese', crs[1] && crs[1].params.tag_styles['FL-01 Oak'].folder === 'FL Sàn',
  JSON.stringify(crs[1] && crs[1].params.tag_styles));

// 21: create_scenes forwarding
received.length = 0;
await S.tool('create_scenes', { kinds: ['plan', 'elevations'], labels: { plan: 'Grundriss', elevation: 'Ansicht' } });
const cs = received.find((q) => q.cmd === 'create_scenes');
check('create_scenes: kinds, cut height, standard codes and labels (elevation -> elev)', cs && JSON.stringify(cs.params.kinds) === '["plan","elevations"]'
  && cs.params.cut_height === 1200 && cs.params.codes.ceiling_show.includes('CL') && cs.params.labels.elev === 'Ansicht'
  && cs.params.labels.plan === 'Grundriss' && cs.params.replace === true, JSON.stringify(cs && cs.params));

// 22: check_design messages and limits
received.length = 0;
behaviours.set('check_design', [{ reply: {
  issues: [
    { check: 'ceiling_height', severity: 'error', room: 'Bedroom', value_mm: 2350, limit_mm: 2400, objects: [] },
    { check: 'clash', severity: 'warning', room: 'Living', value_mm: 120, limit_mm: 10,
      objects: [{ id: 1, name: 'Sofa', tag: 'FN-01 Sofa' }, { id: 2, name: 'Living - wall 1', tag: 'WL-01 Paint' }] },
  ], objects_checked: 12, rooms: ['Bedroom', 'Living', 'Kitchen'], hidden: [],
  kitchen_items: [
    { id: 21, name: 'Piano cottura 60', def: 'Hob IT', tag: 'EQ-01 Hob', code: 'EQ', room: 'Kitchen', x_mm: 0, y_mm: 0 },
    { id: 22, name: 'Abwasch links', def: 'x', tag: 'SN-01 Sink', code: 'SN', room: 'Kitchen', x_mm: 3000, y_mm: 0 },
    { id: 23, name: 'TỦ LẠNH Samsung', def: 'x', tag: 'EQ-02 Fridge', code: 'EQ', room: 'Kitchen', x_mm: 3000, y_mm: 6000 },
    { id: 24, name: 'Placard', def: 'Wardrobe', tag: 'JN-01', code: 'JN', room: 'Kitchen', x_mm: 50, y_mm: 50 },
  ],
} }]);
r = await S.tool('check_design', { limits: { min_passage_mm: 900 }, kitchen_words: { sink: ['Abwasch'] } });
const dsg = JSON.parse(r.txt);
const cd = received.find((q) => q.cmd === 'check_design');
check('check_design: default limits merged with overrides; generic ceiling default 2400', cd && cd.params.limits.min_passage_mm === 900
  && cd.params.limits.min_ceiling_height_mm === 2400 && dsg.limits.min_passage_mm === 900, JSON.stringify(cd && cd.params.limits));
const tri = dsg.issues.find((i) => i.check === 'kitchen_triangle');
check('check_design: kitchen triangle from whole words in any language ("Piano cottura" = hob, not sink "pia"; "TỦ LẠNH"; extra word "Abwasch")',
  tri && tri.objects.map((o) => o.id).join() === '22,21,23' && tri.value_mm === 3000 + 6708 + 6000, JSON.stringify(tri));
check('check_design: messages and counts', dsg.issues[1].message === 'Sofa (FN-01 Sofa, id 1) and Living - wall 1 (WL-01 Paint, id 2) overlap by 120 mm.'
  && dsg.issues[0].message.includes('2350 mm') && tri && tri.message.includes('3600-7900') && dsg.counts.clash === 1, r.txt);
r = await S.tool('check_design', { limits: { kitchen_triangle_mm: [7900, 3600] } });
check('check_design: kitchen_triangle_mm min > max -> validation error', r.isError, r.txt);
r = await S.tool('check_design', { limits: { min_ceiling_height: 2600 } });
check('check_design: misspelt limit (no _mm) -> error, not ignored', r.isError, r.txt);

// 22b: sliding words, kitchen sink preference, open sides, purge keep codes, section tag label
received.length = 0;
behaviours.set('check_design', [{ reply: {
  issues: [], objects_checked: 5, rooms: ['Kitchen'], hidden: [],
  kitchen_items: [
    { id: 31, name: 'Sink cabinet 800', def: 'x', tag: 'JN-01 Base units', code: 'JN', room: 'Kitchen', x_mm: 0, y_mm: 0 },
    { id: 32, name: 'Kitchen sink', def: 'x', tag: 'SN-01 Sink', code: 'SN', room: 'Kitchen', x_mm: 1000, y_mm: 0 },
    { id: 33, name: 'Hob', def: 'x', tag: 'EQ-01 Hob', code: 'EQ', room: 'Kitchen', x_mm: 9000, y_mm: 0 },
    { id: 34, name: 'Fridge', def: 'x', tag: 'EQ-02 Fridge', code: 'EQ', room: 'Kitchen', x_mm: 9000, y_mm: 9000 },
    { id: 35, name: 'Sink', def: 'x', tag: 'SN-02', code: 'SN', room: '', x_mm: 0, y_mm: 0 },
    { id: 36, name: 'Hob', def: 'x', tag: 'EQ-01', code: 'EQ', room: '', x_mm: 0, y_mm: 0 },
    { id: 37, name: 'Fridge', def: 'x', tag: 'EQ-02', code: 'EQ', room: '', x_mm: 0, y_mm: 0 },
  ],
} }]);
r = await S.tool('check_design', { sliding_words: ['Hebeschiebetür'] });
const dsg2 = JSON.parse(r.txt);
const cd2 = received.find((q) => q.cmd === 'check_design');
check('check_design: sliding words (built-in + extra, lower case) are sent to the bridge', cd2 && cd2.params.sliding_words.includes('lùa')
  && cd2.params.sliding_words.includes('hebeschiebetür'), JSON.stringify(cd2 && cd2.params.sliding_words));
const tri2 = dsg2.issues.filter((i) => i.check === 'kitchen_triangle');
check('check_design: the SN-tagged sink is preferred over a cabinet named "sink"; items with no room are skipped',
  tri2.length === 1 && tri2[0].objects[0].id === 32, JSON.stringify(tri2));
received.length = 0;
await S.tool('create_room', { name: 'Hall', points: [[0, 0], [3000, 0], [3000, 3000], [0, 3000]], walls: { tag: 'WL-01 Paint', by_edge: { 4: { none: true } } } });
cr = received.find((q) => q.cmd === 'create_room');
check('create_room: by_edge {"4": {"none": true}} is forwarded (open side)', cr && cr.params.walls.by_edge['4'].none === true, JSON.stringify(cr && cr.params.walls));
received.length = 0;
behaviours.set('check_model', [{ reply: { purged: { definitions: 0, materials: 0, tags: 0 } } }, { reply: { purged: { definitions: 0, materials: 0, tags: 0 } } }]);
await S.tool('purge_unused', {});
await S.tool('purge_unused', { keep_standard_tags: false });
const pu = received.filter((q) => q.cmd === 'check_model');
check('purge_unused: keeps the standard codes by default, none with keep_standard_tags=false', pu.length === 2
  && ['FL', 'WL', 'CL', 'RF'].every((c) => pu[0].params.keep_codes.includes(c)) && pu[1].params.keep_codes.length === 0, JSON.stringify(pu.map((q) => q.params)));
received.length = 0;
await S.tool('create_scenes', { labels: { section_tag: 'Schnitte' } });
const cs2 = received.find((q) => q.cmd === 'create_scenes');
check('create_scenes: labels.section_tag -> sections', cs2 && cs2.params.labels.sections === 'Schnitte' && !('elev' in cs2.params.labels), JSON.stringify(cs2 && cs2.params));
r = await S.tool('create_scenes', { labels: { sections: 'Schnitte' } });
check('create_scenes: unknown label key -> error', r.isError, r.txt);

// 22c: kitchen matching (compounds, digits, tags, hoods), not-checked notes, Vietnamese word list, check_model kept tags
const kitchenRoom = (room, list) => list.map(([id, name, tag, code, x, y]) => ({ id, name, def: '', tag, code, room, x_mm: x, y_mm: y }));
behaviours.set('check_design', [{ reply: {
  issues: [], objects_checked: 9, rooms: ['Küche', 'Kitchen', 'Bath', 'Galley'], hidden: [], not_checked: ['Ceiling height not checked in Bath: no FL object.'],
  kitchen_items: [
    ...kitchenRoom('Küche', [[41, 'Edelstahlspüle', 'SN-01', 'SN', 0, 0], [42, 'Induktionskochfeld', 'EQ-01', 'EQ', 9000, 0], [43, 'Einbaukühlschrank', 'EQ-02', 'EQ', 9000, 9000]]),
    ...kitchenRoom('Kitchen', [[51, 'Franke 123', 'SN-01 Kitchen sink', 'SN', 0, 0], [52, 'Range hood', 'EQ-03 Hood', 'EQ', 100, 100],
      [53, 'Hob2', 'EQ-01', 'EQ', 9000, 0], [54, 'Fridge1', 'EQ-02', 'EQ', 9000, 9000]]),
    ...kitchenRoom('Bath', [[61, 'Sink', 'SN-05 Basin', 'SN', 0, 0]]),
    ...kitchenRoom('Galley', [[71, 'Sink', 'SN-01', 'SN', 0, 0], [72, 'Stove', 'EQ-01', 'EQ', 900, 0]]),
  ],
} }]);
r = await S.tool('check_design', {});
const dsg3 = JSON.parse(r.txt);
const triOf = (room) => dsg3.issues.find((i) => i.check === 'kitchen_triangle' && i.room === room);
check('kitchen: German compounds (Edelstahlspüle, Induktionskochfeld, Einbaukühlschrank)', triOf('Küche')
  && triOf('Küche').objects.map((o) => o.id).join() === '41,42,43', JSON.stringify(dsg3.issues));
check('kitchen: sink found by its tag, "Range hood" is not the hob, digits split words (Hob2, Fridge1)', triOf('Kitchen')
  && triOf('Kitchen').objects.map((o) => o.id).join() === '51,53,54', JSON.stringify(triOf('Kitchen')));
check('kitchen: a hob without a fridge -> not_checked note; a bathroom sink alone -> nothing; bridge notes kept',
  dsg3.not_checked && dsg3.not_checked.some((n) => n.includes('Galley') && n.includes('no fridge')) && !dsg3.not_checked.some((n) => n.startsWith('Kitchen work triangle not checked in Bath'))
  && dsg3.not_checked.includes('Ceiling height not checked in Bath: no FL object.') && /not_checked/.test(dsg3.notes[0]), JSON.stringify(dsg3.not_checked));
received.length = 0;
await S.tool('create_room', { name: 'Phòng khách', points: [[0, 0], [3000, 0], [3000, 3000]], floor: { tag: 'FL-01 Oak' } });
cr = received.find((q) => q.cmd === 'create_room');
check('create_room: "Phòng khách" alone (no Vietnamese-only letters) -> vi by the word list', cr && cr.params.language === 'vi', JSON.stringify(cr && cr.params));
received.length = 0;
await S.tool('setup_tags', { tags: ['LT-01 Đèn downlight', 'FL-03 Sàn đá'] });
ct = received.find((q) => q.cmd === 'create_tags');
check('setup_tags: "Đèn", "đá" -> Vietnamese folders', ct && ct.params.tags[0].folder === 'LT Đèn' && ct.params.tags[1].folder === 'FL Sàn',
  JSON.stringify(ct && ct.params.tags));
received.length = 0;
behaviours.set('check_model', [{ reply: { unused: { definitions: [], definitions_n: 0, materials: [], materials_n: 0, tags: ['FL-01 Oak', 'Temp'], tags_n: 2, tags_standard_n: 1 } } }]);
r = await S.tool('check_model', {});
const um = JSON.parse(r.txt).issues.find((i) => i.id === 'unused');
check('check_model: standard codes sent; empty standard tags that purge keeps are counted apart', received.some((q) => q.cmd === 'check_model'
  && q.params.keep_codes && q.params.keep_codes.includes('FL')) && um && um.message.includes('1 of them empty standard tags'), JSON.stringify(um));

// 23 (1.4.1): opening types, run_ruby options, export options, decomposed (NFD) tag names
received.length = 0;
await S.tool('create_room', { name: 'Lobby', points: [[0, 0], [6000, 0], [6000, 4000], [0, 4000]], height: 2800,
  openings: [{ edge: 3, offset: 900, width: 4600, height: 2800, tag: 'GL-01 Glass wall' }, { edge: 1, width: 900, height: 2100, type: 'opening' }],
  labels: { glass: 'Glaswand' } });
cr = received.find((q) => q.cmd === 'create_room');
check('create_room: opening type and GL tag forwarded (glass folder style, labels.glass)', cr && cr.params.openings[1].type === 'opening'
  && cr.params.tag_styles['GL-01 Glass wall'] && cr.params.tag_styles['GL-01 Glass wall'].folder_code === 'GL' && cr.params.labels.glass === 'Glaswand',
JSON.stringify(cr && cr.params));
r = await S.tool('create_room', { name: 'x', points: [[0, 0], [3000, 0], [3000, 3000]], openings: [{ edge: 1, width: 900, height: 2100, type: 'arch' }] });
check('create_room: unknown opening type -> validation error', r.isError, r.txt);
const listed2 = await S.rpc('tools/list', {});
const toolDesc = (n) => (listed2.result.tools.find((t) => t.name === n) || {}).description || '';
check('create_room: description says edges count from 1 and the parts have their own axes', /numbered from 1: edge 1 runs from point 1 to point 2/.test(toolDesc('create_room'))
  && /own axes/.test(toolDesc('create_room')), toolDesc('create_room'));
received.length = 0;
behaviours.set('run_ruby', [{ reply: { result: '1', stdout: '' } }, { reply: { deferred: true, id: 1 } }]);
await S.tool('run_ruby', { code: '1' });
await S.tool('run_ruby', { code: 'render', deferred: true, undo_step: false });
const rr = received.filter((q) => q.cmd === 'run_ruby');
check('run_ruby: undo_step true / deferred false by default; both forwarded', rr.length === 2 && rr[0].params.undo_step === true
  && rr[0].params.deferred === false && rr[1].params.deferred === true && rr[1].params.undo_step === false, JSON.stringify(rr.map((q) => q.params)));
received.length = 0;
behaviours.set('export_file', [{ reply: { ok: true } }]);
await S.tool('export_file', { path: 'D:/x/model.obj', options: { swap_yz: true, units: 'm' } });
const ef = received.find((q) => q.cmd === 'export_file');
check('export_file: bake_materials on by default, exporter options forwarded', ef && ef.params.bake_materials === true
  && ef.params.options.swap_yz === true && ef.params.options.units === 'm', JSON.stringify(ef && ef.params));
const nfdTag = 'CL-01 Tấm trần'.normalize('NFD');
behaviours.set('measure_tags', [{ reply: { tags: [mt(nfdTag, { count: 4, plan_area_m2: 2, length_m: 9 })], untagged: [], rooms: [], hidden: [], excluded: {}, selection_only: false } }]);
r = await S.tool('interior_takeoff', { measures: { ['CL-01 Tấm trần'.normalize('NFC')]: 'length' } });
const nb = JSON.parse(r.txt);
check('interior_takeoff: a measures key typed in NFC matches a tag stored decomposed (NFD)', nb.rows[0] && nb.rows[0].measured_as === 'length'
  && !(nb.warnings || []).some((w) => /matching no tag/.test(w)), JSON.stringify([nb.rows[0], nb.warnings]));

// 24 (1.5.0): insert_furniture, export_for_render
received.length = 0;
behaviours.set('insert_furniture', [{ reply: { id: 9, type: 'potted_tree_ficus' } }]);
await S.tool('insert_furniture', { type: 'potted_tree_ficus', position: [500, 400, 0], size: { height: 1800 }, tag: 'DE-01 Cây ficus',
  materials: { leaf: 'Lá xanh đậm' } });
const fu = received.find((q) => q.cmd === 'insert_furniture');
check('insert_furniture: type, size, materials forwarded; Vietnamese names -> vi and a DE tag style', fu && fu.params.type === 'potted_tree_ficus'
  && fu.params.size.height === 1800 && fu.params.materials.leaf === 'Lá xanh đậm' && fu.params.language === 'vi'
  && fu.params.tag_style && fu.params.tag_style.folder_code === 'DE' && fu.params.rotation_deg === 0 && fu.params.decor === false,
JSON.stringify(fu && fu.params));
r = await S.tool('insert_furniture', { type: 'sofa_track_arm', size: { radius: 2000 } });
check('insert_furniture: unknown size key -> validation error', r.isError, r.txt);
r = await S.tool('insert_furniture', { type: 'armchair' });
check('insert_furniture: unknown type -> validation error', r.isError, r.txt);
const rdir = fs.mkdtempSync(path.join(os.tmpdir(), 'sumcp-render-'));
behaviours.set('export_for_render', [{ reply: {
  folder: rdir, name: 'Show room', obj: path.join(rdir, 'Show room.obj'), mtl: path.join(rdir, 'Show room.mtl'), units: 'm', up_axis: 'Y',
  faces_given_inherited_material: 12, size_bytes: 100,
  cameras: [{ name: '01 Lối vào', eye: [900, 180, 1600], target: [3800, 5200, 950], up: [0, 0, 1], fov: 72, perspective: true, height_mm: null, aspect: 1.7778, hidden_tags: [] },
    { name: 'Plan', eye: [0, 0, 9000], target: [0, 0, 0], up: [0, 1, 0], fov: null, perspective: false, height_mm: 8000, aspect: 1.5, hidden_tags: ['CL-01'] }],
  lights: [{ name: 'Downlight', tag: 'LT-01 Downlight', room: 'Lobby', center: [1000, 1000, 2790], plan_size: [90, 90], yaw: 0, bottom: 2785, top: 2800 }],
  missing_scenes: ['Old'],
} }]);
r = await S.tool('export_for_render', { folder: rdir, scenes: ['01 Lối vào', 'Plan', 'Old'] });
const exr = JSON.parse(r.txt);
const camsFile = JSON.parse(fs.readFileSync(path.join(rdir, 'Show room_cameras.json'), 'utf8'));
const lightsFile = JSON.parse(fs.readFileSync(path.join(rdir, 'Show room_lights.json'), 'utf8'));
const py = fs.readFileSync(path.join(rdir, 'Show room_blender.py'), 'utf8');
check('export_for_render: <name>_cameras.json and <name>_lights.json written; script points at the OBJ and the .blend', !r.isError && camsFile.length === 2
  && camsFile[0].name === '01 Lối vào' && lightsFile[0].tag === 'LT-01 Downlight' && py.includes(JSON.stringify(path.join(rdir, 'Show room.obj')))
  && py.includes(JSON.stringify(path.join(rdir, 'Show room.blend'))) && exr.run.includes('Show room_blender.py') && exr.missing_scenes[0] === 'Old', r.txt);
const pyc = spawnSync('python', ['-c', 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())', path.join(rdir, 'Show room_blender.py')], { encoding: 'utf8' });
check('export_for_render: the Blender script is valid Python (skipped when python is missing)', pyc.error ? true : pyc.status === 0, pyc.stderr || String(pyc.error));
fs.rmSync(rdir, { recursive: true, force: true });
r = await S.tool('export_for_render', { folder: 'render/out' });
check('export_for_render: a relative folder is refused (SketchUp and the server would not agree on it)', r.isError, r.txt);

// 26: export_web_walk - the page, walk.json in metres and glTF axes (Y up), warnings, the local preview
const wdir = fs.mkdtempSync(path.join(os.tmpdir(), 'sumcp-walk-'));
fs.mkdirSync(path.join(wdir, 'model'));
fs.writeFileSync(path.join(wdir, 'model', 'scene.gltf'), '{"asset":{"version":"2.0"}}');
received.length = 0;
behaviours.set('export_web_walk', [{ reply: {
  folder: wdir, gltf: path.join(wdir, 'model', 'scene.gltf'), title: 'Căn hộ <mẫu>',
  stats: { triangles_stored: 120000, triangles_drawn: 480000, vertices: 300000, draw_calls: 42, merged_batches: 30, instanced_components: 12,
    instanced_placements: 400, materials: 30, textures: 5, texture_bytes: 2000000, largest_texture_px: 4096, bin_bytes: 9000000,
    min_m: [-1, 0, -8], max_m: [6, 3, 0.2] },
  heavy_components: [{ component: 'Ficus', triangles: 60000, placements: 4 }],
  cameras: [{ name: '01 Lối vào', eye: [900, 180, 1600], target: [3800, 5200, 950], up: [0, 0, 1], fov: 72, perspective: true },
    { name: 'Plan', eye: [0, 0, 9000], target: [0, 0, 0], up: [0, 1, 0], fov: null, perspective: false }],
  rooms: [{ name: 'Phòng khách', level: null, min: [0, 0, 0], max: [5000, 7000, 2800] }],
  lights: [{ name: 'Downlight', tag: 'LT-01 Downlight', room: 'Phòng khách', center: [1000, 2000, 2790], plan_size: [90, 90], yaw: 0, bottom: 2785, top: 2800 }],
  sun: [0.3, -0.5, 0.81], north_angle: 0, missing_scenes: [],
} }]);
r = await S.tool('export_web_walk', { folder: wdir, preview: true, overwrite: true });
const ww = JSON.parse(r.txt);
const wcfg = JSON.parse(fs.readFileSync(path.join(wdir, 'model', 'walk.json'), 'utf8'));
const whtml = fs.readFileSync(path.join(wdir, 'index.html'), 'utf8');
const wsent = received.find((q) => q.cmd === 'export_web_walk');
check('export_web_walk: index.html (title escaped, language vi), app.js, walk.css, LICENSES.txt, README.txt written; overwrite forwarded',
  !r.isError && whtml.includes('<title>Căn hộ &lt;mẫu&gt;</title>') && whtml.includes('lang="vi"') && !whtml.includes('{{')
  && ['app.js', 'walk.css', 'LICENSES.txt', 'README.txt'].every((f) => fs.statSync(path.join(wdir, f)).size > 0)
  && wsent.params.overwrite === true && wsent.params.instancing === true, r.txt);
check('export_web_walk: walk.json in metres with Y up: the perspective scene only, room box ordered, light under its fitting, sun',
  wcfg.stops.length === 1 && wcfg.stops[0].name === '01 Lối vào' && JSON.stringify(wcfg.stops[0].pos) === '[0.9,1.6,-0.18]'
  && JSON.stringify(wcfg.stops[0].target) === '[3.8,0.95,-5.2]' && JSON.stringify(wcfg.rooms[0].min) === '[0,0,-7]'
  && JSON.stringify(wcfg.rooms[0].max) === '[5,2.8,0]' && JSON.stringify(wcfg.lights[0].pos) === '[1,2.785,-2]'
  && JSON.stringify(wcfg.sun.dir) === '[0.3,0.81,0.5]' && wcfg.bounds.max[1] === 3, JSON.stringify(wcfg));
check('export_web_walk: warnings for a phone-heavy model, a 4096 px texture and a heavy component; views listed',
  ww.views.length === 1 && ww.warnings.some((w) => /480000 triangles/.test(w) && /phone/.test(w))
  && ww.warnings.some((w) => /4096 px/.test(w)) && ww.warnings.some((w) => /Ficus/.test(w)), JSON.stringify(ww.warnings));
const wpage = await fetch(ww.preview_url);
const wmodel = await fetch(new URL('model/walk.json', ww.preview_url));
const wout = await fetch(new URL('..%2F..%2Fsecret.txt', ww.preview_url));
const wout2 = await fetch(`${ww.preview_url}%2e%2e/%2e%2e/windows/win.ini`);
check('export_web_walk: preview serves the page and the model on 127.0.0.1 and nothing outside the folder',
  /^http:\/\/127\.0\.0\.1:\d+\/$/.test(ww.preview_url) && wpage.status === 200 && (await wpage.text()).includes('app.js')
  && wmodel.status === 200 && wmodel.headers.get('content-type') === 'application/json' && wout.status >= 400 && wout2.status >= 400,
  `${wpage.status} ${wmodel.status} ${wout.status} ${wout2.status}`);
const wask = (p, host) => new Promise((resolve) => {
  const u = new URL(ww.preview_url);
  http.get({ host: u.hostname, port: u.port, path: p, headers: { host: host ?? u.host } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', (e) => resolve(e.code));
});
const wzero = await wask('/%00'), wother = await wask('/', 'evil.example:80'), wstill = await wask('/');
check('export_web_walk: preview refuses a path with a zero byte (without stopping the server) and a host name that is not this computer',
  wzero === 403 && wother === 403 && wstill === 200, JSON.stringify([wzero, wother, wstill]));
// a folder with files of the user: nothing is written and SketchUp is not asked, unless overwrite=true
const wown = fs.mkdtempSync(path.join(os.tmpdir(), 'sumcp-own-'));
fs.writeFileSync(path.join(wown, 'README.txt'), 'mine');
received.length = 0;
r = await S.tool('export_web_walk', { folder: wown });
check('export_web_walk: a README.txt of the user is not replaced without overwrite=true, and SketchUp is not asked to export',
  r.isError && /README\.txt already exists/.test(r.txt) && fs.readFileSync(path.join(wown, 'README.txt'), 'utf8') === 'mine' && fs.readdirSync(wown).length === 1
  && !received.some((q) => q.cmd === 'export_web_walk'), r.txt);
fs.rmSync(wown, { recursive: true, force: true });
// bake=true: the bridge is asked for lightmap coordinates, a stale lightmap is removed, the script is written; Blender missing -> the command
fs.mkdirSync(path.join(wdir, 'model'), { recursive: true });
fs.writeFileSync(path.join(wdir, 'model', 'lightmap.json'), '{"file":"lightmap.jpg"}');
received.length = 0;
behaviours.set('export_web_walk', [{ reply: { folder: wdir, title: 'Bake', cameras: [], rooms: [], lights: [], sun: null,
  stats: { triangles_drawn: 10, draw_calls: 1, min_m: [0, 0, 0], max_m: [1, 1, 1], lightmap: { size: 2048, texels_per_m: 40, charts: 6, rows_used: 0.1 } } } }]);
const S3 = startServer({ SKETCHUP_MCP_PORT: String(FAKE_PORT), BLENDER: path.join(wdir, 'no-blender.exe') });
await S3.init();
r = await S3.tool('export_web_walk', { folder: wdir, bake: true, lightmap_size: 2048, bake_wait: 0, overwrite: true });
const wb = JSON.parse(r.txt);
const wbsent = received.find((q) => q.cmd === 'export_web_walk');
check('export_web_walk bake: lightmap asked from the bridge, stale lightmap removed, script written, missing Blender -> the command to run',
  !r.isError && wbsent.params.lightmap === true && wbsent.params.lightmap_size === 2048 && !fs.existsSync(path.join(wdir, 'model', 'lightmap.json'))
  && fs.readFileSync(path.join(wdir, 'bake', 'bake_lighting.py'), 'utf8').includes('WEBWALK_BAKE') && wb.bake.state === 'blender_not_found'
  && wb.bake.command.includes('bake_lighting.py') && /^[0-9a-f-]{36}$/.test(JSON.parse(fs.readFileSync(path.join(wdir, 'model', 'walk.json'), 'utf8')).export_id) && JSON.parse(fs.readFileSync(path.join(wdir, 'model', 'walk.json'), 'utf8')).lightmap.size === 2048, r.txt);
const pyb = spawnSync('python', ['-c', 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())', path.join(wdir, 'bake', 'bake_lighting.py')], { encoding: 'utf8' });
check('export_web_walk bake: the Blender script is valid Python (skipped when python is missing)', pyb.error ? true : pyb.status === 0, pyb.stderr || String(pyb.error));
S3.child.kill();
fs.rmSync(wdir, { recursive: true, force: true });
r = await S.tool('export_web_walk', { folder: 'web/out' });
check('export_web_walk: a relative folder is refused', r.isError, r.txt);

// 25 (1.6.0): interior_takeoff on real surfaces - breakdown, openings, rule sets, warnings, cross-checks
const op = (n, a, sn, sa) => ({ n, area_m2: a, small_n: sn, small_area_m2: sa });
const none = { plan: op(0, 0, 0, 0), wall: op(0, 0, 0, 0), sheet: op(0, 0, 0, 0) };
const mt16 = (tag, o = {}) => mt(tag, { up_area_m2: 0, down_area_m2: 0, rise_up_m2: 0, rise_down_m2: 0, sides_low_m2: 0, sides_tall_m2: 0,
  reveal_m2: 0, openings: none, wrapped: [], overlaps: [], overlap_n: 0, uncut: [], uncut_n: 0, ...o });
const R16 = {
  tags: [
    mt16('FL-02 Stone stair', { count: 1, plan_area_m2: 4.37, up_area_m2: 4.05, down_area_m2: 4.75, rise_up_m2: 2.72, sides_low_m2: 0.3,
      sides_tall_m2: 5.5, wall_area_m2: 0.5, sheet_area_m2: 0.5, uneven_sides: [{ id: 3, name: 'Tread', size_mm: [1000, 270, 30], sides_m2: [0.27, 0.2] }] }),
    mt16('CL-01 Gypsum ceiling', { count: 1, plan_area_m2: 20, up_area_m2: 20, down_area_m2: 20, rise_down_m2: 3.96, sides_tall_m2: 1,
      overlap_n: 1, overlaps: [{ id: 9, name: 'Board B', size_mm: [4000, 5000, 9], on: { id: 8, name: 'Board A' } }] }),
    mt16('WL-01 Paint', { count: 4, wall_area_m2: 13.51, sheet_area_m2: 14.01, reveal_m2: 1.12,
      openings: { ...none, wall: op(2, 2.09, 1, 0.2) }, uncut_n: 1,
      uncut: [{ id: 30, name: 'Door D2', tag: 'DR-02 Door', wall: { id: 31, name: 'Wall 4', size_mm: [4000, 2800, 10] } }] }),
    mt16('PA-01 Partition', { count: 1, wall_area_m2: 10, sheet_area_m2: 10, reveal_m2: 2 }),
    mt16('FN-01 Sofa', { count: 2 }),
  ],
  rooms: [
    { ...mt16('FL-02 Stone stair', { up_area_m2: 4.05, plan_area_m2: 4.37, rise_up_m2: 2.72, sides_low_m2: 0.3, wall_area_m2: 0.5 }), room: 'Hall' },
    { ...mt16('CL-01 Gypsum ceiling', { down_area_m2: 20, plan_area_m2: 20, rise_down_m2: 3.96, sides_tall_m2: 1 }), room: 'Hall' },
    { ...mt16('WL-01 Paint', { wall_area_m2: 13.51, sheet_area_m2: 14.01, reveal_m2: 1.12, openings: { ...none, wall: op(2, 2.09, 1, 0.2) } }), room: 'Hall' },
  ],
  room_records: [{ room: 'Hall', floor_area_m2: 4.05, ceiling_area_m2: 20, wall_area_net_m2: 46.71 }],
  untagged: [], hidden: [], excluded: {}, selection_only: false,
};
received.length = 0;
behaviours.set('measure_tags', [{ reply: R16 }]);
r = await S.tool('interior_takeoff', {});
boq = JSON.parse(r.txt);
let mq16 = received.find((q) => q.cmd === 'measure_tags');
check('takeoff 1.6: the bridge gets the deduction threshold (0), the door codes and the area/length codes (not FN)', mq16
  && mq16.params.min_deduction_m2 === 0 && JSON.stringify(mq16.params.opening_codes) === '["DR","WN"]'
  && mq16.params.real_codes.includes('FL') && mq16.params.real_codes.includes('SK') && !mq16.params.real_codes.includes('FN')
  && mq16.params.detail === false, JSON.stringify(mq16 && mq16.params));
const fl2 = row('FL-02 Stone stair');
check('takeoff 1.6: floor = surfaces looking up + risers + low fronts + upright boards (4.05 + 2.72 + 0.3 + 0.5 = 7.57)', fl2.quantity === 7.57
  && fl2.main_m2 === 4.05 && fl2.vertical_m2 === 3.52 && /4\.05 \+ vertical parts 3\.52/.test(fl2.workings), JSON.stringify(fl2));
check('takeoff 1.6: tall exposed sides of a floor piece are not included, and said so; uneven sides warned on floors too',
  (fl2.warnings || []).some((w) => /5\.5 m² of exposed vertical sides taller than 400 mm/.test(w)) && (fl2.warnings || []).some((w) => /two sides differ/.test(w)), JSON.stringify(fl2.warnings));
const cl1 = row('CL-01 Gypsum ceiling');
check('takeoff 1.6: ceiling = undersides + drops + exposed fascias (20 + 3.96 + 1 = 24.96); a finish drawn twice is warned', cl1.quantity === 24.96
  && cl1.vertical_m2 === 4.96 && (cl1.warnings || []).some((w) => /counted twice/.test(w) && w.includes('Board B (id 9) on Board A (id 8)')), JSON.stringify(cl1));
const wl1 = row('WL-01 Paint');
check('takeoff 1.6: wall finish = one side + returns/reveals + flat pieces (13.51 + 1.12 + 0.5 = 15.13); gross 15.6 - 2.09 deducted', wl1.quantity === 15.13
  && wl1.main_m2 === 13.51 && wl1.reveals_m2 === 1.62 && wl1.gross_m2 === 15.6 && wl1.deducted_m2 === 2.09 && wl1.openings === 2
  && wl1.not_deducted_m2 === undefined && /gross 15\.6 - openings 2\.09 \(2\) = 13\.51 \+ returns and reveals 1\.62/.test(wl1.workings), JSON.stringify(wl1));
check('takeoff 1.6: a door standing in an uncut wall is warned', (wl1.warnings || []).some((w) => /NOT deducted/.test(w) && w.includes('Door D2 (DR-02 Door, id 30) in Wall 4 (id 31)')), JSON.stringify(wl1.warnings));
check('takeoff 1.6: partitions stay one side only (reveals not added)', row('PA-01 Partition').quantity === 10 && row('PA-01 Partition').reveals_m2 === undefined, JSON.stringify(row('PA-01 Partition')));
check('takeoff 1.6: cross-checks - floor against ceiling, and what create_room built against what is measured', (boq.checks || []).some((c) => /Hall: floor 4\.05 m², ceiling 20 m²/.test(c))
  && (boq.checks || []).some((c) => /Hall: create_room built 46\.71 m² of wall finish, the model now measures 13\.51 m²/.test(c))
  && !(boq.checks || []).some((c) => /of floor finish/.test(c)), JSON.stringify(boq.checks));
check('takeoff 1.6: says the quantities come from software, and which rules were used', /measured by software/.test(boq.notes[0])
  && boq.rules.surfaces === 'real' && boq.rules.min_deduction_m2 === 0 && boq.rules.decimals === 2, JSON.stringify([boq.notes[0], boq.rules]));
received.length = 0;
behaviours.set('measure_tags', [{ reply: R16 }]);
r = await S.tool('interior_takeoff', { rules: 'vn', by_room: true, detail: true });
boq = JSON.parse(r.txt);
mq16 = received.find((q) => q.cmd === 'measure_tags');
const wlv = row('WL-01 Paint');
check('takeoff 1.6 rules=vn: threshold 0.25 sent; the small opening stays in (13.51 + 0.2 + 1.62 = 15.33), 1.89 deducted, 3 decimals', mq16
  && mq16.params.min_deduction_m2 === 0.25 && mq16.params.detail === true && wlv.quantity === 15.33 && wlv.deducted_m2 === 1.89
  && wlv.not_deducted_m2 === 0.2 && wlv.not_deducted === 1 && boq.rules.decimals === 3 && boq.rules.set === 'vn'
  && /small openings not deducted 0\.2 \(1\)/.test(wlv.workings), JSON.stringify([mq16 && mq16.params, wlv, boq.rules]));
check('takeoff 1.6 by_room: the room value uses the same rules as the row', wlv.by_room && wlv.by_room.Hall === 15.33, JSON.stringify(wlv.by_room));
behaviours.set('measure_tags', [{ reply: R16 }]);
r = await S.tool('interior_takeoff', { surfaces: 'main', decimals: 3 });
boq = JSON.parse(r.txt);
check('takeoff 1.6 surfaces=main: the quantities of 1.5 (plan area, one side), no vertical parts or reveals', row('FL-02 Stone stair').quantity === 4.37
  && row('CL-01 Gypsum ceiling').quantity === 20 && row('WL-01 Paint').quantity === 13.51 && row('WL-01 Paint').reveals_m2 === undefined, r.txt.slice(0, 600));
received.length = 0;
behaviours.set('measure_tags', [{ reply: R16 }]);
await S.tool('interior_takeoff', { measures: { FN: 'plan_area' } });
mq16 = received.find((q) => q.cmd === 'measure_tags');
check('takeoff 1.6: a tag given an area unit by hand -> surfaces worked out for every tag', mq16 && !('real_codes' in mq16.params), JSON.stringify(mq16 && mq16.params));
const csv16 = path.join(appdata, 'boq', 'v16.csv');
behaviours.set('measure_tags', [{ reply: R16 }]);
r = await S.tool('interior_takeoff', { csv_path: csv16, csv_format: 'semicolon', rules: 'vn', language: 'vi' });
const c16 = fs.existsSync(csv16) ? fs.readFileSync(csv16, 'utf8').split('\r\n') : [];
check('takeoff 1.6 csv: workings, gross, deducted, openings, not deducted columns; decimal commas in the workings; footer as wide as the table',
  c16[0] && c16[0].includes(';Diễn giải;') && c16[0].includes(';Tổng trước khi trừ (m²);Đã trừ (m²);Số ô mở;Không trừ (m²);')
  && c16.some((l) => l.startsWith('WL-01;') && l.includes('tổng 15,6 - ô mở 2,09 (2) = 13,51') && l.includes(';15,6;1,89;2;0,2;1,62;'))
  && c16.filter(Boolean).every((l) => l.split(';').length === c16[0].split(';').length) && c16.some((l) => l.startsWith('Khối lượng đo bằng phần mềm')),
  c16.slice(0, 5).join(' | '));
// 26 (1.6.1): fixes after the audit of 1.6.0
check('1.6.1 csv: the checks of the whole takeoff are in the file, as wide as the table, before the software line',
  c16.some((l) => l.includes('Lưu ý: Hall: floor 4,05 m²')) && c16.findIndex((l) => l.includes('Lưu ý: ')) >= 0 && c16.findIndex((l) => l.includes('Lưu ý: ')) < c16.findIndex((l) => l.startsWith('Khối lượng đo bằng phần mềm')),
  c16.slice(-5).join(' | '));
behaviours.set('measure_tags', [{ reply: { ...R16, exposure_tests_skipped: 7 } }]);
r = await S.tool('interior_takeoff', {});
check('1.6.1: exposure_tests_skipped is a field of the result as well as a warning', JSON.parse(r.txt).exposure_tests_skipped === 7
  && JSON.parse(r.txt).warnings.some((w) => w.startsWith('7 vertical side(s)')), r.txt.slice(0, 300));
received.length = 0;
const t161 = Date.now();
await S.tool('model_info', {});
const q161 = received[received.length - 1];
check('1.6.1: every request carries the time after which SketchUp must not run it any more', q161 && typeof q161.expires === 'number'
  && q161.expires > t161 && q161.expires < Date.now() + 3600 * 1000, JSON.stringify(q161));
const old161 = path.join(appdata, 'old161.obj');
fs.writeFileSync(old161, 'keep');
for (const [tool, args] of [['export_file', { path: old161 }], ['export_png', { path: old161 }], ['save_model', { path: old161 }]]) {
  received.length = 0;
  r = await S.tool(tool, args);
  check(`1.6.1 ${tool}: an existing file is not replaced without overwrite=true (nothing sent to SketchUp)`,
    r.isError && /already exists/.test(r.txt) && received.length === 0, r.txt);
  r = await S.tool(tool, { ...args, overwrite: true });
  const q = received.find((x) => x.cmd === tool);
  check(`1.6.1 ${tool}: overwrite=true goes through, and the flag is not sent on`, !r.isError && q && q.params.path === old161 && !('overwrite' in q.params), r.txt);
}
received.length = 0;
r = await S.tool('save_model', {});
check('1.6.1 save_model without a path: saves the current file', !r.isError && received.some((x) => x.cmd === 'save_model' && !('path' in x.params)), r.txt);
// 27 (1.7.0): access token, run_ruby switch, rooms with the same name, lists cut short
const tokDir = path.join(appdata, 'SketchUp', 'SketchUp 2026', 'SketchUp', 'Plugins', 'su_mcp');
const hadTokDir = fs.existsSync(tokDir);
fs.mkdirSync(tokDir, { recursive: true });
const tokFile = path.join(tokDir, `token_${FAKE_PORT}.txt`);
fs.writeFileSync(tokFile, 'tok-abc\n');
received.length = 0;
behaviours.set('model_info', [{ error: 'KhuongDoan::SuMcp::BadToken: This SketchUp bridge only runs commands that carry its access token.', code: 'BAD_TOKEN' },
  { reply: (q) => ({ got: q.token }) }]);
r = await S.tool('model_info', {});
check('1.7 token: a command the bridge refuses for its token is sent again with the token from the bridge\'s file',
  !r.isError && JSON.parse(r.txt).got === 'tok-abc' && received.length === 2 && !('token' in received[0]), r.txt);
received.length = 0;
await S.tool('list_tags', {});
check('1.7 token: later commands carry the token at once', received.length === 1 && received[0].token === 'tok-abc', JSON.stringify(received));
fs.writeFileSync(tokFile, 'tok-new');
received.length = 0;
behaviours.set('model_info', [{ error: 'KhuongDoan::SuMcp::BadToken: x', code: 'BAD_TOKEN' }, { reply: (q) => ({ got: q.token }) }]);
r = await S.tool('model_info', {});
check('1.7 token: a new token (SketchUp restarted) is picked up', !r.isError && JSON.parse(r.txt).got === 'tok-new', r.txt);
behaviours.set('delete_entities', [{ error: 'KhuongDoan::SuMcp::BadToken: x', code: 'BAD_TOKEN' }, { error: 'KhuongDoan::SuMcp::BadToken: x', code: 'BAD_TOKEN' }]);
fs.writeFileSync(tokFile, 'tok-other');
r = await S.tool('delete_entities', { entity_ids: [1] });
check('1.7 token: no token the bridge accepts -> a clear error, without "MAY HAVE ALREADY RUN"', r.isError && /could not read the access token/.test(r.txt)
  && !r.txt.includes('MAY HAVE ALREADY RUN'), r.txt);
behaviours.delete('delete_entities');
behaviours.set('run_ruby', [{ error: 'RuntimeError: BAD_TOKEN: raised by the code itself' }]);
received.length = 0;
r = await S.tool('run_ruby', { code: 'raise "BAD_TOKEN: x"' });
check('1.7 token: an error that only mentions BAD_TOKEN is not sent again', r.isError && received.length === 1, r.txt);
r = await S.tool('export_file', { path: 'model.obj' });
check('1.7 export_file: a relative path is refused', r.isError && /must be absolute/.test(r.txt), r.txt);
fs.rmSync(tokFile, { force: true });
if (!hadTokDir) fs.rmSync(path.join(appdata, 'SketchUp', 'SketchUp 2026', 'SketchUp', 'Plugins'), { recursive: true, force: true });
const names17 = (await S.rpc('tools/list', {})).result.tools.map((t) => t.name);
const S17 = startServer({ SKETCHUP_MCP_PORT: String(FAKE_PORT), SKETCHUP_MCP_TIMEOUT: '1', APPDATA: appdata, SKETCHUP_MCP_RUN_RUBY: 'false' });
const init17 = await S17.init();
const off17 = (await S17.rpc('tools/list', {})).result.tools.map((t) => t.name);
S17.child.kill();
check('1.7 run_ruby switch: SKETCHUP_MCP_RUN_RUBY=false removes the tool (and the instructions say so); on by default',
  names17.includes('run_ruby') && !off17.includes('run_ruby') && off17.length === names17.length - 1
  && /run_ruby is turned off/.test(init17.result.instructions), JSON.stringify([names17.length, off17.length]));
behaviours.set('measure_tags', [{ reply: { ...R16, duplicate_rooms: [{ room: 'Hall', groups: 2 }], capped: ['walls', 'pieces'] } }]);
r = await S.tool('interior_takeoff', {});
const w17 = JSON.parse(r.txt).warnings || [];
check('1.7 takeoff: rooms with the same name and lists cut short are reported', w17.some((w) => w.startsWith('2 room groups are named "Hall"'))
  && w17.some((w) => /first 5000 wall pieces/.test(w)) && w17.some((w) => /first 300 pieces/.test(w)), JSON.stringify(w17));
// 28 (1.8.0): furnish_room - the layout rules (pure functions) and the tool
{
  const rect = (L, W) => [[0, 0], [L, 0], [L, W], [0, W]];
  const types = (p) => p.items.map((i) => i.type);
  const has = (p, list) => list.every((t) => types(p).includes(t));
  const door = { edge: 1, offset: 300, width: 900, height: 2100 };
  const win = { edge: 3, offset: 1000, width: 2000, height: 1500, sill: 900 };
  let p = planRoom({ room: 'master_bedroom', points: rect(5000, 4200), openings: [door, win] });
  check('1.8 master bedroom 5.0 x 4.2: bed 1800, two nightstands with lamps, wardrobe, rug, wall art, curtain at the window',
    has(p, ['bed', 'wardrobe', 'rug', 'wall_art', 'curtain']) && types(p).filter((t) => t === 'nightstand').length === 2
    && p.items.find((i) => i.type === 'bed').size.width === 1800 && p.items.filter((i) => i.type === 'nightstand').every((i) => i.decor)
    && p.not_placed.length === 0, JSON.stringify([types(p), p.warnings]));
  const bed = p.items.find((i) => i.type === 'bed');
  check('1.8 bedroom: the bed head is on a wall without the door or the window, clear of the door', bed.rotation_deg === 270 && bed.position[0] > 3000,
    JSON.stringify(bed));
  check('1.8 names and tags follow the standard: "FN-04 <room> - <piece>", tag "FN-04 Bed"; materials named after the style',
    bed.tag === 'FN-04 Bed' && bed.name === 'FN-04 Master bedroom - Bed' && p.materials.wood === 'Wood - modern warm' && /^#/.test(p.material_colors.wood),
    JSON.stringify([bed.tag, bed.name, p.materials.wood]));
  p = planRoom({ room: 'living', points: rect(6000, 4500), openings: [{ edge: 4, offset: 300, width: 900, height: 2100 }, { edge: 2, offset: 500, width: 3000, height: 2400, type: 'glass' }] });
  const tv = p.items.find((i) => i.type === 'tv_unit');
  const sofa = p.items.find((i) => i.type === 'sofa_track_arm');
  check('1.8 living room 6.0 x 4.5: TV unit, sofa facing it on the opposite wall, rug, coffee table, lounge chair, lamp, plant, art, curtain',
    has(p, ['tv_unit', 'sofa_track_arm', 'rug', 'round_glass_coffee_table', 'swivel_lounge_chair', 'floor_lamp', 'potted_tree_ficus', 'wall_art', 'curtain'])
    && Math.abs(tv.position[0] - sofa.position[0]) < 1 && Math.abs(((tv.rotation_deg - sofa.rotation_deg) % 360 + 360) % 360 - 180) < 0.1,
    JSON.stringify([types(p), tv, sofa]));
  p = planRoom({ room: 'dining', points: rect(4000, 3600), openings: [door] });
  check('1.8 dining room 14.4 m2: a table for 6 in the middle, 6 chairs turned to it, 2 pendants hung from the ceiling',
    types(p).filter((t) => t === 'dining_chair').length === 6 && types(p).filter((t) => t === 'pendant_lamp').length === 2
    && p.items.find((i) => i.type === 'dining_table').size.width === 1800 && p.items.find((i) => i.type === 'pendant_lamp').position[2] === 2700
    && p.assumptions.some((a) => /6 seats/.test(a)), JSON.stringify([types(p), p.assumptions]));
  p = planRoom({ room: 'kitchen', points: rect(4500, 4200), openings: [{ edge: 3, offset: 300, width: 900, height: 2100 }] });
  const run = p.items.find((i) => i.type === 'kitchen_run');
  check('1.8 kitchen 4.5 x 4.2: units wall to wall (4480) with a fridge at a corner, an island with 3 stools and 2 pendants',
    run && run.size.width === 4480 && ['left', 'right'].includes(run.options.fridge) && has(p, ['kitchen_island'])
    && types(p).filter((t) => t === 'bar_stool').length === 3 && types(p).filter((t) => t === 'pendant_lamp').length === 2, JSON.stringify(p.items));
  p = planRoom({ room: 'bathroom', points: rect(2400, 1800), openings: [{ edge: 1, offset: 200, width: 800, height: 2100 }] });
  check('1.8 bathroom 2.4 x 1.8: shower in the corner away from the door, toilet, vanity; a note about the drain points',
    has(p, ['shower', 'toilet', 'vanity']) && p.items.find((i) => i.type === 'shower').position[1] > 900
    && p.assumptions.some((a) => /drain/.test(a)), JSON.stringify(p.items));
  p = planRoom({ room: 'bedroom', points: rect(3200, 3000), openings: [{ edge: 1, offset: 100, width: 900, height: 2100 }] });
  check('1.8 small bedroom 3.2 x 3.0: the bed moves towards a corner so that a wardrobe fits, and says so',
    has(p, ['bed', 'wardrobe']) && p.assumptions.some((a) => /towards a corner/.test(a)), JSON.stringify([p.items.map((i) => [i.type, i.size.width]), p.assumptions, p.warnings]));
  p = planRoom({ room: 'bedroom', points: rect(2200, 2400), openings: [door] });
  check('1.8 a room too small for the bed: nothing is forced in, the plan says what was not placed', !types(p).includes('bed') && /Not placed: bed/.test(p.warnings.join(' ')),
    JSON.stringify([types(p), p.warnings]));
  p = planRoom({ room: 'living', points: rect(5000, 4000) });
  check('1.8 no openings given: the plan warns that it does not know where the door is', /does not know where the door/.test(p.warnings.join(' ')), p.warnings.join(' '));
  let threw = '';
  try { planRoom({ room: 'living', points: [[0, 0], [5000, 0], [5500, 4000], [0, 4000]] }); } catch (e) { threw = e.message; }
  check('1.8 a room that is not a rectangle is refused with a way out', /rectangle/.test(threw) && /each rectangular part/.test(threw), threw);

  // every room kind over many sizes and door positions: every piece inside the room, nothing in front of a door,
  // no two pieces through each other
  const hit = (a, b) => a[0] < b[2] - 1 && b[0] < a[2] - 1 && a[1] < b[3] - 1 && b[1] < a[3] - 1;
  let bad = '';
  let plans = 0;
  for (const room of ROOM_TYPES) {
    for (let L = 1800; L <= 7400 && !bad; L += 700) {
      for (let W = 1800; W <= 6000 && !bad; W += 700) {
        for (const edge of [1, 2, 3, 4]) {
          const wallLen = edge % 2 ? L : W;
          for (const offset of [100, Math.max(100, wallLen / 2 - 450), Math.max(100, wallLen - 1000)]) {
            const openings = [{ edge, offset, width: 900, height: 2100 }, { edge: (edge % 4) + 1, offset: 400, width: Math.min(1600, (edge % 2 ? W : L) - 800), height: 1400, sill: 900 }];
            const pl = planRoom({ room, points: rect(L, W), openings });
            plans += 1;
            const zone = edge === 1 ? [offset - 50, 0, offset + 950, 1000] : edge === 2 ? [L - 1000, offset - 50, L, offset + 950]
              : edge === 3 ? [L - offset - 950, W - 1000, L - offset + 50, W] : [0, W - offset - 950, 1000, W - offset + 50];
            const f = pl.footprints;
            const out = f.find((x) => x.box[0] < -1 || x.box[1] < -1 || x.box[2] > L + 1 || x.box[3] > W + 1);
            const inDoor = f.find((x) => x.type !== 'curtain' && hit(x.box, zone)); // a curtain may hang beside a door
            let clash = null;
            for (let i = 0; i < f.length && !clash; i++) for (let j = i + 1; j < f.length; j++) if (hit(f[i].box, f[j].box)) { clash = [f[i], f[j]]; break; }
            if (out || inDoor || clash) { bad = JSON.stringify({ room, L, W, edge, offset, out, inDoor, clash }); break; }
          }
          if (bad) break;
        }
      }
    }
  }
  check(`1.8 layout rules hold for ${plans} rooms (7 kinds, 1.8-7.4 m, the door on every wall): inside the room, clear of the door, no piece through another`, !bad, bad);
  // the same room turned and drawn clockwise gives the same furniture
  const a0 = planRoom({ room: 'master_bedroom', points: rect(5000, 4200), openings: [door, win] });
  const turned = planRoom({ room: 'master_bedroom', points: [[1000, 500], [1000, 5500], [-3200, 5500], [-3200, 500]], openings: [door, win] });
  const cw = planRoom({ room: 'bathroom', points: [[0, 0], [0, 1800], [2400, 1800], [2400, 0]], openings: [{ edge: 4, offset: 200, width: 800, height: 2100 }] });
  check('1.8 a room turned by 90 degrees gets the same pieces, turned with it', types(turned).join() === types(a0).join()
    && Math.abs(((turned.items[0].rotation_deg - a0.items[0].rotation_deg) % 360 + 360) % 360 - 90) < 0.1, JSON.stringify([turned.items[0], a0.items[0]]));
  check('1.8 points given clockwise: the shower stands in the far corner, turned so that its two walls are the walls of the room', (() => {
    const sh = cw.items.find((i) => i.type === 'shower');
    return sh && sh.position[0] === 460 && sh.position[1] === 1340 && sh.rotation_deg === 90; // derived by hand: its walls (+X, +Y of the piece) are the left and the top wall
  })(), JSON.stringify(cw.items));
  check('1.8 every style has the same roles', Object.values(STYLES).every((st) => Object.keys(st).join() === Object.keys(STYLES.modern_warm).join()));
}
// 29 (1.8.0): the layout checked from what is built - position, rotation and the real extents of each piece - in
// rooms that are turned, drawn clockwise and off the origin, with the window in many places; and the cases of the review
{
  const rect = (L, W) => [[0, 0], [L, 0], [L, W], [0, W]];
  const place = (L, W, ox, oy, deg, cw) => {
    const c = Math.cos(deg * Math.PI / 180);
    const sn = Math.sin(deg * Math.PI / 180);
    const p = rect(L, W).map(([x, y]) => [ox + x * c - y * sn, oy + x * sn + y * c]);
    return cw ? [p[0], p[3], p[2], p[1]] : p;
  };
  // the box of an item in the frame of its room (u along edge 1, v across), from its position and rotation alone
  const boxOf = (it, pts) => {
    const e1 = [pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]];
    const e4 = [pts[3][0] - pts[0][0], pts[3][1] - pts[0][1]];
    const L = Math.hypot(...e1);
    const W = Math.hypot(...e4);
    const u = [e1[0] / L, e1[1] / L];
    const v = [e4[0] / W, e4[1] / W];
    const t = it.rotation_deg * Math.PI / 180;
    const x = [Math.cos(t), Math.sin(t)]; // the right-hand side of the piece
    const back = [-Math.sin(t), Math.cos(t)]; // its back (+Y)
    const rr = reach(it.type, it.size);
    const us = [];
    const vs = [];
    for (const a of [-rr.hw, rr.hw]) {
      for (const b of [-rr.front, rr.back]) {
        const p = [it.position[0] + x[0] * a + back[0] * b - pts[0][0], it.position[1] + x[1] * a + back[1] * b - pts[0][1]];
        us.push(p[0] * u[0] + p[1] * u[1]);
        vs.push(p[0] * v[0] + p[1] * v[1]);
      }
    }
    return { b: [Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs)], L, W };
  };
  const zoneOf = (o, L, W, depth, pad) => {
    const len = o.edge % 2 ? L : W;
    const a = o.offset - pad;
    const b = o.offset + o.width + pad;
    return o.edge === 1 ? [a, 0, b, depth] : o.edge === 2 ? [L - depth, a, L, b] : o.edge === 3 ? [len - b, W - depth, len - a, W] : [0, len - b, depth, len - a];
  };
  const hit = (a, b) => a[0] < b[2] - 2 && b[0] < a[2] - 2 && a[1] < b[3] - 2 && b[1] < a[3] - 2;
  const HIGH = ['wardrobe', 'kitchen_run', 'tv_unit', 'vanity', 'shower'];
  const FLOOR = (t) => !['curtain', 'rug', 'wall_art', 'pendant_lamp'].includes(t);
  let bad = '';
  let n = 0;
  const frames = [[0, 0, 0, false], [12000, -7000, 30, false], [-3000, 5000, 0, true], [800, 900, -65, true]];
  for (const room of ROOM_TYPES) {
    for (const [L0, W0] of [[2400, 1800], [3200, 3000], [4000, 3600], [5000, 4200], [6000, 4500], [7500, 5200], [2400, 5600], [3600, 2600]]) {
      for (const [fi, [ox, oy, deg, cw]] of frames.entries()) {
        // drawn clockwise, edge 1 is the other side of the room: L and W as the planner sees them
        const [L, W] = cw ? [W0, L0] : [L0, W0];
        for (const de of [1, 2, 3, 4]) {
          for (const we of [1, 2, 3, 4]) {
            for (const frac of [0, 0.5, 1]) {
              const dl = de % 2 ? L : W;
              const wl = we % 2 ? L : W;
              const ww = Math.min(1800, wl - 600);
              const door = { edge: de, offset: Math.min(300, dl - 900), width: 900, height: 2100 };
              const win = { edge: we, offset: Math.round((wl - ww) * frac), width: ww, height: 1400, sill: 900 };
              if (we === de && win.offset < door.offset + 1000 && door.offset < win.offset + ww + 100) continue;
              const pts = place(L0, W0, ox, oy, deg, cw);
              let pl;
              try { pl = planRoom({ room, points: pts, openings: [door, win], level: fi === 1 ? 3300 : 0 }); } catch (e) { bad = `threw ${e.message}`; break; }
              n += 1;
              const boxes = pl.items.map((it) => ({ it, ...boxOf(it, pts) }));
              const dz = zoneOf(door, L, W, 1000, 40);
              const wz = zoneOf(win, L, W, 590, 0);
              const tol = (it) => (it.type === 'swivel_lounge_chair' ? 170 : 2);
              const out = boxes.find((x) => x.b[0] < -tol(x.it) || x.b[1] < -tol(x.it) || x.b[2] > L + tol(x.it) || x.b[3] > W + tol(x.it));
              const inDoor = boxes.find((x) => FLOOR(x.it.type) && x.it.type !== 'swivel_lounge_chair' && hit(x.b, dz));
              const overWin = boxes.find((x) => HIGH.includes(x.it.type) && hit(x.b, wz));
              const base = fi === 1 ? 3300 : 0;
              const floats = pl.items.find((it) => (it.type === 'pendant_lamp' ? it.position[2] !== base + 2700 : it.type === 'wall_art' ? !(it.position[2] > base + 1000 && it.position[2] < base + 2000) : it.position[2] !== base));
              const silent = pl.items.filter((it) => it.type === 'curtain').length === 0 && !pl.not_placed.some((x) => /curtain/.test(x))
                && !pl.assumptions.some((x) => /No curtain/.test(x));
              if (out || inDoor || overWin || floats || silent) {
                bad = JSON.stringify({ room, L, W, frame: fi, door, win, out: out && [out.it.type, out.b.map(Math.round)], inDoor: inDoor && [inDoor.it.type, inDoor.b.map(Math.round)],
                  overWin: overWin && [overWin.it.type, overWin.b.map(Math.round)], floats: floats && floats.type, silent });
              }
              if (bad) break;
            }
            if (bad) break;
          }
          if (bad) break;
        }
        if (bad) break;
      }
      if (bad) break;
    }
    if (bad) break;
  }
  check(`1.8 ${n} rooms turned, mirrored and moved, the window anywhere: every piece (from its position, rotation and real size) is inside the outline, clear of the door, nothing tall in front of the window, a curtain or a note for every window`, !bad, bad);

  const types = (p) => p.items.map((i) => i.type);
  const door = { edge: 1, offset: 300, width: 900, height: 2100 };
  let p = planRoom({ room: 'bedroom', points: rect(4000, 3600), openings: [door, { edge: 3, offset: 2100, width: 1600, height: 1400, sill: 900 }] });
  const wd = p.items.find((i) => i.type === 'wardrobe');
  check('1.8 review: the wardrobe does not stand across the window of the next wall, and the window gets its curtain',
    wd && types(p).includes('curtain') && !hit(boxOf(wd, rect(4000, 3600)).b, [300, 3010, 1900, 3600]), JSON.stringify([wd, types(p), p.warnings]));
  p = planRoom({ room: 'living', points: rect(6000, 4500), openings: [{ edge: 4, offset: 300, width: 900, height: 2100 }, { edge: 2, offset: 0, width: 4500, height: 2400, type: 'glass' }, { edge: 3, offset: 0, width: 6000, height: 2400, type: 'glass' }] });
  check('1.8 review: two glass walls meeting in a corner get two curtains', types(p).filter((t) => t === 'curtain').length === 2, JSON.stringify(types(p)));
  p = planRoom({ room: 'living', points: rect(6000, 4500), openings: [{ edge: 4, offset: 300, width: 900, height: 2100, tag: 'DR-01 Door' }, { edge: 2, offset: 500, width: 3000, height: 2400, tag: 'GL-01 Glass wall' }] });
  check('1.8 review: an opening with a GL tag and no type is glass, as in create_room (a curtain, no door zone)', types(p).includes('curtain') && !/No door/.test(p.warnings.join(' ')), JSON.stringify([types(p), p.warnings]));
  p = planRoom({ room: 'dining', points: rect(3200, 3200), openings: [{ edge: 1, offset: 1150, width: 900, height: 2100 }] });
  check('1.8 review: a dining room where the table for 6 would block the door gets the table for 4, and says why',
    types(p).filter((t) => t === 'dining_chair').length === 4 && p.assumptions.some((a) => /4 seats.*larger table/.test(a)), JSON.stringify([types(p), p.assumptions, p.warnings]));
  p = planRoom({ room: 'master_bedroom', points: rect(2800, 2900), openings: [{ edge: 1, offset: 950, width: 900, height: 2100 }] });
  check('1.8 review: when bed and wardrobe do not both fit, the bed is kept (a narrower one) and the wardrobe reported',
    types(p).includes('bed') && /wardrobe/.test(p.warnings.join(' ')), JSON.stringify([p.items.map((i) => [i.type, i.size.width]), p.warnings]));
  p = planRoom({ room: 'bedroom', points: rect(2400, 3900), openings: [{ edge: 1, offset: 100, width: 900, height: 2100 }, { edge: 3, offset: 600, width: 1200, height: 1400, sill: 900 }] });
  const b7 = p.items.find((i) => i.type === 'bed');
  check('1.8 review: the note about the bed wall says the truth (door wall or not)', !b7 || p.assumptions.some((a) => (b7.position[1] < 1500 ? /the wall with the door/ : /a wall with no door/).test(a)),
    JSON.stringify([b7, p.assumptions]));
  p = planRoom({ room: 'bedroom', name: 'Phòng ngủ', points: rect(4000, 3600), openings: [door], tags: { bed: 'Giường', wardrobe: 'JN 3 Tủ áo gỗ' } });
  check('1.8 review: a tag without a code keeps its whole name; a code with a number is recognised',
    p.items.find((i) => i.type === 'bed').name === 'Phòng ngủ - Giường' && p.items.find((i) => i.type === 'wardrobe').name === 'JN 3 Phòng ngủ - Tủ áo gỗ',
    JSON.stringify(p.items.map((i) => i.name)));
  const throws = (input) => { try { planRoom(input); return ''; } catch (e) { return e.message; } };
  check('1.8 review: an opening that does not fit its edge, seats=5 and bed_width=600 are refused in the plan, not later in SketchUp',
    /does not fit that edge/.test(throws({ room: 'bedroom', points: rect(4000, 3600), openings: [{ edge: 3, offset: 5000, width: 900, sill: 900 }] }))
    && /seats must be/.test(throws({ room: 'dining', points: rect(4000, 3600), seats: 5 }))
    && /bed_width must be/.test(throws({ room: 'bedroom', points: rect(4000, 3600), bed_width: 600 })), '');
  p = planRoom({ room: 'kitchen', points: rect(3600, 3000), openings: [{ edge: 1, offset: 2500, width: 900, height: 2100 }, { edge: 3, offset: 300, width: 1200, height: 1200, sill: 1000 }] });
  const kr = p.items.find((i) => i.type === 'kitchen_run');
  check('1.8 review: kitchen units keep off the window of the next wall', !kr || !hit(boxOf(kr, rect(3600, 3000)).b, [2100, 2410, 3300, 3000]), JSON.stringify([kr, p.warnings]));
  // the fridge is at the end of the run that is in the corner, whichever way the room is drawn
  const fr = (pts, openings) => {
    const pl = planRoom({ room: 'kitchen', points: pts, openings });
    const it = pl.items.find((i) => i.type === 'kitchen_run');
    const t = it.rotation_deg * Math.PI / 180;
    const side = it.options.fridge === 'right' ? 1 : -1;
    return [it.position[0] + Math.cos(t) * side * (it.size.width / 2 - 350), it.position[1] + Math.sin(t) * side * (it.size.width / 2 - 350)];
  };
  const k1 = fr(rect(6000, 4200), [{ edge: 1, offset: 4800, width: 900, height: 2100 }]);
  const k2 = fr([[0, 0], [0, 4200], [6000, 4200], [6000, 0]], [{ edge: 4, offset: 300, width: 900, height: 2100 }]);
  const nearCorner = (q) => [[0, 0], [6000, 0], [6000, 4200], [0, 4200]].some((c) => Math.hypot(q[0] - c[0], q[1] - c[1]) < 800);
  check('1.8 the fridge stands at a corner end of the run, in a room drawn either way round', nearCorner(k1) && nearCorner(k2), JSON.stringify([k1, k2]));
}
received.length = 0;
r = await S.tool('furnish_room', { room: 'bedroom', name: 'Phòng ngủ 2', points: [[0, 0], [4000, 0], [4000, 3600], [0, 3600]],
  openings: [{ edge: 1, offset: 300, width: 900, height: 2100, tag: 'DR-01 Cửa' }], style: 'japandi' });
let fr = JSON.parse(r.txt);
check('1.8 furnish_room: dry_run by default - the plan comes back (Vietnamese names from the room name) and nothing is sent to SketchUp',
  fr.dry_run === true && received.length === 0 && fr.items.some((i) => i.tag === 'FN-04 Giường' && i.name === 'FN-04 Phòng ngủ 2 - Giường')
  && fr.materials.wood === 'Gỗ - Japandi' && fr.footprints === undefined && /dry_run=false/.test(fr.next), r.txt.slice(0, 500));
behaviours.set('furnish', [{ reply: (q) => ({ items: q.params.items.map((it, i) => ({ id: 100 + i, name: it.name, tag: it.tag, bounds_mm: {} })), count: q.params.items.length, room: { id: 5, name: q.params.room } }) }]);
r = await S.tool('furnish_room', { room: 'bedroom', name: 'Phòng ngủ 2', points: [[0, 0], [4000, 0], [4000, 3600], [0, 3600]],
  openings: [{ edge: 1, offset: 300, width: 900, height: 2100 }], style: 'japandi', dry_run: false, tags: { bed: 'FN-12 Giường gỗ sồi 1m6' } });
fr = JSON.parse(r.txt);
const fq = received.find((q) => q.cmd === 'furnish');
check('1.8 furnish_room dry_run=false: one furnish command with the pieces, their tag styles, the materials and colours of the style, the room group',
  fq && fq.params.room === 'Phòng ngủ 2' && fq.params.language === 'vi' && fq.params.items.length === fr.built.length
  && fq.params.items.every((it) => it.tag_style && it.tag_style.folder) && fq.params.items.find((it) => it.type === 'bed').tag === 'FN-12 Giường gỗ sồi 1m6'
  && fq.params.material_colors.wood === STYLES.japandi.wood && fr.room_group.name === 'Phòng ngủ 2', JSON.stringify(fq && fq.params).slice(0, 600));
received.length = 0;
await S.tool('insert_furniture', { type: 'kitchen_run', size: { width: 3600 }, options: { fridge: 'left', wall_cabinets: false }, tag: 'JN-02 Kitchen' });
const kq = received.find((q) => q.cmd === 'insert_furniture');
check('1.8 insert_furniture: the new types and their options are forwarded', kq && kq.params.type === 'kitchen_run' && kq.params.options.fridge === 'left'
  && kq.params.options.wall_cabinets === false && kq.params.size.width === 3600, JSON.stringify(kq && kq.params));
received.length = 0;
await S.tool('create_room', { name: 'Study', points: [[0, 0], [3000, 0], [3000, 3000], [0, 3000]], walls: { tag: 'WL-01 Paint' },
  openings: [{ edge: 1, width: 900, height: 2100, reveal: 200, tag: 'DR-01 Door' }], labels: { reveal: 'Laibung' } });
cr = received.find((q) => q.cmd === 'create_room');
check('create_room: opening reveal depth and its label forwarded', cr && cr.params.openings[0].reveal === 200 && cr.params.labels.reveal === 'Laibung', JSON.stringify(cr && cr.params));

// 9: bridge install tool on a temporary APPDATA
const inst = async (args) => JSON.parse((await S.tool('install_sketchup_bridge', args)).txt);
let j = await inst({ dry_run: true });
check('install dry_run -> would_install, no files written', j.results[0] && j.results[0].status === 'would_install'
  && !fs.existsSync(path.join(appdata, 'SketchUp', 'SketchUp 2026', 'SketchUp', 'Plugins')), JSON.stringify(j));
j = await inst({});
const plug = path.join(appdata, 'SketchUp', 'SketchUp 2026', 'SketchUp', 'Plugins');
check('install -> installed, files have the right content', j.results[0] && j.results[0].status === 'installed'
  && fs.readFileSync(path.join(plug, 'su_mcp', 'main.rb')).equals(fs.readFileSync(path.join(ROOT, '..', 'extension', 'su_mcp', 'main.rb'))), JSON.stringify(j));
j = await inst({});
check('install a second time -> unchanged', j.results[0] && j.results[0].status === 'unchanged', JSON.stringify(j));
j = await inst({ versions: ['2019'] });
check('install versions=[2019] -> skipped', j.results[0] && j.results[0].status === 'skipped', JSON.stringify(j));
check('install: has rbz path', typeof j.rbz_path === 'string' && fs.existsSync(j.rbz_path), JSON.stringify(j.rbz_path));

// 30 (1.9.0): plan_symbols - the pieces of a model nobody tagged, their 2D symbols and the inserts
{
  const names = (r) => r.symbols.map((s) => `${s.name} x${s.count}`).join(', ');
  // every insert, drawn from its symbol, covers the piece in the model (the footprint of the mesh, in world coordinates)
  const placed = (r, i) => {
    const s = r.symbols.find((x) => x.name === i.symbol);
    const a = (i.rotation * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a);
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const e of s.entities) for (const [x, y0] of e.points) {
      const y = y0 * i.scale[1], X = i.at[0] + c * x - sn * y, Y = i.at[1] + sn * x + c * y;
      b[0] = Math.min(b[0], X); b[1] = Math.min(b[1], Y); b[2] = Math.max(b[2], X); b[3] = Math.max(b[3], Y);
    }
    return b;
  };
  const footprint = (M, tree, it, top = Infinity) => {
    const m = gather(tree, M.geos, it.def, it.t, false);
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (let q = 0; q < m.pts.length; q += 3) {
      if (m.pts[q + 2] > top) continue;
      b[0] = Math.min(b[0], m.pts[q]); b[1] = Math.min(b[1], m.pts[q + 1]); b[2] = Math.max(b[2], m.pts[q]); b[3] = Math.max(b[3], m.pts[q + 1]);
    }
    return b;
  };
  const covers = (M, r, opts = {}, tol = 2.5) => {
    const tree = M.tree();
    const items = new Map(findItems(tree, opts).items.map((i) => [i.id, i]));
    const bad = [];
    for (const i of r.instances) {
      const want = footprint(M, tree, items.get(i.id)), got = placed(r, i);
      if (want.some((v, k) => Math.abs(v - got[k]) > tol)) bad.push(`${i.symbol} #${i.id}: ${got.map(Math.round)} != ${want.map(Math.round)}`);
    }
    return bad;
  };
  const area = (p) => Math.abs(p.reduce((s, q, i) => s + q[0] * p[(i + 1) % p.length][1] - p[(i + 1) % p.length][0] * q[1], 0) / 2);

  check('1.9 names that say nothing: empty, Component#25, Circle030, a material name, a hash; "Ghế xoay" and "Tủ hồ sơ" say something',
    ['', 'Component#25', 'Circle030', 'Group', 'LOGO', '3f2a9c11b7', 'Box_012', '黑金属'].every((n) => junkName(n, { materials: new Set(['logo', '黑金属']), tags: new Set() }))
    && ['Ghế xoay', 'Tủ hồ sơ', 'Desk 1400', 'Sofa'].every((n) => !junkName(n, { materials: new Set(), tags: new Set() })));

  // --- a model as other people build it: no tags, no names, chairs made of groups named after materials
  const M = new FakeModel();
  M.materials = ['黑金属', '黑塑料', 'LOGO'];
  M.tags = ['预设图层'];
  const ch = chair(M);
  const top = M.def('', { solids: [{ box: [0, 0, 720, 1400, 700, 30] }] });
  const leg = M.def('Component#25', { group: false, solids: [{ box: [0, 0, 0, 50, 50, 720] }] });
  const screen = M.def('', { solids: [{ box: [0, 680, 750, 1400, 20, 700] }] });
  const desk = M.def('', { kids: [M.kid(top), M.kid(leg, { at: [20, 20, 0] }), M.kid(leg, { at: [1330, 20, 0] }), M.kid(leg, { at: [20, 630, 0] }), M.kid(leg, { at: [1330, 630, 0] }), M.kid(screen)] });
  const cab = M.def('Tủ hồ sơ', { group: false, solids: [{ box: [0, 0, 0, 900, 450, 2000] }] });
  const slat = M.def('', { solids: [{ box: [0, 0, 0, 30, 100, 2400] }] });
  const slats = M.def('', { kids: Array.from({ length: 180 }, (_, i) => M.kid(slat, { at: [i * 50, 0, 0] })) });
  const again = M.def('', { kids: [M.kid(chair(M), { rot: 37, at: [5000, 3000, 0] })] }); // the same chair, another definition
  const mirrored = M.def('', { kids: [M.kid(chair(M), { rot: 200, mirror: true, at: [6000, 3000, 0] })] });
  const lamp = M.def('', { solids: [{ box: [0, 0, 2600, 600, 600, 100] }] });
  const slab = M.def('', { solids: [{ box: [0, 0, -200, 12000, 12000, 200] }] });
  const office = M.def('', { kids: [
    ...Array.from({ length: 19 }, (_, i) => M.kid(ch, { at: [1000 + (i % 10) * 700, 1000 + Math.floor(i / 10) * 1500, 0], rot: i * 20, mirror: i === 3 })),
    M.kid(desk, { at: [700, 5000, 0], rot: 90 }), M.kid(desk, { at: [3000, 5000, 0] }),
    M.kid(cab, { at: [8000, 0, 0] }), M.kid(cab, { at: [8000, 2000, 0], rot: 180 }),
    M.kid(slats, { at: [0, 8000, 0] }), M.kid(again), M.kid(mirrored),
    M.kid(lamp, { at: [2000, 2000, 0] }), M.kid(slab), M.kid(cab, { at: [0, 0, 0], hid: true }),
  ] });
  M.roots = [M.kid(office)];
  let p = await planSymbols(M.tree(), M.fetch, {});
  const chairs = p.symbols.find((s) => s.count === 21);
  check('1.9 a chair of four groups named after materials is one piece: 19 chairs, one symbol; two more with the same shape in other definitions (turned, mirrored) join it',
    !!chairs && p.symbols.length === 4 && p.instances.length === 26, names(p));
  check('1.9 every insert, drawn from its symbol with its point, rotation and mirror, lies on the piece in the model', covers(M, p).length === 0, covers(M, p).slice(0, 4).join(' | '));
  check('1.9 a mirrored piece is an insert with scale [1, -1]', p.instances.filter((i) => i.scale[1] === -1).length === 2 && p.instances.filter((i) => i.mirror).length === 2);
  const deskS = p.symbols.find((s) => s.count === 2 && s.size[0] === 1400);
  check('1.9 a desk with four legs of one component and a tall screen is one piece; the screen is cut at 1200 on the cut layer, the legs under the top are not drawn',
    !!deskS && deskS.cut_at === 1200 && deskS.cuts === 1 && deskS.lines === 0 && deskS.entities.filter((e) => e.layer === 'A-FURN-CUT').length === 1, JSON.stringify(deskS && [deskS.cut_at, deskS.cuts, deskS.lines]));
  const cabS = p.symbols.find((s) => s.name === 'TU_HO_SO');
  check('1.9 a named component keeps its name (ASCII for the block); a tall cabinet is its cut outline, drawn once, on the joinery layer',
    !!cabS && cabS.count === 2 && cabS.entities.length === 1 && cabS.entities[0].layer === 'A-FURN-CUT' && cabS.layer === 'A-FLOR-CASE', JSON.stringify(cabS && cabS.entities.map((e) => e.layer)));
  const slatS = p.symbols.find((s) => s.size[0] > 8000);
  check('1.9 a screen of 180 slats, 9 m long, is one piece with one outline, not 180 pieces or 720 lines', !!slatS && slatS.count === 1 && slatS.outlines === 1 && slatS.cuts === 0 && slatS.points < 40 && /one outline/.test(slatS.notes.join(' ')), JSON.stringify(slatS && [slatS.outlines, slatS.cuts, slatS.points, slatS.notes]));
  check('1.9 the ceiling light, the floor slab and the hidden cabinet are passed over, and said so',
    p.skipped.above === 1 && p.skipped.large.length === 1 && p.skipped.hidden === 1 && p.holders[0].why === 'large', JSON.stringify(p.skipped));
  check('1.9 pieces without a name or a tag are listed for the user to name', p.unnamed.length === 3 && p.unnamed.every((u) => u.ids.length && u.size.length === 3), JSON.stringify(p.unnamed.map((u) => u.symbol)));
  check('1.9 only the meshes of one piece per symbol and of the shapes compared are read', new Set(M.fetched).size === M.fetched.length && M.fetched.length <= M.defs.length - 3, `${M.fetched.length}/${M.defs.length}`);

  // --- shapes
  const S2 = new FakeModel();
  const ell = S2.def('L desk', { group: false, solids: [{ box: [0, 0, 0, 1600, 700, 750] }, { box: [0, 700, 0, 700, 900, 750] }] });
  const frame = S2.def('Frame', { group: false, solids: [{ box: [0, 0, 0, 1000, 100, 400] }, { box: [0, 900, 0, 1000, 100, 400] }, { box: [0, 100, 0, 100, 800, 400] }, { box: [900, 100, 0, 100, 800, 400] }] });
  const round = S2.def('Round table', { group: false, solids: [{ cyl: [0, 0, 700, 600, 30, 48] }, { cyl: [0, 0, 0, 40, 700, 12] }] });
  const stool = S2.def('Stool', { group: false, solids: [{ cyl: [0, 0, 0, 180, 450, 24] }] });
  const set = S2.def('', { kids: [S2.kid(round), S2.kid(stool, { at: [500, 0, 0] })] });
  S2.roots = [S2.kid(ell, { at: [0, 0, 0], rot: 30 }), S2.kid(frame, { at: [4000, 0, 0] }), S2.kid(set, { at: [8000, 0, 0] }), S2.kid(ell, { at: [0, 4000, 0], scale: 1.5 }), S2.kid(ell, { at: [5000, 4000, 0], t: [1, 0, 0, 0, 0, 1, 0, -1, 0, 5000, 4000, 1600] })];
  p = await planSymbols(S2.tree(), S2.fetch, {});
  const ellS = p.symbols.find((s) => s.name === 'L_DESK');
  check('1.9 an L-shaped desk has its real outline: six corners and 1.75 m2, not the 2.56 m2 of its bounding box',
    !!ellS && ellS.outlines === 1 && ellS.entities[0].points.length === 6 && Math.abs(area(ellS.entities[0].points) - 1.75e6) < 2000, JSON.stringify(ellS && ellS.entities[0].points));
  const frS = p.symbols.find((s) => s.name === 'FRAME');
  check('1.9 a frame has two outlines: the outside and the hole', !!frS && frS.outlines === 2 && Math.abs(area(frS.entities[0].points) - 1e6) < 2000 && Math.abs(area(frS.entities[1].points) - 0.64e6) < 2000, JSON.stringify(frS && frS.entities.map((e) => e.points.length)));
  const setS = p.symbols.find((s) => s.size[0] === 1280 && s.size[2] === 730); // the stool reaches 80 mm past the table
  check('1.9 a stool half under a round table is one piece: the outline follows the 48-sided table and the part of the stool that shows, the table edge over the stool is a line, nothing of the hidden part is drawn',
    !!setS && setS.outlines === 1 && setS.entities[0].points.length >= 46 && setS.lines === 1 && setS.entities.every((e) => e.points.every((q) => Math.hypot(q[0] + 40, q[1]) >= 599)), JSON.stringify(setS && [setS.outlines, setS.lines, setS.entities[0].points.length]));
  check('1.9 the same component scaled by 1.5 is another symbol, 1.5 times the size; a tilted one is drawn as it lies and marked',
    p.symbols.some((s) => s.name.startsWith('L_DESK') && s.size[0] === 2400 && s.size[1] === 2400) && p.instances.filter((i) => i.tilted).length === 1 && p.symbols.some((s) => s.size[2] === 1600), names(p));
  check('1.9 shapes: every insert lies on its piece', covers(S2, p).length === 0, covers(S2, p).slice(0, 3).join(' | '));

  // --- how deep a piece is
  const D = new FakeModel();
  const c1 = chair(D);
  const row = D.def('', { kids: [0, 1, 2, 3].map((i) => D.kid(c1, { at: [i * 650, 0, 0] })) }); // four chairs side by side, 2550 long
  const ped = D.def('', { solids: [{ box: [0, 0, 0, 400, 550, 680] }] });
  const d2 = D.def('', { kids: [D.kid(D.def('', { solids: [{ box: [0, 0, 700, 1600, 700, 30] }] })), D.kid(ped, { at: [0, 50, 0] }), D.kid(ped, { at: [1200, 50, 0] })] });
  const wc = D.def('', { solids: [{ box: [0, 0, 0, 380, 650, 400] }] });
  const basin = D.def('', { solids: [{ box: [0, 0, 700, 500, 450, 150] }] });
  const walls = D.def('', { solids: [{ box: [0, 0, 0, 2000, 100, 2700] }, { box: [0, 0, 0, 100, 1800, 2700] }] });
  const wcRoom = D.def('', { kids: [D.kid(walls), D.kid(wc, { at: [300, 300, 0] }), D.kid(basin, { at: [1200, 200, 0] })] });
  const tagged = D.def('', { kids: [D.kid(c1), D.kid(c1, { at: [5000, 0, 0] })] });
  const wall = D.def('', { solids: [{ box: [0, 0, 0, 3000, 200, 2700] }] });
  D.roots = [D.kid(row), D.kid(d2, { at: [0, 3000, 0] }), D.kid(wcRoom, { at: [5000, 3000, 0] }), D.kid(tagged, { at: [0, 8000, 0], tag: 'FN-07 Ghế băng' }), D.kid(wall, { at: [0, -3000, 0], name: 'Tường ngăn' }), D.kid(wall, { at: [0, -4000, 0], tag: 'WL-01 Paint' })];
  p = await planSymbols(D.tree(), D.fetch, {});
  const count = (f) => p.instances.filter(f).length;
  check('1.9 four chairs side by side in one unnamed group are four pieces', p.symbols.find((s) => s.size[0] === 600 && s.size[2] === 900)?.count === 4, names(p));
  check('1.9 a desk on two equal pedestals stays one piece (the top lies over them)', p.symbols.some((s) => s.size[0] === 1600 && s.count === 1), names(p));
  check('1.9 a small room is opened: the toilet and the basin are pieces, the walls are not one piece with them', count((i) => i.size[0] === 380) === 1 && count((i) => i.size[0] === 500) === 1 && p.holders.some((h) => h.why === 'room'), names(p));
  check('1.9 an item tag makes its group one piece whatever it holds, and gives the layer; walls by name or by tag are passed over',
    p.instances.find((i) => i.tag === 'FN-07 Ghế băng')?.layer === 'A-FURN' && count((i) => i.tag === 'FN-07 Ghế băng') === 1 && p.skipped.excluded_name === 1 && p.skipped.architecture === 1, JSON.stringify(p.skipped));
  const byDepth = await planSymbols(D.tree(), D.fetch, { depth: 0 });
  const named = await planSymbols(D.tree(), D.fetch, { names: ['tuong'] });
  const given = await planSymbols(D.tree([D.roots[0]]), D.fetch, { items: 'as_given' });
  check('1.9 depth (walls still passed over), names and as_given put the level of a piece in the hands of the user', byDepth.instances.length === 4 && named.instances.length === 1 && given.instances.length === 1 && given.symbols[0].size[0] === 2550,
    JSON.stringify([byDepth.instances.length, named.instances.length, given.instances.length]));
  const few = await planSymbols(D.tree([D.roots[0]]), D.fetch, { max_faces: 10 });
  check('1.9 beyond max_faces a piece is drawn as its rectangle, and the symbol says so', few.symbols.length === 1 && few.symbols[0].entities.length === 1 && /max_faces/.test(few.symbols[0].notes.join(' ')), JSON.stringify(few.symbols[0]?.notes));

  // --- DXF
  p = await planSymbols(M.tree(), M.fetch, {});
  const dxf = toDxf(p);
  const tagsOf = (name) => dxf.split('\r\n').filter((l, i, a) => l === name && a[i - 1] === '0').length;
  check('1.9 DXF: one BLOCK per symbol and one INSERT per piece, ASCII only, block names of 31 characters at most, mirrored inserts with y scale -1',
    tagsOf('BLOCK') === p.symbols.length && tagsOf('INSERT') === p.instances.length && /^[\x00-\x7f]*$/.test(dxf) && p.symbols.every((s) => s.name.length <= 31 && /^[A-Z0-9_$-]+$/.test(s.name))
    && dxf.split('\r\n42\r\n-1\r\n').length - 1 === 2 && dxf.endsWith('0\r\nEOF\r\n'), `${tagsOf('BLOCK')} ${tagsOf('INSERT')}`);

  // --- cases from the review of 1.9.0
  {
    // review of 1.9.0
    const area = (pts) => Math.abs(pts.reduce((sum, pt, i) => { const nx = pts[(i + 1) % pts.length]; return sum + pt[0] * nx[1] - nx[0] * pt[1]; }, 0) / 2);
    let R = new FakeModel();
    const disc = R.def('Round table', { group: false, solids: [{ cyl: [0, 0, 0, 500, 750, 200] }] });
    R.roots = [R.kid(disc, { at: [1000, 1000, 0] })];
    let q = await planSymbols(R.tree(), R.fetch, { cut: false });
    const o = q.symbols[0]?.entities[0];
    check('1.9 review: a round table of 200 sides keeps its round outline', q.symbols.length === 1 && o.closed && o.points.length >= 24 && Math.abs(area(o.points) - Math.PI * 250000) < 0.02 * Math.PI * 250000, JSON.stringify([o?.points.length, o && area(o.points)]));

    R = new FakeModel();
    const ch = chair(R);
    const inner = R.def('', { kids: [R.kid(ch, { at: [500, 0, 0], rot: 90 })] });
    const outer = R.def('', { kids: [R.kid(inner, { at: [3000, 2000, 0], rot: 90 }), R.kid(ch, { at: [0, 0, 0] })] });
    R.roots = [R.kid(outer, { at: [10000, 0, 0] })];
    const target = R.defs[inner].kids[0].id;
    const sc = scopeTree(R.tree(), [target, 999999]);
    q = await planSymbols(sc.tree, R.fetch, { items: 'as_given' });
    // 500,0 turned 90 degrees -> 0,500; + 3000,2000 + 10000,0
    check('1.9 review: an entity inside two groups, asked for by id, is placed where it stands in the model', sc.missing.join() === '999999' && q.instances.length === 1 && Math.hypot(q.instances[0].at[0] - 13000, q.instances[0].at[1] - 2500) < 1 && q.instances[0].rotation === 180, JSON.stringify(q.instances));

    R = new FakeModel();
    const side = (x) => R.def('', { solids: [{ box: [0, 0, 0, 1200, 400, 800] }, { box: [x, 150, 800, 100, 100, 40] }] });
    R.roots = [R.kid(side(100), { at: [0, 0, 0] }), R.kid(side(500), { at: [3000, 0, 0] }), R.kid(side(100), { at: [6000, 0, 0], rot: 90 })];
    q = await planSymbols(R.tree(), R.fetch, {});
    check('1.9 review: a sideboard whose knob sits elsewhere is another symbol; the true copy, turned, shares one', q.symbols.length === 2 && q.symbols[0].count === 2 && q.symbols[1].count === 1, JSON.stringify(q.symbols.map((s) => s.count)));

    R = new FakeModel();
    const c2 = chair(R);
    const mixed = R.def('', { solids: [{ box: [0, 0, 0, 1200, 600, 750] }], kids: [R.kid(c2, { at: [-1500, 300, 0] }), R.kid(c2, { at: [2700, 300, 0] })] });
    const shell = R.def('', { solids: [{ box: [0, 0, 0, 9000, 9000, 20] }], kids: [R.kid(c2, { at: [1000, 1000, 0] }), R.kid(c2, { at: [5000, 5000, 0] })] });
    R.roots = [R.kid(mixed), R.kid(shell, { at: [20000, 0, 0] })];
    let f = findItems(R.tree(), {});
    q = await planSymbols(R.tree(), R.fetch, {});
    const loose = q.instances.find((i) => i.found_by === 'loose');
    check('1.9 review: faces drawn straight into an opened group are a piece of their own (a table next to two chairs), or are counted (a floor)',
      f.items.length === 5 && f.items.filter((i) => i.kind === 'loose').length === 1 && f.skipped.loose_faces === 6 && !!loose && loose.size[0] === 1200 && loose.size[1] === 600 && Math.hypot(loose.at[0] - 600, loose.at[1] - 300) < 1,
      JSON.stringify([f.items.map((i) => i.kind), f.skipped.loose_faces, loose]));

    R = new FakeModel();
    const bx = (name, w, d, h, group = false) => R.def(name, { group, solids: [{ box: [0, 0, 0, w, d, h] }] });
    R.roots = [R.kid(bx('Floor lamp', 300, 300, 1600), { at: [0, 0, 0] }), R.kid(bx('Outdoor chair', 600, 600, 800), { at: [2000, 0, 0] }), R.kid(bx('Wall cabinet', 800, 350, 700), { at: [4000, 0, 900] }),
      R.kid(bx('Tủ đầu giường', 500, 400, 500), { at: [6000, 0, 0] }), R.kid(bx('Wall 200', 4000, 200, 2700), { at: [0, 3000, 0] }), R.kid(bx('Sàn gỗ', 5000, 4000, 15), { at: [0, 5000, 0] }),
      R.kid(bx('Stool', 400, 400, 450), { at: [8000, 0, 0] }), R.kid(bx('', 15, 1, 1850), { at: [9000, 0, 0] })];
    f = findItems(R.tree(), { exclude_names: ['stool'] });
    check('1.9 review: "Floor lamp", "Outdoor chair" and "Wall cabinet" are furniture; a wall and a floor by name and shape are passed over and listed, so is a name the user gives; an upright strip 15 mm wide is too small',
      f.items.map((i) => i.name).join() === 'Floor lamp,Outdoor chair,Wall cabinet,Tủ đầu giường' && f.skipped.excluded_name === 3 && f.skipped.small === 1 && f.skipped.excluded.map((e) => e.name).join() === 'Wall 200,Sàn gỗ,Stool', JSON.stringify([f.items.map((i) => i.name), f.skipped]));

    R = new FakeModel();
    const carcass = R.def('', { solids: [{ box: [0, 20, 0, 1600, 580, 2200] }] });
    const door = R.def('', { solids: [{ box: [0, 0, 0, 800, 20, 2200] }] });
    const wardrobe = R.def('', { kids: [R.kid(carcass), R.kid(door), R.kid(door, { at: [800, 0, 0] })] });
    const seatDef = R.def('', { solids: [{ box: [0, 0, 0, 800, 900, 800] }] });
    const sofa = R.def('', { kids: [0, 1, 2].map((i) => R.kid(seatDef, { at: [i * 800, 0, 0] })) });
    const table = R.def('', { solids: [{ box: [0, 0, 720, 1600, 900, 30] }, { box: [700, 350, 0, 200, 200, 720] }] });
    const c3 = chair(R);
    const dining = R.def('', { kids: [R.kid(table), ...[300, 800, 1300].flatMap((x) => [R.kid(c3, { at: [x, -400, 0] }), R.kid(c3, { at: [x, 1300, 0], rot: 180 })])] });
    R.roots = [R.kid(wardrobe), R.kid(sofa, { at: [4000, 0, 0] }), R.kid(dining, { at: [9000, 0, 0] })];
    f = findItems(R.tree(), {});
    check('1.9 review: a wardrobe with two equal doors is one piece, a sofa of three equal seats is one piece, a dining table with six chairs is seven',
      f.items.length === 9 && f.items[0].size.join() === '1600,600,2200' && f.items[1].size.join() === '2400,900,800' && f.items.filter((i) => i.size[0] === 1600 && i.size[2] === 750).length === 1, JSON.stringify(f.items.map((i) => i.size)));

    R = new FakeModel();
    R.materials = ['Oak']; R.tags = ['Sofa'];
    R.roots = [R.kid(bx('', 2000, 900, 800, true), { name: 'Sofa', tag: 'Sofa' }), R.kid(bx('', 1200, 600, 750, true), { name: 'Oak', at: [4000, 0, 0] })];
    q = await planSymbols(R.tree(), R.fetch, {});
    check('1.9 review: a piece called like its tag or like a material keeps that name', q.symbols.map((s) => s.name).sort().join() === 'OAK,SOFA' && !q.unnamed.length, JSON.stringify(q.symbols.map((s) => s.name)));

    R = new FakeModel();
    const stray = bx('Desk', 1400, 700, 750);
    const g = R.geos[stray];
    g.p.push(4e6, 4e6, 0, 4e6 + 10, 4e6, 0);
    g.e.push(8, 9, 0, -1, -1);
    R.defs[stray].ob = [0, 0, 0, 4e6 + 10, 4e6, 750]; R.defs[stray].b = undefined; delete R.defs[stray].b;
    R.roots = [R.kid(stray, { name: 'far' })];
    q = await planSymbols(R.tree(), R.fetch, { max_size: 1e7 });
    check('1.9 review: a stray edge four kilometres away does not stop the run', q.symbols.length === 1 && q.symbols[0].entities.length >= 1, JSON.stringify(q.symbols.map((s) => [s.name, s.size, s.notes])));

    R = new FakeModel();
    const c4 = chair(R);
    const a = 0.02 * Math.PI / 180;
    R.roots = [R.kid(c4), R.kid(c4, { at: [2000, 0, 0], t: [1, 0, 0, 0, Math.cos(a), Math.sin(a), 0, -Math.sin(a), Math.cos(a), 2000, 0, 0] })];
    q = await planSymbols(R.tree(), R.fetch, {});
    check('1.9 review: a chair that leans by a fiftieth of a degree shares the symbol of the others', q.symbols.length === 1 && q.symbols[0].count === 2, JSON.stringify(q.symbols.map((s) => s.count)));

    R = new FakeModel();
    R.roots = [R.kid(bx('Tủ', 900, 450, 2000)), R.kid(bx('Ghế', 500, 500, 800), { at: [3000, 0, 0] })];
    q = await planSymbols(R.tree(), R.fetch, { layers: { loose: '家具', tall: 'Nội thất', cut: '剖切' } });
    const d = toDxf(q).split('\r\n');
    const layerRows = d.map((l, i) => (l === 'LAYER' && d[i - 1] === '0' ? d[i + 2] : null)).filter(Boolean);
    const insLayers = d.map((l, i) => (l === 'INSERT' && d[i - 1] === '0' ? d[i + 2] : null)).filter(Boolean);
    check('1.9 review: DXF layers whose names have no ASCII letter get names of their own, never layer 0', new Set(layerRows).size === layerRows.length && layerRows.length === 4 && insLayers.every((l) => l !== '0' && layerRows.includes(l)) && /^[\x00-\x7f]*$/.test(d.join('')), JSON.stringify([layerRows, insLayers]));
  }

  // --- the tool, against the bridge
  const bridgeTree = () => { const t = JSON.parse(JSON.stringify(M.tree())); t.model = 'Văn phòng'; t.faces = 0; t.defs.forEach((d, i) => { delete d.b; d.ref = 5000 + i; t.faces += d.nf; }); return t; };
  const geoReply = (req) => ({ geo: Object.fromEntries(req.params.defs.map((ref) => [String(ref), M.geos[ref - 5000]])) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sumcp-plan-'));
  const dxfPath = path.join(dir, 'furniture.dxf'), jsonPath = path.join(dir, 'furniture.json');
  behaviours.set('plan_tree', [{ reply: bridgeTree() }]);
  r = await S.tool('plan_symbols', { list_only: true });
  let j = JSON.parse(r.txt);
  check('1.9 tool: list_only lists the pieces and reads no mesh', !r.isError && j.pieces === 26 && j.items.length === 26 && !received.some((q) => q.cmd === 'plan_geometry') && received[received.length - 1].cmd === 'plan_tree' && j.model === 'Văn phòng', r.txt.slice(0, 200));
  received.length = 0;
  behaviours.set('plan_tree', [{ reply: bridgeTree() }]);
  behaviours.set('plan_geometry', Array.from({ length: 40 }, () => ({ reply: geoReply })));
  r = await S.tool('plan_symbols', { dxf_path: dxfPath, json_path: jsonPath });
  j = JSON.parse(r.txt);
  const saved = fs.existsSync(jsonPath) ? JSON.parse(fs.readFileSync(jsonPath, 'utf8')) : {};
  check('1.9 tool: the summary by symbol, the DXF and the JSON files; the bridge is only asked to read (plan_tree, plan_geometry by definition number)',
    !r.isError && j.pieces === 26 && j.symbols_count === 4 && j.by_layer['A-FURN'] === 23 && j.files.dxf === dxfPath && fs.readFileSync(dxfPath, 'latin1') === toDxf(p)
    && saved.instances?.length === 26 && saved.symbols?.every((s) => s.entities.every((e) => e.type === 'polyline' && Array.isArray(e.points)))
    && received.every((q) => ['plan_tree', 'plan_geometry'].includes(q.cmd)) && received.filter((q) => q.cmd === 'plan_geometry').every((q) => q.params.defs.every((x) => x >= 5000)), r.txt.slice(0, 300));
  r = await S.tool('plan_symbols', { dxf_path: dxfPath });
  const rel = await S.tool('plan_symbols', { json_path: 'furniture.json' });
  check('1.9 tool: an existing file is not replaced without overwrite, a relative path is refused, and SketchUp is not asked', r.isError && /already exists/.test(r.txt) && rel.isError && /absolute/.test(rel.txt) && received.filter((q) => q.cmd === 'plan_tree').length === 1, r.txt);
  const one = M.defs[office].kids[1];
  const scopedTree = bridgeTree();
  scopedTree.scope = [one.id];
  received.length = 0;
  behaviours.set('plan_tree', [{ reply: scopedTree }]);
  r = await S.tool('plan_symbols', { entity_ids: [one.id], items: 'as_given' });
  j = JSON.parse(r.txt);
  check('1.9 tool: entity_ids of a chair inside the office group gives that one chair, where it stands in the model', !r.isError && j.pieces === 1 && Math.hypot(j.instances[0].at[0] - one.t[9], j.instances[0].at[1] - one.t[10]) < 60 && j.instances[0].id === one.id, r.txt.slice(0, 300));
  const gone = bridgeTree();
  gone.scope = [424242];
  behaviours.set('plan_tree', [{ reply: gone }]);
  r = await S.tool('plan_symbols', { entity_ids: [424242] });
  received.length = 0;
  const both = await S.tool('plan_symbols', { entity_ids: [one.id], selection: true });
  const same = await S.tool('plan_symbols', { dxf_path: path.join(dir, 'x.dxf'), json_path: path.join(dir, 'X.DXF') });
  check('1.9 tool: an id that is not in the model, entity_ids together with selection, and one file for both outputs are refused', r.isError && /424242/.test(r.txt) && both.isError && /not both/.test(both.txt) && same.isError && /same file/.test(same.txt) && received.length === 0, [r.txt, both.txt, same.txt].join(' | ').slice(0, 300));
  behaviours.set('plan_tree', [{ reply: { echo: {} } }]);
  r = await S.tool('plan_symbols', {});
  check('1.9 tool: an older bridge is told to be updated', r.isError && /install_sketchup_bridge/.test(r.txt), r.txt);
  behaviours.delete('plan_geometry');
  fs.rmSync(dir, { recursive: true, force: true });
}

// 31 (1.10.0): names for the unnamed, symbols that are nearly the same, the building, elevations, the picture, kept meshes
{
  const area = (p) => p.reduce((s, q, i) => s + q[0] * p[(i + 1) % p.length][1] - p[(i + 1) % p.length][0] * q[1], 0) / 2;
  const seat2 = (m) => m.def('', { solids: [{ box: [0, 0, 0, 500, 500, 800] }] });
  const N = new FakeModel();
  const solid = (name, solids, opt = {}) => N.def(name, { solids, ...opt });
  const put = (def, at, opt = {}) => { const k = N.kid(def, { at, ...opt }); N.roots.push(k); return k; };
  const officeChair = chair(N);
  const table = solid('', [{ box: [-700, -400, 700, 1400, 800, 40] }, ...[[-680, -380], [640, -380], [-680, 340], [640, 340]].map(([x, y]) => ({ box: [x, y, 0, 40, 40, 700] }))]);
  const wardrobe = solid('', [{ box: [0, 0, 0, 1200, 600, 2200] }]);
  const pedestal = solid('', [{ box: [0, 0, 0, 400, 500, 600] }]);
  const screen = solid('', [{ box: [0, 0, 0, 600, 200, 450] }]);
  const inside = solid('Ghế ăn', [{ box: [0, 0, 0, 300, 300, 100] }], { group: false });
  const wrap = N.def('', { kids: [N.kid(inside, {})] });
  const cube = put(pedestal, [0, 0, 0]);
  put(officeChair, [2000, 0, 0]);
  put(table, [4000, 0, 0]);
  put(wardrobe, [6000, 0, 0]);
  put(screen, [4000, 0, 740]);
  put(wrap, [8000, 0, 0]);
  let q = await planSymbols(N.tree(), N.fetch, {});
  const kind = Object.fromEntries(q.unnamed.map((u) => [u.symbol, u.guess]));
  check('1.10 names: a chair, a table, a wardrobe, a drawer unit and a screen on a table are recognised by their shape, "Ghế ăn" by the name of the part inside; each is marked as a guess',
    JSON.stringify(Object.values(kind).sort()) === JSON.stringify(['chair', 'chair', 'desk_item', 'pedestal', 'table', 'tall_cabinet']) && q.symbols.some((s) => s.name === 'PEDESTAL_400X500X600' && s.guess === 'pedestal' && s.neutral_name === 'ITEM_400X500X600' && s.label === null)
    && q.unnamed.filter((u) => u.guess_by === 'name').length === 1, JSON.stringify(kind));
  q = await planSymbols(N.tree(), N.fetch, { language: 'vi', labels: { [cube.id]: 'Hộc di động', GHE_300X300X100: 'Bục gỗ' } });
  check('1.10 labels: a name by the id of a piece, or by the symbol name of the last answer, becomes the block name; the others are named in Vietnamese',
    q.symbols.some((s) => s.name === 'HOC_DI_DONG' && s.label === 'Hộc di động') && q.symbols.some((s) => s.name === 'BUC_GO') && q.symbols.some((s) => s.name === 'TU_CAO_1200X600X2200') && q.unnamed.length === 4, q.symbols.map((s) => s.name).join());
  q = await planSymbols(N.tree(), N.fetch, { guess: false });
  check('1.10 guess_names=false gives the names of 1.9', q.symbols.some((s) => s.name === 'ITEM_400X500X600') && q.symbols.some((s) => s.name === 'JOIN_1200X600X2200') && q.unnamed.every((u) => !u.guess), q.symbols.map((s) => s.name).join());
  check('1.10 kindOfName: whole words in English, Vietnamese with its accents, Chinese; "bàn trà" is not a "bàn"; "Component#4", "Tuần 3" and "Banner" say nothing',
    kindOfName('JANINGE chair') === 'chair' && kindOfName('Bàn trà gỗ sồi') === 'coffee_table' && kindOfName('Bàn họp') === 'table' && kindOfName('办公椅') === 'chair' && kindOfName('Tủ hồ sơ') === 'cabinet'
    && [null, '', 'Component#4', 'Tuần 3', 'Banner', 'Chairman'].every((x) => kindOfName(x) === null), kindOfName('Tuần 3'));

  // nearly the same: 3 mm on one side; 40 mm is another piece
  const A = new FakeModel();
  const cab = (w, extra = []) => A.def('', { solids: [{ box: [0, 0, 0, w, 500, 750] }, { box: [100, 100, 750, 200, 150, 20] }, ...extra] });
  A.roots = [A.kid(cab(900), {}), A.kid(cab(900), { at: [2000, 0, 0] }), A.kid(cab(903), { at: [4000, 0, 0], rot: 90 }), A.kid(cab(940), { at: [6000, 0, 0] })];
  q = await planSymbols(A.tree(), A.fetch, {});
  const strict = await planSymbols(A.tree(), A.fetch, { similar: 0 });
  const third = q.instances.find((i) => i.similar);
  check('1.10 similar: a cabinet 3 mm wider shares the symbol, one 40 mm wider does not; similar=0 keeps them apart',
    q.symbols.length === 2 && q.symbols[0].count === 3 && q.symbols[0].similar === 1 && strict.symbols.length === 3 && !strict.instances.some((i) => i.similar), JSON.stringify([q.symbols.map((s) => [s.name, s.count]), strict.symbols.length]));
  const box = A.tree().roots[2].t;
  const centre = [box[0] * 451.5 + box[3] * 250 + box[9], box[1] * 451.5 + box[4] * 250 + box[10]];
  const small = q.symbols[0].entities.slice().sort((x, y) => x.points.length - y.points.length || Math.abs(area(x.points)) - Math.abs(area(y.points)))[0].points;
  const lid = placed([[small.reduce((s, p) => s + p[0], 0) / small.length, small.reduce((s, p) => s + p[1], 0) / small.length]], third)[0];
  const lidIn = [box[0] * 200 + box[3] * 175 + box[9], box[1] * 200 + box[4] * 175 + box[10]];
  check('1.10 similar: the piece that joined stands where it stood, turned as it was', !!third && Math.hypot(third.at[0] - centre[0], third.at[1] - centre[1]) < 2 && Math.hypot(lid[0] - lidIn[0], lid[1] - lidIn[1]) < 5, JSON.stringify([third, centre, lid, lidIn]));

  // finding: codes in names, words in tags, floor tiles, bars, a piece in loose parts
  const F = new FakeModel();
  const bx = (name, w, d, h, group = true) => F.def(name, { group, solids: [{ box: [0, 0, 0, w, d, h] }] });
  const tile = bx('', 600, 600, 10), pane = bx('', 1400, 10, 3400), seat = bx('', 500, 500, 800), post = bx('EX-01 Cột C1', 900, 900, 3500, false), strip = bx('', 1500, 20, 20);
  const parts = [bx('SOFA9_Component_01', 900, 900, 300, false), bx('SOFA9_Component_02', 800, 800, 200, false), bx('SOFA9_Component_03', 900, 200, 700, false)];
  F.roots = [
    ...Array.from({ length: 12 }, (_, i) => F.kid(tile, { at: [(i % 4) * 600, Math.floor(i / 4) * 600, 0] })),
    F.kid(pane, { at: [0, 5000, 0], tag: '4. VÁCH KÍNH BAO' }), F.kid(post, { at: [5000, 5000, 0] }), F.kid(strip, { at: [0, 6000, 2100] }),
    F.kid(seat, { at: [3000, 3000, 0], tag: '4. VÁCH KÍNH BAO' }),
    F.kid(parts[0], { at: [8000, 0, 0] }), F.kid(parts[1], { at: [8050, 50, 300] }), F.kid(parts[2], { at: [8000, 700, 100] }),
    F.kid(bx('Tủ 1', 600, 500, 900, false), { at: [10000, 0, 0] }), F.kid(bx('Tủ 2', 600, 500, 900, false), { at: [10600, 0, 0] }),
  ];
  const found = findItems(F.tree(), {});
  check('1.10 finding: floor tiles, a glass pane on a tag "VÁCH KÍNH", a column named with a building code and a light strip are not pieces; a chair on the wrong tag is; a sofa lying about in three parts is one piece, two cabinets side by side are two',
    found.items.length === 4 && found.skipped.floor_tiles === 12 && found.items.filter((i) => i.kind === 'parts').length === 1 && found.items.find((i) => i.kind === 'parts').parts === 3 && found.building.length === 2,
    JSON.stringify([found.items.map((i) => [i.name, i.size, i.kind]), found.skipped]));
  q = await planSymbols(F.tree(), F.fetch, { within: [2500, 2500, 4000, 4000] });
  check('1.10 within: only the pieces standing in the rectangle', q.instances.length === 1 && q.skipped.outside === 3, JSON.stringify(q.skipped));

  // the building
  const B = new FakeModel();
  const wall = B.def('', { solids: [{ box: [0, 0, 0, 3000, 200, 2800] }] });
  const lintel = B.def('', { solids: [{ box: [3000, 0, 2200, 900, 200, 600] }] });
  const leaf = B.def('Cửa D1', { group: false, solids: [{ box: [0, 0, 0, 900, 40, 2150] }] });
  const frame = B.def('Khung cửa', { group: false, solids: [{ box: [0, 0, 0, 40, 200, 2200] }, { box: [960, 0, 0, 40, 200, 2200] }] });
  const glass = B.def('', { solids: [{ box: [0, 0, 0, 2000, 12, 2800] }] });
  const loose = B.def('', { solids: [{ box: [0, 4000, 0, 5000, 150, 2800] }] });
  const house = B.def('', { kids: [B.kid(wall, { tag: 'WL-01 Sơn' }), B.kid(lintel, { tag: 'WL-01 Sơn' }), B.kid(leaf, { at: [3050, 20, 0] }), B.kid(frame, { at: [3000, 0, 0] }), B.kid(glass, { at: [3900, 0, 0], tag: 'GL-01 Kính' }), B.kid(seat2(B), { at: [1000, 1500, 0] })] });
  B.roots = [B.kid(house, { at: [100, 200, 0], rot: 90 })];
  const bt = B.tree();
  const L = B.defs[loose];
  bt.top = { nf: L.nf, ne: L.ne, ob: L.ob, m: L.m, k: 'x' };
  const fetchTop = async (ids) => Object.fromEntries(ids.map((i) => [i, B.geos[i] ?? B.geos[loose]]));
  q = await planSymbols(bt, fetchTop, { building: true });
  const b = q.building;
  const wallLines = b.entities.filter((e) => e.kind === 'wall');
  check('1.10 building: the wall and the wall drawn outside any group are cut as closed outlines on A-WALL, the glass on A-GLAZ; the lintel above the cut is not drawn, the chair is still a piece',
    q.instances.length === 1 && wallLines.length === 2 && wallLines.every((e) => e.closed && e.layer === 'A-WALL') && wallLines.map((e) => Math.round(Math.abs(area(e.points)))).sort((x, y) => x - y).join() === '600000,750000'
    && b.entities.filter((e) => e.kind === 'glass').length === 1 && b.lines.door >= 1, JSON.stringify([b.lines, wallLines.map((e) => e.points)]).slice(0, 400));
  check('1.10 building: the frame and the leaf are one door, 1000 wide with a leaf of 900, turned with the house',
    b.openings.length === 1 && b.openings[0].width === 1000 && b.openings[0].leaf === 900 && b.openings[0].rotation === 90 && Math.hypot(b.openings[0].at[0] - 0, b.openings[0].at[1] - 3700) < 5, JSON.stringify(b.openings));
  const dxfB = toDxf(q);
  check('1.10 building: the DXF has the lines of the building next to the inserts; without building=true nothing is added',
    (dxfB.match(/POLYLINE\r\n8\r\nA-WALL/g) ?? []).length === 2 && (await planSymbols(B.tree(), B.fetch, {})).building === undefined, String((dxfB.match(/A-WALL/g) ?? []).length));

  // the outline of walls that touch, overlap, cross or meet in a corner point only
  const rect = (x0, y0, x1, y1) => [[x0, y0, x1, y0], [x1, y0, x1, y1], [x1, y1, x0, y1], [x0, y1, x0, y0]];
  const outline = (...r) => { const u = unionOutlines(r); return [u.loops.map((p) => Math.round(area(p))).sort((x, y) => x - y), u.loose.length]; };
  check('1.10 building: walls that touch along a face are one outline, walls that meet in a corner point stay two; every outline closes',
    JSON.stringify(outline(rect(30000, 4000, 36000, 4100), rect(29900, 0, 30000, 4100), rect(30000, -100, 32000, 0), rect(32900, -100, 36000, 0))) === '[[200000,310000,1010000],0]', JSON.stringify(outline(rect(30000, 4000, 36000, 4100), rect(29900, 0, 30000, 4100), rect(30000, -100, 32000, 0), rect(32900, -100, 36000, 0))));
  check('1.10 building: a cross of two walls loses the lines inside, a ring of four has its hole, a wall inside another and a repeated one add nothing, a gap of 0.4 mm is closed',
    JSON.stringify([outline(rect(0, 450, 1000, 550), rect(450, 0, 550, 1000)), outline(rect(0, 0, 1000, 100), rect(0, 900, 1000, 1000), rect(0, 100, 100, 900), rect(900, 100, 1000, 900)),
      outline(rect(0, 0, 1000, 100), rect(200, 20, 300, 80), rect(0, 0, 1000, 100)), outline(rect(0, 0, 1000, 100), rect(1000.4, 0, 2000, 100))])
    === '[[[190000],0],[[-640000,1000000],0],[[100000],0],[[200000],0]]', JSON.stringify([outline(rect(0, 450, 1000, 550), rect(450, 0, 550, 1000)), outline(rect(0, 0, 1000, 100), rect(0, 900, 1000, 1000), rect(0, 100, 100, 900), rect(900, 100, 1000, 900)),
      outline(rect(0, 0, 1000, 100), rect(200, 20, 300, 80), rect(0, 0, 1000, 100)), outline(rect(0, 0, 1000, 100), rect(1000.4, 0, 2000, 100))]));
  check('1.10 building: a wall drawn as one face is kept as a loose line', JSON.stringify(outline([[0, 0, 3000, 0]], rect(0, 500, 1000, 600))) === '[[100000],1]');

  // elevations
  const E = new FakeModel();
  const shelf = E.def('Kệ sách', { group: false, solids: [{ box: [0, 0, 0, 1000, 300, 1800] }] });
  const low = E.def('Ghế dài', { group: false, solids: [{ box: [0, 0, 0, 1500, 400, 450] }] });
  const lamp = E.def('Tranh', { group: false, solids: [{ box: [0, 0, 1200, 800, 30, 600] }] });
  E.roots = [E.kid(shelf, { at: [500, 4000, 0] }), E.kid(low, { at: [1000, 1000, 0] }), E.kid(lamp, { at: [2500, 4270, 0] }), E.kid(shelf, { at: [3500, 4300, 0], rot: 180 })];
  q = await planSymbols(E.tree(), E.fetch, { look: 90, origin: [0, 0], z_top: 2500, trim_hidden: false });
  const at = (n) => q.instances.filter((i) => i.symbol.startsWith(n)).map((i) => [i.at[0], i.at[1], i.depth]);
  check('1.10 elevation, looking north: at = [along the wall, height], from the back to the front, block names of their own (_EN)',
    q.symbols.every((s) => /_EN(_\d+)?$/.test(s.name)) && JSON.stringify(at('KE_SACH')) === '[[1000,900,4000],[3000,900,4000]]' && JSON.stringify(at('GHE_DAI')) === '[[1750,225,1000]]' && JSON.stringify(at('TRANH')) === '[[2900,1500,4270]]'
    && q.instances.map((i) => i.depth).join() === '4270,4000,4000,1000', JSON.stringify([q.symbols.map((s) => s.name), q.instances.map((i) => [i.symbol, i.at, i.depth])]));
  const front = q.symbols.find((s) => s.name.startsWith('KE_SACH'));
  check('1.10 elevation: the shelf is its front, 1000 x 1800, and keeps its size W x D x H', front.count === 2 && Math.abs(area(front.entities[0].points)) === 1800000 && front.size.join() === '1000,300,1800', JSON.stringify(front));
  const west = await planSymbols(E.tree(), E.fetch, { look: 180, z_top: 2500, names: ['Kệ'], trim_hidden: false });
  check('1.10 elevation, looking west: right is north; without an origin the drawing starts at the first piece', west.instances.map((i) => i.at[0]).sort((x, y) => x - y).join() === '150,150' && west.symbols[0].name.endsWith('_EW') && west.instances[0].depth < west.instances[1].depth === false, JSON.stringify([west.origin, west.instances.map((i) => [i.at, i.depth])]));

  // the lines hidden by the pieces in front
  const cutQ = await planSymbols(E.tree(), E.fetch, { look: 90, origin: [0, 0], z_top: 2500 });
  const copy = cutQ.symbols.find((s) => s.name === 'KE_SACH_EN_T1');
  const seen = cutQ.instances.find((i) => i.symbol === 'KE_SACH_EN_T1');
  check('1.10 hidden lines: the picture behind the other shelf is not drawn; the shelf behind the bench stops where the bench covers it, in a block of its own (_T1) inserted at the same place; what stands in front stays whole',
    JSON.stringify(copy?.entities.map((e) => [e.closed, e.points])) === '[[false,[[500,-450],[500,900],[-500,900],[-500,-900],[0,-900]]]]' && copy.of === 'KE_SACH_EN' && copy.trimmed === true && copy.size.join() === '1000,300,1800'
    && JSON.stringify(seen?.at) === '[1000,900]' && cutQ.symbols.some((s) => s.name === 'GHE_DAI_EN' && !s.trimmed) && JSON.stringify(cutQ.hidden_pieces?.map((h) => h.symbol)) === '["TRANH_EN"]', JSON.stringify([cutQ.symbols, cutQ.hidden_pieces]).slice(0, 700));
  check('1.10 hidden lines: the DXF holds the trimmed block', /BLOCK\r\n8\r\n0\r\n2\r\nKE_SACH_EN_T1\r\n/.test(toDxf(cutQ)), toDxf(cutQ).match(/BLOCK\r\n(.*\r\n){4}/)?.[0]);
  const wardrobeIn = E.def('Tủ áo', { group: false, solids: [{ box: [0, 0, 0, 2000, 600, 2200] }] });
  E.roots.push(E.kid(wardrobeIn, { at: [400, 2000, 0] }));
  const wide = await planSymbols(E.tree(), E.fetch, { look: 90, origin: [0, 0], z_top: 2500 });
  check('1.10 hidden lines: a piece wholly behind another is not inserted but listed (hidden_pieces)', wide.hidden_pieces?.map((h) => h.symbol).sort().join() === 'KE_SACH_EN,TRANH_EN' && wide.instances.length === 3, JSON.stringify([wide.hidden_pieces, wide.instances.map((i) => i.symbol)]));
  // a table seen from the front: what stands behind it shows between its legs
  const G = new FakeModel();
  const desk = G.def('Bàn', { group: false, solids: [{ box: [0, 0, 720, 1600, 700, 30] }, ...[[0, 0], [1550, 0], [0, 650], [1550, 650]].map(([x, y]) => ({ box: [x, y, 0, 50, 50, 720] }))] });
  const drawer = G.def('Hộc tủ', { group: false, solids: [{ box: [0, 0, 0, 400, 500, 900] }] });
  G.roots = [G.kid(desk, { at: [0, 1000, 0] }), G.kid(drawer, { at: [600, 2000, 0] })];
  const under = await planSymbols(G.tree(), G.fetch, { look: 90, origin: [0, 0], z_top: 2500 });
  const legs = under.symbols.find((s) => s.of && /HOC/.test(s.name));
  const heights = legs?.entities.flatMap((e) => e.points.map((p) => p[1] + 450));
  check('1.10 hidden lines: a cabinet behind a table shows under the table top and above it, not across the top', !!legs && heights.every((z) => z <= 721 || z >= 749) && Math.min(...heights) === 0 && Math.max(...heights) === 900 && legs.entities.length === 2, JSON.stringify(legs?.entities.map((e) => e.points)));
  const half = (x) => x > 30 && x < 60;
  check('1.10 cutLine: a part in the middle of a line, a closed line that goes on through its first point, nothing cut = null',
    JSON.stringify(cutLine([[0, 0], [100, 0]], false, half, { step: 1 }).map((l) => l.points.map((p) => Math.round(p[0])))) === '[[0,30],[60,100]]'
    && cutLine([[0, 0], [100, 0], [100, 100], [0, 100]], true, (x, y) => half(x) && y < 1, { step: 1 }).length === 1 && cutLine([[0, 0], [100, 0]], false, () => false) === null, JSON.stringify(cutLine([[0, 0], [100, 0], [100, 100], [0, 100]], true, (x, y) => half(x) && y < 1, { step: 1 })));

  // the ceiling
  const C = ceilingRoom();
  const cq = await planSymbols(C.tree(), C.fetch, { ceiling: true, building: true, language: 'vi' });
  const lamps = Object.fromEntries(cq.symbols.map((s) => [s.name, [s.count, s.kind, s.layer]]));
  check('1.10 ceiling: downlights, grilles of one tagged group, a pendant and a LED strip, each on the layer of AutoCAD MCP; not the sofa, the wardrobe, the floor lamp, the wall cabinet or the chair upstairs',
    JSON.stringify(lamps) === JSON.stringify({ LT_DOWNLIGHT_9W: [8, 'downlight', 'E-LITE'], 'EQ-01_MIENG_GIO_600X150': [3, 'diffuser', 'M-DIFF'], DEN_THA_BAN_AN: [1, 'pendant', 'E-LITE'], LED_DAY_HAT_TRAN: [1, 'light_strip', 'E-LITE-STRP'] })
    && cq.skipped.low.length === 1 && cq.skipped.above === 1, JSON.stringify([lamps, cq.skipped]));
  check('1.10 ceiling: laid over the floor plan, not mirrored; z = the lowest point of the lamp', cq.instances.some((i) => i.symbol === 'LT_DOWNLIGHT_9W' && i.at.join() === '500,500' && i.z === 2688) && cq.instances.find((i) => i.symbol === 'DEN_THA_BAN_AN').z === 1600, JSON.stringify(cq.instances.slice(0, 3)));
  check('1.10 ceiling: the heights and areas of the ceiling: 2700 over 18 m², the tray 2850 over 6 m²', JSON.stringify(cq.ceiling.levels.map((l) => [l.height, l.area_m2])) === '[[2700,18],[2850,6]]', JSON.stringify(cq.ceiling.levels));
  const flatLen = (e) => e.points.reduce((s, p, i) => (i || e.closed ? s + Math.hypot(p[0] - e.points.at(i - 1)[0], p[1] - e.points.at(i - 1)[1]) : s), 0);
  check('1.10 ceiling: its outline and the four sides of the tray, without the seams between the boards and without the lamps again',
    cq.ceiling.entities.every((e) => e.layer === 'A-CLNG') && Math.round(cq.ceiling.entities.reduce((s, e) => s + flatLen(e), 0)) === 20000 + 10000 && cq.building.lines.wall === 2, JSON.stringify(cq.ceiling.entities.map((e) => e.points)));
  const cdxf = toDxf(cq);
  check('1.10 ceiling: the DXF has its lines and a text with each height', (cdxf.match(/POLYLINE\r\n8\r\nA-CLNG/g) ?? []).length === cq.ceiling.entities.length && /\r\n1\r\n\+2700\r\n/.test(cdxf) && /\r\n1\r\n\+2850\r\n/.test(cdxf), String(cdxf.match(/\+2\d{3}/g)));
  check('1.10 ceiling: a picture', !!drawPreview(cq), '');
  check('1.10 ceiling: what a name says (whole words, English and Vietnamese)', JSON.stringify(['LT-02 Đèn âm trần 9W', 'FCU 01', 'Miệng gió hồi', 'Smoke detector', 'Đèn thả', 'LED strip 3000K', 'SPLINKER', 'Exit sign', 'Ceiling fan', 'Lightning bolt', 'Loại 2'].map(ceilingKindOfName))
    === JSON.stringify(['downlight', 'ac_unit', 'diffuser', 'detector', 'pendant', 'light_strip', 'sprinkler', 'exit_sign', 'fan', null, null]), JSON.stringify(['LT-02 Đèn âm trần 9W', 'FCU 01', 'Miệng gió hồi', 'Smoke detector', 'Đèn thả', 'LED strip 3000K', 'SPLINKER', 'Exit sign', 'Ceiling fan', 'Lightning bolt', 'Loại 2'].map(ceilingKindOfName)));
  check('1.10 ceiling: what the size says without a name', ceilingKindOfSize([90, 90, 60]) === 'downlight' && ceilingKindOfSize([1200, 60, 80]) === 'linear_light' && ceilingKindOfSize([600, 600, 40]) === null && ceilingKindOfSize([600, 600, 40], 'LT') === 'light' && ceilingKindOfSize([90, 90, 60], 'EQ') === null);
  const part = await planSymbols(C.tree(), C.fetch, { ceiling: true, within: [0, 0, 3000, 1000] });
  check('1.10 ceiling within: the lamps in the rectangle and the heights in it', part.instances.length === 2 && part.ceiling.levels.length === 1 && part.ceiling.levels[0].area_m2 === 3, JSON.stringify([part.instances.length, part.ceiling.levels]));
  const floorPlan = await planSymbols(C.tree(), C.fetch, {});
  check('1.10 ceiling: the grilles tagged EQ on the ceiling are not in the furniture plan', !floorPlan.instances.some((i) => /MIENG_GIO/.test(i.symbol)) && floorPlan.instances.some((i) => i.symbol === 'SOFA'), floorPlan.instances.map((i) => i.symbol).join());
  check('1.10 ceiling: include by name', findCeiling(C.tree(), { names: ['downlight'] }).items.length === 8);
  // no ceiling drawn: the underside of the slab above
  const S0 = new FakeModel();
  S0.roots = [S0.kid(S0.def('', { solids: [{ box: [0, 0, 3000, 5000, 4000, 150] }] }), { name: 'Sàn tầng 2' }), S0.kid(S0.def('Đèn ốp trần', { group: false, solids: [{ cyl: [0, 0, 2900, 200, 100, 24] }] }), { at: [2500, 2000, 0] })];
  const bareQ = await planSymbols(S0.tree(), S0.fetch, { ceiling: true });
  check('1.10 ceiling: without a ceiling the underside of the slab above is drawn, and the answer says so', bareQ.instances.length === 1 && bareQ.ceiling.levels[0]?.height === 3000 && bareQ.notes.some((n) => /No ceiling found/.test(n)), JSON.stringify([bareQ.ceiling, bareQ.notes]).slice(0, 400));

  // what the review of 1.10 found
  {
    const lamps = (x) => x.symbols.map((s) => `${s.count} ${s.name} ${s.layer}`).join(', ');
    const plan = (M, o = {}) => planSymbols(M.tree(), M.fetch, { ceiling: true, ...o });
    const heights = (x) => x.ceiling.levels.map((l) => [l.height, l.height_max ?? 0, l.area_m2]).join(' ');
    let M = new FakeModel();
    M.add(M.box(0, 0, 2700, 9000, 4000, 12), { tag: 'CL-01 Board' });
    [['Panel', 'LT-01 Panel 600x600'], ['Miệng gió', 'EQ-01 Miệng gió'], ['Panel', 'LT-01 Panel 600x600'], ['Nắp thăm trần', undefined]].forEach(([name, tag], i) => M.add(M.box(0, 0, 2690, 600, 600, 20), { at: [900 * i, 500, 0], name, tag }));
    ['Downlight', 'Sprinkler', 'Smoke detector'].forEach((name, i) => M.add(M.def('', { solids: [{ cyl: [0, 0, 2660, 50, 40, 24] }] }), { at: [900 * i + 300, 3000, 0], name }));
    for (const tag of ['LT-02 Downlight 7W', 'LT-03 Downlight 12W']) M.add(M.def('', { solids: [{ cyl: [0, 0, 2660, 50, 40, 24] }] }), { at: [tag.includes('7W') ? 4000 : 5000, 3000, 0], name: 'Spot', tag });
    let x = await plan(M);
    check('1.10 ceiling: things of one shape but another kind or another tag never share a block', x.symbols.length === 8 && x.symbols.reduce((s, q) => s + q.count, 0) === 9 && new Set(x.symbols.map((s) => s.layer)).size === 5, lamps(x));
    // a loop of LED strip hidden behind the lip of a tray
    for (const o of [{ tag: 'LT-02 LED strip' }, { name: 'LED dây hắt trần' }]) {
      M = new FakeModel();
      M.add(M.def('', { solids: [{ box: [0, 0, 2700, 6000, 1000, 12] }, { box: [0, 3000, 2700, 6000, 1000, 12] }, { box: [0, 1000, 2700, 1500, 2000, 12] }, { box: [4500, 1000, 2700, 1500, 2000, 12] }, { box: [1500, 1000, 2850, 3000, 2000, 12] }] }), { tag: 'CL-01 Board' });
      M.add(M.def('', { solids: [{ box: [1420, 920, 2760, 3160, 12, 8] }, { box: [1420, 3068, 2760, 3160, 12, 8] }, { box: [1420, 920, 2760, 12, 2160, 8] }, { box: [4568, 920, 2760, 12, 2160, 8] }] }), o);
      x = await plan(M);
      check(`1.10 ceiling: a loop of LED strip round a tray leaves the lines of the tray and its height in the drawing (${Object.keys(o)[0]})`, x.symbols[0]?.kind === 'light_strip' && x.ceiling.entities.length === 5 && heights(x) === '2700,0,18 2850,0,6' && x.ceiling.levels.every((l) => l.at), `${lamps(x)} | ${x.ceiling.entities.length} | ${heights(x)}`);
    }
    // slopes
    const slope = (z0, z1, l) => { const Q = new FakeModel(); Q.add(Q.mesh([[0, 0, z0], [l, 0, z1], [l, 4000, z1], [0, 4000, z0], [0, 0, z0 + 12], [l, 0, z1 + 12], [l, 4000, z1 + 12], [0, 4000, z0 + 12]], [[0, 1, 2, 3], [4, 5, 6, 7], [0, 1, 5, 4], [3, 2, 6, 7], [0, 3, 7, 4], [1, 2, 6, 5]]), { name: 'Trần dốc áp mái' }); return Q; };
    x = [heights(await plan(slope(1500, 3600, 4000))), heights(await plan(slope(2100, 4000, 2000)))];
    check('1.10 ceiling: a sloped ceiling is one part from its lowest to its highest point, also when it starts at 1.5 m', x[0] === '1500,3600,16' && x[1] === '2100,4000,8', x.join(' | '));
    // names with "floor", a gallery, a false ceiling in one room
    const spot = (Q) => Q.def('Downlight', { group: false, solids: [{ cyl: [0, 0, 0, 45, 60, 24] }] });
    M = new FakeModel();
    M.add(M.box(0, 0, 2400, 2000, 2000, 12), { name: 'Ground floor ceiling - WC', tag: 'CL-02 Moisture board' });
    M.add(M.box(2100, 0, 2800, 5000, 4000, 12), { name: 'Ground floor ceiling - Living', tag: 'CL-01 Board' });
    M.add(spot(M), { at: [3000, 2000, 2790], tag: 'LT-01 Downlight' });
    x = await plan(M);
    check('1.10 ceiling: "Ground floor ceiling" is a ceiling, not the floor of the next storey', heights(x) === '2800,0,20 2400,0,4' && x.instances.length === 1, `${lamps(x)} | ${heights(x)}`);
    M = new FakeModel();
    M.add(M.box(0, 0, 4000, 8000, 5000, 12), { name: 'Trần', tag: 'CL-01 Trần' });
    M.add(M.box(0, 0, 2600, 3000, 5000, 150), { name: 'Sàn gác lửng' });
    for (const px of [4000, 6000]) M.add(spot(M), { at: [px, 2000, 3990], tag: 'LT-01 Downlight' });
    M.add(M.box(0, 0, 0, 500, 500, 800), { at: [1000, 1000, 2750] });
    x = await plan(M);
    check('1.10 ceiling: a gallery covers its own part of the plan only; what stands on it is passed over', x.instances.length === 2 && x.skipped.above === 1 && heights(x) === '4000,0,25 2600,0,15' && x.ceiling.levels[1].slab === true, `${lamps(x)} | ${heights(x)}`);
    M = new FakeModel();
    M.add(M.box(0, 0, 3300, 8000, 5000, 150), { name: 'Sàn tầng 2' });
    M.add(M.box(0, 0, 2400, 2000, 2000, 12), { name: 'Trần WC', tag: 'CL-01 Trần' });
    x = [await plan(M), await plan(M, { within: [2500, 0, 8000, 5000] })];
    check('1.10 ceiling: rooms without a ceiling of their own show the underside of the floor above, also with within', heights(x[0]) === '3300,0,36 2400,0,4' && x[0].notes.some((n) => /have no ceiling/.test(n)) && heights(x[1]) === '3300,0,27.5', x.map(heights).join(' | '));
    // tagged things that hang low or are not on the ceiling at all
    M = new FakeModel();
    M.add(M.box(0, 0, 2700, 6000, 4000, 12), { tag: 'CL-01 Trần' });
    M.add(M.def('', { kids: [M.kid(spot(M), { at: [500, 500, 2690] }), M.kid(spot(M), { at: [2000, 500, 2690] }), M.kid(M.box(0, 0, 0, 400, 60, 60), { at: [1000, 1900, 1000] })] }), { tag: 'LT-01 Đèn WC' });
    M.add(M.def('', { solids: [{ cyl: [0, 0, 1100, 100, 300, 24] }, { cyl: [0, 0, 1400, 4, 1300, 8] }] }), { at: [3300, 1000, 0], tag: 'LT-02 Đèn thả' });
    M.add(M.box(0, 0, 0, 300, 300, 2150), { at: [5200, 100, 0], tag: 'LT-03 Đèn cây' });
    M.add(M.box(0, 0, 1600, 900, 500, 600), { at: [0, 3400, 0], tag: 'EQ-01 Máy hút mùi' });
    M.add(M.box(0, 0, 1250, 1400, 60, 800), { at: [1500, 3900, 0], tag: 'EQ-02 TV 65' });
    ['Wall cabinet light oak', 'Gương đèn LED', 'Shelf - light grey', 'Tủ trên sát trần'].forEach((name, i) => M.add(M.box(0, 0, 2050, 700, 300, 600), { at: [900 * i, 2600, 0], name }));
    x = await plan(M);
    check('1.10 ceiling: downlights of a circuit with a wall lamp in it, and a pendant down to 1.1 m; no floor lamp, range hood, television, mirror with LED or oak in a light colour', x.instances.length === 3 && x.symbols.length === 2, lamps(x));
    // things given by id, names without accents
    M = new FakeModel();
    M.add(M.box(0, 0, 2700, 5000, 4000, 12), { tag: 'CL-01 Board' });
    const low = M.add(M.def('', { solids: [{ cyl: [0, 0, 1600, 250, 300, 24] }, { cyl: [0, 0, 1900, 4, 800, 8] }] }), { at: [2500, 2000, 0] });
    M.add(M.def('Đèn chùm', { group: false, solids: [{ cyl: [0, 0, 2000, 200, 300, 24] }] }), { at: [1000, 1000, 0] });
    x = [await plan(M), await planSymbols(M.tree([low]), M.fetch, { ceiling: true, items: 'as_given' }), await plan(M, { names: ['den chum'] })];
    check('1.10 ceiling: a lamp without a name that hangs low is reported, and drawn when it is given (items=as_given); names match without accents', x[0].skipped.low.length === 1 && x[1].instances.length === 1 && x[2].instances.length === 1, x.map(lamps).join(' | '));
    // the second review: holes cut for lamps, names that hold a ceiling, a lamp and a piece of furniture
    const holed = (Q, w, d, z, holes) => {
      const xs = [...new Set([0, w, ...holes.flatMap((h) => [h[0], h[2]])])].sort((a, b) => a - b), ys = [...new Set([0, d, ...holes.flatMap((h) => [h[1], h[3]])])].sort((a, b) => a - b), solids = [];
      for (let i = 0; i + 1 < xs.length; i++) for (let j = 0; j + 1 < ys.length; j++) if (!holes.some((h) => xs[i] >= h[0] && xs[i] < h[2] && ys[j] >= h[1] && ys[j] < h[3])) solids.push({ box: [xs[i], ys[j], z, xs[i + 1] - xs[i], ys[j + 1] - ys[j], 12] });
      return Q.def('', { solids });
    };
    M = new FakeModel();
    M.add(holed(M, 6000, 4000, 2700, [[600, 600, 1200, 1200], [4200, 1500, 5040, 2340]]), { tag: 'CL-01 Board' });
    M.add(M.box(0, 0, 0, 600, 600, 60), { at: [600, 600, 2695], tag: 'LT-01 Panel 600x600' });
    M.add(M.box(0, 0, 0, 840, 840, 250), { at: [4200, 1500, 2690], tag: 'EQ-01 Cassette' });
    M.add(M.box(0, 0, 3300, 6000, 4000, 150), { name: 'Sàn tầng 2' });
    x = await plan(M);
    check('1.10 ceiling: the hole cut for a panel or a cassette is no room without a ceiling', x.ceiling.levels.length === 1 && x.ceiling.entities.length === 1 && !x.notes.some((n) => /have no ceiling/.test(n)), heights(x));
    x = [];
    for (const gap of [3, 10, 25]) {
      M = new FakeModel();
      M.add(holed(M, 6000, 4000, 2700, [[1000 - gap, 1000 - gap, 3400 + gap, 1060 + gap]]), { tag: 'CL-01 Board' });
      M.add(M.box(0, 0, 0, 2400, 60, 50), { at: [1000, 1000, 2695], tag: 'LT-02 Linear 2400' });
      x.push((await plan(M)).ceiling.entities.length);
    }
    check('1.10 ceiling: the hole of a long lamp, cut a little wider, is not drawn a second time', x.every((n) => n === 1), x.join());
    // what a box of this name, size and height is taken for
    const kindOf = async (name, [w, d, h], z) => {
      const Q = new FakeModel();
      Q.add(Q.box(0, 0, 0, w, d, h), { at: [0, 0, z], name });
      Q.add(Q.box(0, 0, 2990, 200, 200, 5), { at: [9000, 0, 0], tag: 'CL-09 x' });
      const q = await plan(Q);
      return q.symbols[0]?.kind ?? (q.ceiling.levels.some((l) => l.height !== 2990) ? 'board' : q.skipped.furniture ? 'furniture' : 'none');
    };
    const wrong = [];
    for (const [size, z, names] of [
      [[2600, 1800, 12], 2600, { 'Dropped ceiling over dining table': 'board', 'Giật cấp trần trên giường': 'board', 'Hạ trần khu bàn ăn': 'board', 'Trần WC có đèn hắt': 'board', 'Gypsum ceiling with downlights': 'board', 'Light grey ceiling': 'board', 'Trần có miệng gió': 'board' }],
      [[5000, 4000, 12], 2700, { 'Trần phòng khách có led hắt': 'board', 'Light cove ceiling': 'board' }],
      [[600, 600, 100], 2600, { 'Ceiling lamp 600 white': 'light', 'Đèn ốp trần': 'light', 'Ceiling fan': 'fan', 'Ceiling mounted projector': 'projector', 'Máy lạnh âm trần': 'ac_unit', 'Light over dining table': 'light', 'Đèn tủ bếp': 'light', 'Cabinet light': 'light' }],
      [[1800, 400, 600], 2100, { 'Tủ sát trần': 'furniture', 'Tu bep sat tran': 'furniture', 'Ceiling height wardrobe': 'furniture', 'Light veneer wall cabinet': 'furniture', 'Light teak cabinet': 'furniture', 'Tủ bếp có led dây': 'furniture', 'Floor to ceiling cabinet': 'furniture' }],
    ]) for (const [name, want] of Object.entries(names)) { const got = await kindOf(name, size, z); if (got !== want) wrong.push(`${name}: ${got}, not ${want}`); }
    check('1.10 ceiling: what stands first in a name (last in English) says what a thing is: ceilings over furniture and with lamps in them, lamps on ceilings and furniture, cupboards up to the ceiling', !wrong.length, wrong.join(' | '));
    x = [];
    for (const name of ['Dây LED hắt trần', 'Hắt trần LED', 'Ray nam châm âm trần', 'Ceiling LED strip warm white', 'Cove light ceiling']) {
      M = new FakeModel();
      M.add(M.box(0, 0, 2700, 6000, 4000, 12), { tag: 'CL-01 Board' });
      M.add(M.def('', { solids: [{ box: [1420, 920, 2660, 3160, 12, 8] }, { box: [1420, 3068, 2660, 3160, 12, 8] }, { box: [1420, 920, 2660, 12, 2160, 8] }, { box: [4568, 920, 2660, 12, 2160, 8] }] }), { name });
      const q = await plan(M);
      if (!['light_strip', 'track_light'].includes(q.symbols[0]?.kind)) x.push(name);
    }
    check('1.10 ceiling: a loop of LED strip or a track with the ceiling in its name is told from a ceiling by its shape', !x.length, x.join(' | '));
    M = new FakeModel();
    ['吊灯 1', '筒灯 1', 'Đèn thả 1'].forEach((name, i) => M.add(M.box(0, 0, 0, 400 + 50 * i, 500, 300), { at: [3000 * i, 0, 2300], name }));
    x = [];
    for (const o of [{ names: ['吊灯'] }, { names: ['den tha'] }, { exclude_names: ['吊灯'] }, {}]) x.push((await plan(M, o)).instances.length);
    check('1.10 ceiling: names and exclude_names in Chinese', x.join() === '1,1,2,3', x.join());
    // equipment that hangs high: on the wall it is a piece of the plan and of the elevation
    M = new FakeModel();
    M.add(M.box(0, 0, 0, 900, 220, 290), { at: [0, 0, 2600], name: 'Máy lạnh treo tường', tag: 'EQ-01 Máy lạnh' });
    M.add(M.box(0, 0, 0, 840, 840, 250), { at: [3000, 1000, 2600], name: 'Cassette', tag: 'EQ-02 Cassette' });
    M.add(M.box(0, 0, 0, 1200, 20, 150), { at: [1000, 0, 2600], name: 'Miệng gió', tag: 'EQ-03 Miệng gió' });
    M.add(M.box(0, 0, 0, 1800, 600, 2000), { at: [1000, 0, 0], tag: 'JN-01 Tủ' });
    x = [await planSymbols(M.tree(), M.fetch, {}), await planSymbols(M.tree(), M.fetch, { look: 90, z_top: 2500 })].map((q) => q.symbols.map((s) => s.tag.slice(0, 5)).sort().join());
    check('1.10: an air conditioner on the wall is in the furniture plan, a cassette is not; an elevation shows what is on the wall', x[0] === 'EQ-01,JN-01' && x[1] === 'EQ-01,EQ-03,JN-01', x.join(' | '));
    x = [];
    for (const name of ['Vách tắm kính', 'Shower screen', 'Cabin tắm', 'Vách tấm gỗ', 'Tấm đứng ốp gỗ', 'Shower bench']) {
      M = new FakeModel();
      M.add(M.box(0, 0, 0, 900, 500, 700), { at: [100, 1000, 0], tag: 'FN-01 Tủ thấp' });
      M.add(M.box(0, 0, 0, 3000, 40, 2000), { at: [0, 500, 0], name, tag: 'SN-01 X' });
      x.push((await planSymbols(M.tree(), M.fetch, { look: 90, origin: [0, 0], z_top: 3000 })).instances.length);
    }
    check('1.10 elevation: one sees through a shower screen, not through a board or a shower bench', x.join() === '2,2,2,1,1,1', x.join());
    // elevations: names of blocks, labels, glass
    M = new FakeModel();
    M.add(M.box(0, 0, 0, 500, 500, 800), { name: 'Tủ T1' });
    x = await planSymbols(M.tree(), M.fetch, { labels: { TU_T1: 'Wardrobe' } });
    check('1.10 labels: a symbol whose own name ends in _T1 takes its label', x.symbols[0].name === 'WARDROBE', x.symbols.map((s) => s.name).join());
    M = new FakeModel();
    M.add(M.box(0, 0, 0, 2400, 620, 2400), { at: [0, 3000, 0] });
    M.add(M.box(0, 0, 0, 900, 500, 700), { at: [100, 1000, 0], name: 'Tủ thấp' });
    M.add(M.box(0, 0, 0, 3000, 10, 2600), { at: [0, 500, 0], name: 'Vách kính tắm' });
    x = await planSymbols(M.tree(), M.fetch, { look: 90, origin: [0, 0], z_top: 3000 });
    const cutName = x.symbols.find((s) => s.trimmed)?.name;
    const again = await planSymbols(M.tree(), M.fetch, { look: 90, origin: [0, 0], z_top: 3000, labels: { [cutName]: 'Tủ áo lớn' } });
    check('1.10 elevation: a glass screen hides nothing; the names of cut blocks keep to 31 characters, and a label for one is a label for the piece', x.symbols.length >= 2 && x.symbols.every((s) => s.name.length <= 31) && x.symbols.filter((s) => s.trimmed).length === 1 && again.symbols.some((s) => /^TU_AO_LON/.test(s.name)), JSON.stringify([x.symbols.map((s) => s.name), again.symbols.map((s) => s.name)]));
  }

  // the picture
  const pic = drawPreview(q, { fill: true, ground: true, max_size: 400 });
  const head = pic && [pic.png.subarray(1, 4).toString(), pic.png.readUInt32BE(16), pic.png.readUInt32BE(20)];
  check('1.10 preview: a PNG of the size asked for', !!pic && head[0] === 'PNG' && head[1] === pic.width && head[2] === pic.height && Math.max(pic.width, pic.height) <= 402, JSON.stringify(head));
  check('1.10 preview: nothing to draw gives no picture', drawPreview({ symbols: [], instances: [] }) === null);

  // the tool: a picture, meshes kept between calls, elevation
  const send = () => { const t = JSON.parse(JSON.stringify(N.tree())); t.model = 'Kept'; t.faces = 0; t.defs.forEach((d, i) => { delete d.b; d.ref = 7000 + i; d.k = `m${i}`; }); return t; };
  behaviours.set('plan_tree', [{ reply: send() }]);
  behaviours.set('plan_geometry', Array.from({ length: 40 }, () => ({ reply: (req) => ({ geo: Object.fromEntries(req.params.defs.map((ref) => [String(ref), N.geos[ref - 7000]])) }) })));
  received.length = 0;
  let r = await S.tool('plan_symbols', {});
  const first = received.filter((x) => x.cmd === 'plan_geometry').length;
  const image = r.content.find((c) => c.type === 'image');
  const asked = received.find((x) => x.cmd === 'plan_tree').params;
  check('1.10 tool: the answer holds a picture; the meshes are asked for together with the tree', first > 0 && image?.mimeType === 'image/png' && Buffer.from(image.data, 'base64').subarray(1, 4).toString() === 'PNG' && asked.mesh === true && asked.have === undefined, JSON.stringify(asked));
  const changed = send();
  changed.defs[table].k = 'other';
  received.length = 0;
  behaviours.set('plan_tree', [{ reply: send() }, { reply: changed }]);
  r = await S.tool('plan_symbols', { detail: 'outline', preview: false });
  const again = received.filter((x) => x.cmd === 'plan_geometry').length, have = received[0].params.have;
  received.length = 0;
  await S.tool('plan_symbols', { preview: false });
  const refs = received.filter((x) => x.cmd === 'plan_geometry').flatMap((x) => x.params.defs);
  check('1.10 tool: a second call reads no mesh again and says which ones it has; after a change only the changed definition is read', !r.isError && again === 0 && have?.includes(`${7000 + table}:m${table}`) && refs.join() === String(7000 + table), JSON.stringify([again, have, refs]));
  // the model changes between the two reads: refused, and what was read is not kept
  const moved = send();
  moved.defs[table].k = 'third';
  behaviours.set('plan_tree', [{ reply: moved }, { reply: moved }]);
  behaviours.set('plan_geometry', [{ reply: (req) => ({ geo: Object.fromEntries(req.params.defs.map((ref) => [String(ref), { ...N.geos[ref - 7000], k: 'fourth' }])) }) },
    ...Array.from({ length: 40 }, () => ({ reply: (req) => ({ geo: Object.fromEntries(req.params.defs.map((ref) => [String(ref), { ...N.geos[ref - 7000], k: 'third' }])) }) }))]);
  r = await S.tool('plan_symbols', { preview: false });
  const halfway = r.isError && /changed in SketchUp while/.test(r.txt);
  received.length = 0;
  r = await S.tool('plan_symbols', { preview: false });
  check('1.10 tool: a mesh that does not belong to the tree read before is refused and is read again on the next call', halfway && !r.isError && received.some((x) => x.cmd === 'plan_geometry' && x.params.defs.includes(7000 + table)), r.txt.slice(0, 300));
  // the bridge of 1.9.0 sends no "top": say that the walls outside groups are missing
  behaviours.set('plan_tree', [{ reply: { ...moved, loose_faces: 240 } }]);
  r = await S.tool('plan_symbols', { preview: false, building: true });
  check('1.10 tool: building=true with an older bridge says what is missing and how to update', !r.isError && /240 faces drawn outside any group/.test(r.txt) && /install_sketchup_bridge/.test(r.txt), r.txt.slice(0, 600));
  behaviours.set('plan_tree', [{ reply: send() }]);
  r = await S.tool('elevation_symbols', { look: 'north', preview: false });
  const ej = JSON.parse(r.txt);
  check('1.10 tool: elevation_symbols gives the pieces seen from the south, from the back to the front', !r.isError && ej.pieces === 6 && ej.symbols.every((s) => /_EN/.test(s.name)) && ej.instances.every((i) => Number.isFinite(i.depth)) && ej.cut_height === undefined, r.txt.slice(0, 300));
  // the ceiling through the tool
  const ct1 = JSON.parse(JSON.stringify(C.tree()));
  ct1.model = 'Ceiling'; ct1.faces = 0; ct1.defs.forEach((d, i) => { delete d.b; d.ref = 8000 + i; d.k = `c${i}`; });
  behaviours.set('plan_tree', [{ reply: ct1 }, { reply: ct1 }, { reply: ct1 }]);
  behaviours.set('plan_geometry', Array.from({ length: 40 }, () => ({ reply: (req) => ({ geo: Object.fromEntries(req.params.defs.map((ref) => [String(ref), C.geos[ref - 8000]])) }) })));
  r = await S.tool('plan_symbols', { ceiling: true, preview: false, language: 'vi' });
  const cj = r.isError ? null : JSON.parse(r.txt);
  check('1.10 tool: plan_symbols ceiling=true gives the lamps, the lines and the heights of the ceiling', cj?.pieces === 13 && cj.ceiling.levels.map((l) => l.height).join() === '2700,2850' && cj.symbols.every((s) => s.kind), r.txt.slice(0, 500));
  const cfile = path.join(appdata, 'plan', 'ceiling.json');
  r = await S.tool('plan_symbols', { ceiling: true, preview: false, json_path: cfile, building: true });
  const cf = fs.existsSync(cfile) ? JSON.parse(fs.readFileSync(cfile, 'utf8')) : {};
  check('1.10 tool: the JSON file for AutoCAD MCP holds the ceiling and the building', cf.ceiling?.entities.length === 5 && cf.ceiling.level_layer === 'A-ANNO-SYMB' && cf.building?.entities.length > 0, r.txt.slice(0, 300));
  r = await S.tool('plan_symbols', { ceiling: true, list_only: true });
  check('1.10 tool: ceiling=true with list_only lists the lamps without drawing', !r.isError && !JSON.parse(r.txt).ceiling && /Downlight/i.test(r.txt), r.txt.slice(0, 300));
  behaviours.delete('plan_geometry');
}

// 31c (1.10.0): two takeoffs compared
{
  const T1 = { tags: [mt('FL-01 Oak floor', { count: 1, plan_area_m2: 24 }), mt('SK-01 Skirting', { count: 1, length_m: 18 }), mt('FN-01 Sofa', { count: 2 }), mt('FN-02 Chair', { count: 4 }), mt('LT-01 Downlight 7W', { count: 8 }), mt('WL-01 Paint; "matt", white', { count: 1, wall_area_m2: 40, sheet_area_m2: 40 })], untagged: [],
    rooms: [{ ...mt('FL-01 Oak floor', { plan_area_m2: 14 }), room: 'Living room' }, { ...mt('FL-01 Oak floor', { plan_area_m2: 10 }), room: 'Bedroom' }, { ...mt('FN-01 Sofa', { count: 2 }), room: 'Living room' }, { ...mt('SK-01 Skirting', { length_m: 18 }), room: '' }], hidden: [], excluded: {}, selection_only: false };
  const T2 = { ...T1, tags: [mt('FL-01 Oak floor', { count: 1, plan_area_m2: 26.5 }), mt('SK-01 Skirting', { count: 1, length_m: 18 }), mt('FN-01 Sofa', { count: 2 }), mt('FN-03 Bench', { count: 1 }), mt('LT-01 Downlight 9W', { count: 6 }), mt('WL-01 Paint; "matt", white', { count: 1, wall_area_m2: 40, sheet_area_m2: 40 })],
    rooms: [{ ...mt('FL-01 Oak floor', { plan_area_m2: 16.5 }), room: 'Living room' }, { ...mt('FL-01 Oak floor', { plan_area_m2: 10 }), room: 'Bedroom' }, { ...mt('FN-01 Sofa', { count: 1 }), room: 'Living room' }, { ...mt('FN-01 Sofa', { count: 1 }), room: 'Bedroom' }, { ...mt('SK-01 Skirting', { length_m: 18 }), room: '' }] };
  const dir = path.join(appdata, 'compare');
  const a = path.join(dir, 'a.csv'), b = path.join(dir, 'b.csv');
  behaviours.set('measure_tags', [{ reply: T1 }]);
  let r = await S.tool('interior_takeoff', { by_room: true, csv_path: a, csv_format: 'semicolon', language: 'vi' });
  behaviours.set('measure_tags', [{ reply: T2 }]);
  r = await S.tool('interior_takeoff', { by_room: true, csv_path: b, compare_with: a });
  const c = r.isError ? {} : JSON.parse(r.txt).compared_with;
  const ch = (t) => c.changes?.find((x) => x.tag === t);
  check('1.10 compare: added, removed, increased, decreased, moved to another room and unchanged lines (the earlier file in Vietnamese with ";", the new one in English)',
    JSON.stringify(c.summary) === JSON.stringify({ increased: 1, decreased: 1, added: 1, removed: 1, unchanged: 2, moved: 1 })
    && JSON.stringify([ch('FL-01 Oak floor').before, ch('FL-01 Oak floor').after, ch('FL-01 Oak floor').difference, ch('FL-01 Oak floor').percent]) === '[24,26.5,2.5,10.4]' && ch('FN-02 Chair').status === 'removed' && ch('FN-03 Bench').status === 'added', r.txt.slice(0, 900));
  check('1.10 compare: a new description under the same number is the same line, with the name it had', ch('LT-01 Downlight 9W')?.was_tag === 'LT-01 Downlight 7W' && ch('LT-01 Downlight 9W').difference === -2, JSON.stringify(ch('LT-01 Downlight 9W')));
  check('1.10 compare: per room what changed there', JSON.stringify(ch('FL-01 Oak floor').by_room) === '{"Living room":{"before":14,"after":16.5,"difference":2.5}}' && ch('FN-01 Sofa').status === 'moved' && ch('FN-01 Sofa').by_room.Bedroom.after === 1, JSON.stringify(c.changes));
  const t = parseCsv(fs.readFileSync(b, 'utf8')).rows;
  check('1.10 compare csv: previous, difference and % next to the total, the lines that are gone at the end, every line as wide as the header',
    t[0].slice(3, 10).join() === 'Unit,Total,Previous,Difference,Change (%),Bedroom,Living room' && t.find((x) => x[0] === 'FL-01').slice(4, 8).join() === '26.5,24,2.5,10.4' && t.some((x) => x[1] === 'FN-02 Chair' && x[4] === '0' && x[5] === '4' && x[6] === '-4' && x.at(-1) === 'No longer in the model.')
    && t.filter((x) => x.length > 1).every((x) => x.length === t[0].length), t.map((x) => x.join('|')).join(' / ').slice(0, 900));
  // the compared file can be compared with again: its extra columns are not rooms
  behaviours.set('measure_tags', [{ reply: T2 }]);
  r = await S.tool('interior_takeoff', { by_room: true, compare_with: b });
  const same = r.isError ? {} : JSON.parse(r.txt).compared_with;
  check('1.10 compare: with the file just written nothing has changed, but the line that was gone', JSON.stringify(same.summary) === JSON.stringify({ increased: 0, decreased: 0, added: 0, removed: 0, unchanged: 6 }), r.txt.slice(0, 700));
  behaviours.set('measure_tags', [{ reply: T2 }]);
  r = await S.tool('interior_takeoff', { compare_with: a, rules: 'vn' });
  check('1.10 compare: other rules than the earlier takeoff are reported', !r.isError && JSON.parse(r.txt).warnings.some((w) => /earlier takeoff was measured with min_deduction_m2=0, decimals=2/.test(w)), r.isError ? r.txt : JSON.stringify(JSON.parse(r.txt).warnings));
  received.length = 0;
  r = await S.tool('interior_takeoff', { compare_with: path.join(dir, 'none.csv') });
  const r2 = await S.tool('interior_takeoff', { compare_with: 'a.csv' });
  fs.writeFileSync(path.join(dir, 'other.csv'), 'Name,Price\r\nx,1\r\n');
  const r3 = await S.tool('interior_takeoff', { compare_with: path.join(dir, 'other.csv') });
  check('1.10 compare: a missing file, a relative path and a file that is no takeoff are refused before anything is measured', r.isError && /no such file/.test(r.txt) && r2.isError && /absolute path/.test(r2.txt) && r3.isError && /header of a takeoff table/.test(r3.txt) && !received.some((x) => x.cmd === 'measure_tags'), [r.txt, r2.txt, r3.txt].join(' | '));
  const line = (o) => ({ code: null, tag: 'x', category: null, unit: 'm2', quantity: 1, by_room: null, ...o });
  const two = compareBoq([line({ code: 'FL-01', tag: 'FL-01 A' }), line({ code: 'FL-01', tag: 'FL-01 B' })], [line({ code: 'FL-01', tag: 'FL-01 C' })]);
  check('1.10 compare: a number used by two lines is no match; a line measured in another unit is reported as such', two.summary.added === 1 && two.summary.removed === 2
    && compareBoq([line({ unit: 'm' })], [line({})]).summary.unit_changed === 1, JSON.stringify(two));
  // what the review of 1.10 found: files saved again by Excel, names that look like headers, settings
  const H = 'Code,Tag,Category,Quantity,Unit,Measured as,Workings', now = { tags: [mt('FL-01 Oak floor', { count: 1, plan_area_m2: 1234 })], untagged: [], rooms: [], hidden: [], excluded: {}, selection_only: false };
  const against = async (text, reply = now, args = {}) => {
    const f = path.join(dir, 'x.csv');
    fs.writeFileSync(f, text);
    behaviours.set('measure_tags', [{ reply }]);
    const q = await S.tool('interior_takeoff', { compare_with: f, ...args });
    return q.isError ? { error: q.txt } : JSON.parse(q.txt);
  };
  const numbers = [];
  for (const [text, want] of [[`${H}\nFL-01,FL-01 Oak floor,x,"1,234",m²,floor/ceiling area,`, 1234], [`${H}\nFL-01,FL-01 Oak floor,x,"1,234.50",m2,floor/ceiling area,`, 1234.5], [`${H.replace(/,/g, ';')}\nFL-01;FL-01 Oak floor;x;1.234;m²;floor/ceiling area;`, 1234],
    [`${H.replace(/,/g, ';')}\nFL-01;FL-01 Oak floor;x;1.234,5;sq.m;floor/ceiling area;`, 1234.5], [`${H}\nFL-01,FL-01 Oak floor,x,"24,35",m²,floor/ceiling area,`, 24.35]]) {
    const { compared_with: q } = await against(text);
    numbers.push((q.changes[0]?.before ?? 1234) === want && !q.summary.unit_changed);
  }
  check('1.10 compare: thousands and decimals as Excel writes them, for either separator; "m2" and "sq.m" are no other unit', numbers.every(Boolean), numbers.join());
  const typed = await against(`${H.replace(/,/g, ';')}\nFL-01;FL-01 Oak floor;x;12.5;m²;floor/ceiling area;\nWL-01;WL-01 Paint;x;1.234,5;m²;wall area;`);
  check('1.10 compare: "12.5" typed into a table with decimal commas is reported, not read as 125', typed.compared_with.changes.find((c) => c.code === 'FL-01')?.status === 'unreadable', JSON.stringify(typed.compared_with.changes));
  let odd = await against(`${H}\nFL-01,FL-01 Oak floor,x,12 m2,m²,floor/ceiling area,`);
  check('1.10 compare: a quantity that is no number is reported, not taken for 0', odd.compared_with.changes[0].status === 'unreadable' && odd.warnings.some((w) => /Not a number in the earlier file.*FL-01 Oak floor: "12 m2"/.test(w)), JSON.stringify(odd.compared_with));
  const rm = ['+3.600 / Bedroom', 'Difference', 'Measured as', 'Total'];
  const T3 = { tags: [mt('Walls', { count: 1 }), mt('WALLS', { count: 3 }), mt('FN-01 Bed', { count: 4 })], untagged: [], hidden: [], excluded: {}, selection_only: false, rooms: rm.map((room) => ({ ...mt('FN-01 Bed', { count: 1 }), room })) };
  const d = path.join(dir, 'd.csv');
  behaviours.set('measure_tags', [{ reply: T3 }]);
  r = await S.tool('interior_takeoff', { by_room: true, csv_path: d, include_hidden: true, measures: { 'FN-01': 'count', Walls: 'count', WALLS: 'count' } });
  odd = await against(fs.readFileSync(d, 'utf8'), T3, { by_room: true, measures: { 'FN-01': 'count', Walls: 'count', WALLS: 'count' } });
  check('1.10 compare: rooms called "+3.600 / ...", "Difference", "Measured as" or "Total" and tags that differ in capitals only are found again', odd.compared_with?.summary.unchanged === 3 && !odd.compared_with.changes.length, JSON.stringify(odd.compared_with ?? odd).slice(0, 700));
  check('1.10 compare: hidden objects measured then and not now are reported', odd.warnings.some((w) => /was measured with include_hidden=true:/.test(w)), JSON.stringify(odd.warnings));
  const set = { surfaces: 'real', min_deduction_m2: 0, decimals: 2, selection_only: false, include_hidden: false, thin_ratio: 0.5, max_thickness_mm: 600, measures: '' };
  check('1.10 compare: the mark in the table names what is not at its default', settingsMark(set) === '[surfaces=real min_deduction_m2=0 decimals=2]' && settingsMark({ ...set, measures: 'JN:elevation_area, LT-05:length' }) === '[surfaces=real min_deduction_m2=0 decimals=2 measures=JN%3Aelevation_area%2C%20LT-05%3Alength]'
    && settingsChanged({ surfaces: 'real', decimals: '2', measures: '' }, set).length === 0, settingsMark({ ...set, measures: 'JN:elevation_area, LT-05:length' }));
  // rooms of one name in two places
  behaviours.set('measure_tags', [{ reply: { ...T1, split_rooms: [{ name: 'Bedroom', rooms: [{ room: 'Bedroom', id: 11 }, { room: 'Bedroom (2)', id: 12 }] }] } }]);
  r = await S.tool('interior_takeoff', { by_room: true });
  check('1.10 takeoff: rooms of one name kept apart are named with their ids', !r.isError && JSON.parse(r.txt).warnings.some((w) => /"Bedroom" \(id 11\), "Bedroom \(2\)" \(id 12\)/.test(w)), r.txt.slice(0, 400));
}

// 31b (1.10.0): the findings of the review before the release
{
  const box = (M, name, w, d, h) => M.def(name, { group: !name, solids: [{ box: [0, 0, 0, w, d, h] }] });
  const count = (M) => findItems(M.tree(), {}).items.length;
  const storey = (tag) => { const M = new FakeModel(); M.roots = [M.kid(box(M, '', 2000, 1600, 500), { tag }), M.kid(box(M, '', 1800, 400, 450), { at: [4000, 0, 0], tag }), M.kid(box(M, '', 500, 500, 800), { at: [8000, 0, 0], tag })]; return count(M); };
  check('1.10 review: a low bed and a bench on the tag of a storey ("Ground Floor", "Tầng 1 - Sàn 1") are pieces', storey('Ground Floor') === 3 && storey('Tầng 1 - Sàn 1') === 3, [storey('Ground Floor'), storey('Tầng 1 - Sàn 1')].join());
  const slab = new FakeModel();
  slab.roots = [slab.kid(box(slab, '', 5000, 4000, 300), { tag: 'Tầng 1 - Sàn 1' }), slab.kid(box(slab, '', 3000, 2000, 100), { at: [9000, 0, 0], tag: 'Floors' })];
  check('1.10 review: a slab on such a tag is still a floor', count(slab) === 0, String(count(slab)));
  const block = (name) => { const M = new FakeModel(); const c = box(M, '', 500, 500, 800), t = box(M, '', 1400, 700, 750); M.roots = [M.kid(M.def('', { kids: [0, 1, 2, 3].flatMap((i) => [M.kid(c, { at: [i * 3000, 2000, 0] }), M.kid(t, { at: [i * 3000, 0, 0] })]) }), { name })]; return count(M); };
  check('1.10 review: a storey group called FL1, GL 1, CO1, EX1 or PA-1 is opened', ['FL1', 'FL-01', 'GL 1', 'CO1', 'EX1', 'PA-1'].every((n) => block(n) === 8), ['FL1', 'FL-01', 'GL 1', 'CO1', 'EX1', 'PA-1'].map(block).join());
  const col = new FakeModel();
  col.roots = [col.kid(col.def('', { kids: [col.kid(box(col, '', 400, 400, 3000))] }), { name: 'EX-01 Cột C1' })];
  check('1.10 review: "EX-01 Cột C1" is still a column', count(col) === 0);

  const two = new FakeModel();
  const c1 = chair(two, ''), c2 = two.def('', { solids: [{ box: [0, 0, 0, 600, 600, 450] }, { box: [0, 540, 450, 600, 60, 450] }] }), c3 = two.def('', { solids: [{ box: [0, 0, 0, 600, 600, 450] }, { box: [0, 300, 450, 600, 80, 450] }] });
  two.roots = [two.kid(c2), two.kid(c2, { at: [2000, 0, 0] }), two.kid(c3, { at: [4000, 0, 0] }), two.kid(c1, { at: [6000, 0, 0], name: 'Ghế ăn' })];
  const plainQ = await planSymbols(two.tree(), two.fetch, {});
  const [n1, n2] = plainQ.symbols.filter((s) => !s.label).map((s) => s.name);
  const named = await planSymbols(two.tree(), two.fetch, { labels: { [n1]: 'Meeting chair', [n2]: 'Arm chair', GHE_AN: 'Dining chair', 999999: 'x' } });
  const byLabel = Object.fromEntries(named.symbols.map((s) => [s.label, [s.name, s.count]]));
  check('1.10 review: labels by symbol name go to the symbol that had the name, also a symbol that has a name; a label that fits nothing is told',
    n2 === `${n1}_2` && JSON.stringify(byLabel['Meeting chair']) === '["MEETING_CHAIR",2]' && JSON.stringify(byLabel['Arm chair']) === '["ARM_CHAIR",1]' && JSON.stringify(byLabel['Dining chair']) === '["DINING_CHAIR",1]'
    && named.notes.some((x) => /labels not used.*999999/.test(x)), JSON.stringify([n1, n2, byLabel, named.notes]));

  const look = new FakeModel();
  const legs = [[0, 0], [1150, 0], [0, 550], [1150, 550]].map(([x, y]) => ({ box: [x, y, 0, 50, 50, 720] }));
  const tableDef = look.def('', { solids: [{ box: [0, 0, 720, 1200, 600, 30] }, ...legs] });
  look.roots = [look.kid(box(look, '', 1200, 600, 750), { name: 'Tủ hồ sơ' }), look.kid(tableDef, { at: [3000, 0, 0] }), look.kid(tableDef, { at: [6000, 0, 0] })];
  let v = await planSymbols(look.tree(), look.fetch, {});
  check('1.10 review: a table is not drawn as the cabinet of the same size', v.symbols.length === 2 && v.symbols.find((s) => s.label === 'Tủ hồ sơ')?.count === 1 && v.unnamed[0]?.count === 2, JSON.stringify(v.symbols.map((s) => [s.name, s.count])));

  check('1.10 review: the code of a tag decides (curtain, door, wall), "Cửa kính" is a door, "Cửa hàng" is none',
    [buildingKind('', 'CU-01 Rèm cửa sổ', 'CU'), buildingKind('', 'DR-02 Cửa đi nhôm kính', 'DR'), buildingKind('', 'WL-02 Ốp cột gỗ', 'WL'), buildingKind('Cửa kính cường lực'), buildingKind('Cửa hàng'), buildingKind('Cửa sổ S1'), buildingKind('', '4. VÁCH KÍNH BAO'), buildingKind('Rèm cửa')].join() === 'curtain,door,wall,door,,glass,glass,curtain',
    [buildingKind('', 'CU-01 Rèm cửa sổ', 'CU'), buildingKind('', 'DR-02 Cửa đi nhôm kính', 'DR'), buildingKind('', 'WL-02 Ốp cột gỗ', 'WL'), buildingKind('Cửa kính cường lực'), buildingKind('Cửa hàng'), buildingKind('Cửa sổ S1'), buildingKind('', '4. VÁCH KÍNH BAO'), buildingKind('Rèm cửa')].join());

  const W = new FakeModel();
  const wl = W.def('', { solids: [{ box: [0, 0, 0, 6000, 200, 2800] }] });
  const doors = W.def('', { kids: [W.kid(box(W, '', 900, 40, 2150), { at: [1000, 500, 0] }), W.kid(box(W, '', 800, 40, 2150), { at: [3000, 500, 0] })] });
  W.roots = [W.kid(wl, { rot: 0.1, tag: 'WL-01 Sơn' }), W.kid(wl, { at: [24000, 0, 0], tag: 'WL-01 Sơn' }), W.kid(box(W, 'Ghế', 500, 500, 850), { at: [0, 3000, 0] }), W.kid(box(W, 'Tủ lạnh', 700, 700, 1800), { at: [2000, 3000, 0] }), W.kid(doors, { name: 'Doors', tag: 'DR-01 Cửa' })];
  v = await planSymbols(W.tree(), W.fetch, { building: true, names: ['Ghế'] });
  const wl2 = v.building.entities.filter((e) => e.kind === 'wall');
  check('1.10 review: a wall 0.1 degree off does not move the next one; with names= the fridge is no wall; each door has its own id',
    v.instances.length === 1 && wl2.length === 2 && wl2.some((e) => e.closed && JSON.stringify(e.points.map((p) => p.join()).sort()) === '["24000,0","24000,200","30000,0","30000,200"]') && new Set(v.building.openings.map((d) => d.id)).size === 2, JSON.stringify([wl2.map((e) => e.points), v.building.openings]));
  for (const deg of [10, 45]) {
    const D = new FakeModel(), i = box(D, '', 900, 40, 2150), p = D.geos[i].p, c = Math.cos((deg * Math.PI) / 180), s = Math.sin((deg * Math.PI) / 180);
    const b = [Infinity, Infinity, 0, -Infinity, -Infinity, 2150];
    for (let q = 0; q < p.length; q += 3) {
      [p[q], p[q + 1]] = [p[q] * c - p[q + 1] * s, p[q] * s + p[q + 1] * c];
      b[0] = Math.min(b[0], p[q]); b[1] = Math.min(b[1], p[q + 1]); b[3] = Math.max(b[3], p[q]); b[4] = Math.max(b[4], p[q + 1]);
    }
    D.defs[i].b = D.defs[i].ob = b;
    D.roots = [D.kid(i, { tag: 'DR-01 Cửa' })];
    v = await planSymbols(D.tree(), D.fetch, { building: true });
    check(`1.10 review: a door drawn in place at ${deg} degrees is 900 x 40 at that angle`, v.building.openings.length === 1 && v.building.openings[0].width === 900 && v.building.openings[0].thickness === 40 && v.building.openings[0].rotation === deg, JSON.stringify(v.building.openings));
  }
  check('1.10 review: "Ghế sofa" is a sofa, "Tủ đầu giường" a cabinet, "Đèn bàn" and "Table lamp" lamps, a door leaf no plant',
    [kindOfName('Ghế sofa'), kindOfName('Tủ đầu giường'), kindOfName('Đèn bàn'), kindOfName('Table lamp'), kindOfName('Door leaf')].join() === 'sofa,cabinet,lamp,lamp,', [kindOfName('Ghế sofa'), kindOfName('Tủ đầu giường'), kindOfName('Đèn bàn'), kindOfName('Table lamp'), kindOfName('Door leaf')].join());
}

// 32 (1.10.0): server.json is checked in CI
{
  const good = JSON.parse(fs.readFileSync(path.join(ROOT, '..', 'server.json'), 'utf8'));
  const copy = (f) => { const c = JSON.parse(JSON.stringify(good)); f(c); return c; };
  check('1.10 server.json: the file of the repository is accepted', checkServerJson(good, PKG_VERSION).length === 0, checkServerJson(good, PKG_VERSION).join('; '));
  check('1.10 server.json: a description of 101 characters, a package of another version, a bad checksum and a version ahead of package.json are refused',
    checkServerJson(copy((c) => { c.description = 'x'.repeat(101); })).length === 1 && checkServerJson(copy((c) => { c.packages[0].version = '1.0.0'; })).length === 1
    && checkServerJson(copy((c) => { c.packages[0].fileSha256 = 'abc'; })).length === 1 && checkServerJson(good, '1.0.0').length === 1);
}

// 4: closed port -> cannot-connect message (no "may have already run" warning)
const closed = net.createServer();
await new Promise((res) => closed.listen(0, '127.0.0.1', res));
const CLOSED_PORT = closed.address().port;
await new Promise((res) => closed.close(res));
const S2 = startServer({ SKETCHUP_MCP_PORT: String(CLOSED_PORT), SKETCHUP_MCP_TIMEOUT: '1' });
await S2.init();
r = await S2.tool('create_box', { width: 1, depth: 1, height: 1 });
check('closed port -> "Cannot connect to SketchUp" + install_sketchup_bridge, no "MAY HAVE ALREADY RUN"', r.isError && r.txt.includes('Cannot connect to SketchUp') && r.txt.includes('install_sketchup_bridge') && !r.txt.includes('MAY HAVE ALREADY RUN'), r.txt);
S2.child.kill();

// 15: version check at build time
const ok = (() => { try { checkVersions('1.2.0', '1.2.0', "VERSION      = '1.2.0'", "ext.version     = '1.2.0'"); return true; } catch { return false; } })();
const bad = ['1.1.0', null].map((v) => {
  try { checkVersions('1.2.0', '1.2.0', v ? `VERSION = '${v}'` : 'no version', "ext.version = '1.2.0'"); return false; } catch { return true; }
});
check('checkVersions: matching -> ok; mismatched/missing -> error', ok && bad.every(Boolean));

S.child.kill();
fake.close();
fs.rmSync(appdata, { recursive: true, force: true });
console.log(`\n${passed} PASS, ${failed} FAIL`);
process.exit(failed ? 1 : 0);
