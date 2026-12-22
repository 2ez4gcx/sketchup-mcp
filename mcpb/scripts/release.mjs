// Creates the release folder ../release/SketchUpMCP_v<version>/ plus a .zip with the same name.
// Takes files only from dist/ (build output) and release-docs/en, release-docs/vi - never from the project root.
//   npm run release   (= build + unit-test + release)
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { zipSync } from 'fflate';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const DOCS_EN = path.join(ROOT, 'release-docs', 'en');
const DOCS_VI = path.join(ROOT, 'release-docs', 'vi');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const v = pkg.version;
const NAME = `SketchUpMCP_v${v}`;
const OUT_ROOT = path.join(ROOT, '..', 'release');
const OUT = path.join(OUT_ROOT, NAME);
const DIR_EXT = '01_CLAUDE_EXTENSION';
const DIR_RBZ = '02_SKETCHUP_PLUGIN_BACKUP';
const DIR_VI = 'vi';
const d0 = new Date();
const today = `${d0.getFullYear()}-${String(d0.getMonth() + 1).padStart(2, '0')}-${String(d0.getDate()).padStart(2, '0')}`;

const mcpb = path.join(DIST, `${pkg.name}-${v}.mcpb`);
const rbz = path.join(DIST, `su_mcp-${v}.rbz`);
const notices = path.join(DIST, 'THIRD_PARTY_NOTICES.txt');
for (const f of [mcpb, rbz, notices]) if (!fs.existsSync(f)) throw new Error(`Missing ${f} - run "npm run build" first.`);

const guideEn = path.join(DOCS_EN, 'GUIDE.html');
const promptsEn = path.join(DOCS_EN, 'SAMPLE_PROMPTS.txt');
const guideVi = path.join(DOCS_VI, 'HUONG_DAN_SU_DUNG.html');
const promptsVi = path.join(DOCS_VI, 'CAU_LENH_MAU.txt');
for (const f of [guideEn, promptsEn, guideVi, promptsVi]) if (!fs.existsSync(f)) throw new Error(`Missing release document ${f}.`);

fs.rmSync(OUT, { recursive: true, force: true });
for (const d of [DIR_EXT, DIR_RBZ, DIR_VI]) fs.mkdirSync(path.join(OUT, d), { recursive: true });
fs.copyFileSync(mcpb, path.join(OUT, DIR_EXT, path.basename(mcpb)));
fs.copyFileSync(rbz, path.join(OUT, DIR_RBZ, 'su_mcp.rbz'));
// Plain-text docs get Windows line endings (CRLF) whatever the checkout uses, so builds are identical.
const copyText = (src, dest) => fs.writeFileSync(dest, fs.readFileSync(src, 'utf8').replace(/\r?\n/g, '\r\n'));
copyText(promptsEn, path.join(OUT, 'SAMPLE_PROMPTS_EN.txt'));
copyText(promptsVi, path.join(OUT, DIR_VI, 'CAU_LENH_MAU.txt'));
fs.copyFileSync(notices, path.join(OUT, 'THIRD_PARTY_NOTICES.txt'));
fs.copyFileSync(path.join(ROOT, '..', 'LICENSE'), path.join(OUT, 'LICENSE.txt'));

// Guides: fill in __VERSION__ / __DATE__, write the .html, then print it to .pdf.
const writeGuide = (src, rel) => {
  const html = fs.readFileSync(src, 'utf8').replaceAll('__VERSION__', v).replaceAll('__DATE__', today);
  const out = path.join(OUT, rel);
  fs.writeFileSync(out, html);
  return out;
};
const guides = [
  writeGuide(guideEn, 'GUIDE_EN.html'),
  writeGuide(guideVi, `${DIR_VI}/HUONG_DAN_SU_DUNG.html`),
];

// PDF via Microsoft Edge (built into Windows 10/11); skipped if Edge is not installed.
const edge = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe']
  .find((p) => fs.existsSync(p));
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function printPdf(htmlOut) {
  const pdf = htmlOut.replace(/\.html$/i, '.pdf');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sumcp-edge-'));
  try {
    execFileSync(edge, ['--headless=new', '--disable-gpu', '--no-pdf-header-footer', `--user-data-dir=${profile}`,
      `--print-to-pdf=${pdf}`, pathToFileURL(htmlOut).href], { stdio: 'ignore', timeout: 120_000 });
    // Edge exits before its background process has finished writing the PDF: wait until the file
    // exists and its size is stable (at most 60 s).
    let last = -1;
    for (let i = 0; i < 120; i++) {
      const size = fs.existsSync(pdf) ? fs.statSync(pdf).size : -1;
      if (size > 0 && size === last) break;
      last = size;
      sleep(500);
    }
  } catch (e) {
    console.warn(`Could not create the PDF ${path.basename(pdf)}: ${e.message}`);
  } finally {
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      // Edge may still hold files in the temporary profile; ignore.
    }
  }
  if (!fs.existsSync(pdf)) console.warn(`Warning: ${path.relative(OUT, pdf)} is missing (the .html version is still there).`);
}
if (edge) for (const g of guides) printPdf(g);
else console.warn('Microsoft Edge not found - skipping the PDF versions.');

fs.writeFileSync(path.join(OUT, 'CHANGELOG.txt'), [
  `SketchUp MCP ${v}  (${today})`,
  `  - Claude Desktop extension : ${DIR_EXT}/${path.basename(mcpb)}`,
  `  - SketchUp plugin          : SU MCP Bridge ${v} (install from the chat: "Install SU MCP Bridge in SketchUp";`,
  `                               backup: ${DIR_RBZ}/su_mcp.rbz)`,
  '  - User guide               : GUIDE_EN.html / GUIDE_EN.pdf, sample prompts: SAMPLE_PROMPTS_EN.txt',
  `  - Vietnamese (Tieng Viet)  : ${DIR_VI}/HUONG_DAN_SU_DUNG.html / .pdf, ${DIR_VI}/CAU_LENH_MAU.txt`,
  '',
  'UPDATE RULE: always update BOTH parts - install the new .mcpb file, then type "Install SU MCP Bridge in SketchUp",',
  'then fully quit and reopen SketchUp. "Ping SketchUp" shows the version of both parts and warns if the plugin is outdated.',
  '',
  '1.10.0',
  '  - plan_symbols: a picture of the result in the chat; names for the pieces that have none, guessed from the names',
  '    inside them or from their shape and marked as guesses (CHAIR_600X600X900), and labels to name them yourself without',
  '    changing the model; pieces whose lines differ by a few mm share a symbol (similar); within = one room; a piece left',
  '    in loose parts is put together; floor tiles, glass panes and trims are no longer taken for furniture.',
  '  - plan_symbols building=true: the walls, columns, doors, glass and stairs cut at the plan height, as closed polylines',
  '    on CAD layers, and the list of the doors (position, width, leaf, rotation).',
  '  - plan_symbols ceiling=true: the reflected ceiling plan - lights, air grilles, sprinklers and detectors as blocks with',
  '    their numbers, the outlines and steps of the ceiling, and the height of each part of it.',
  '  - New tool elevation_symbols: the same pieces seen from one side, for interior elevations, without the lines hidden',
  '    by the pieces in front.',
  '  - interior_takeoff compare_with: what changed since an earlier takeoff (its CSV file) - lines added, removed, larger or',
  '    smaller, per line and per room, also in the new CSV.',
  '  - Quantities: a curved, segmented or L-shaped wall drawn as one solid is measured by its sides (it was half of its',
  '    faces, or not measured); rooms of one name in different places are kept apart instead of added together.',
  '  - Large models are read about 8 times faster (a model of 860,000 faces: 24 s instead of 200 s), and a second call on',
  '    an unchanged model does not read it again.',
  '  - New tool export_web_walk: the model as a web page the visitor walks through in first person, on a computer or a',
  '    phone: glTF with the textures, the scenes as views, doors that open, collision with walls and furniture. Optional:',
  '    soft shadows and bounced light baked with Blender (bake=true).',
  '  - 40 tools in total.',
  '',
  '1.9.0',
  '  - New tool plan_symbols: the furniture of the model as 2D plan symbols for a CAD drawing - one block per kind of',
  '    piece and one insert per piece (point, rotation, mirrored or not), written as a DXF (BLOCK + INSERT) or as JSON',
  '    for AutoCAD MCP. A symbol is the real top view: the outline, the edges seen from above, and the cut lines of',
  '    pieces higher than the plan cut. It only reads the model and needs no tags or names: it also works on models',
  '    other people built (a chair made of groups named after materials is one piece; copies that are no longer one',
  '    definition share a symbol, also turned or mirrored). Pieces without a name are listed. list_only shows what',
  '    was found before any mesh is read.',
  '  - Bundled libraries updated to their patched versions (zod 4.6.7, MCP SDK 1.32.2, fflate 0.8.4).',
  '  - 38 tools in total.',
  '',
  '1.8.0',
  '  - New tool furnish_room: a whole room furnished in one step, for people who are not designers. Give the kind of',
  '    room (living, dining, kitchen, bedroom, master bedroom, bathroom, study), its 4 corners and its door and windows;',
  '    the furniture is chosen, sized and placed by layout rules (the bed head on a wall without a door, the sofa facing',
  '    the TV, 1000 mm kept free in front of each door, nothing tall in front of a window, passages in front of',
  '    wardrobes and kitchen units, curtains at the windows). It first returns the plan with its assumptions and what',
  '    could not be placed (dry_run). Five styles set the colours: modern_warm, scandinavian, japandi, luxury_dark,',
  '    indochine.',
  '  - insert_furniture: 18 new pieces - bed, nightstand, wardrobe, dining table and chair, bar stool, kitchen units',
  '    (worktop, sink, hob, wall units, hood, fridge), kitchen island, TV unit, rug, floor lamp, pendant lamp, toilet,',
  '    vanity with basin and mirror, shower enclosure, desk, curtain, wall art. 23 in all.',
  '  - Every piece of a furnished room gets a standard tag and the room name, so the bill of quantities counts it by room.',
  '  - 37 tools in total.',
  '',
  '1.7.0',
  '  - Access token: the bridge writes a token at start (Plugins/su_mcp/token_<port>.txt, readable by your user only)',
  '    and runs only the commands that carry it, so other accounts on the same computer cannot drive SketchUp. The',
  '    server reads it by itself. IMPORTANT: a bridge 1.7 needs a server 1.7 - update both parts. The check can be',
  '    turned off in SketchUp: Extensions > SU MCP Bridge > Require access token.',
  '  - run_ruby can be turned off: in the extension settings (Allow run_ruby; the tool disappears), and in SketchUp',
  '    (Extensions > SU MCP Bridge > Allow Ruby code), for example when you open models from people you do not know.',
  '  - Fixes after an independent audit of 1.6.0. Wrong quantities fixed: a bulkhead or a platform drawn as a single',
  '    skin with a tall upright face counted that face twice; a splayed or curved wall finish drawn as one skin was',
  '    measured at half its area; a wall drawn inside out across the room hid the side of a box bulkhead; the edges of',
  '    a floor layer 30 to 100 mm thick lying on a larger slab were counted as steps (they count only over',
  '    a finished floor, tag FL); a nib of skirting shorter than its height was measured by its height; a strip',
  '    narrower than 30 mm (a threshold) was left out; an opening of exactly the deduction threshold is deducted.',
  '  - create_room: no head lining across the doorway when the wall finish stops below the top of the opening.',
  '  - export_file, export_png and save_model (Save As) replace an existing file only with overwrite=true.',
  '  - A command that reaches SketchUp after the server stopped waiting for it (a timeout) is no longer run later.',
  '  - The CSV ends with the warnings and cross-checks of the whole takeoff. purge_unused no longer fails on SketchUp',
  '    versions that cannot remove tags from a script. Known limits of the takeoff are listed in the guide.',
  '  - The takeoff reports room groups that share a name (they are added together) and lists that were cut short on',
  '    very large models.',
  '  - The measuring engine of the bridge now has its own automated tests that run without SketchUp (38 checks on',
  '    known shapes), on every change, next to the 158 tests of the server.',
  '',
  '1.6.0',
  '  - interior_takeoff measures the real surfaces: floors = surfaces looking up + risers and platform fronts; ceilings =',
  '    undersides + the drops of stepped ceilings and the sides of box bulkheads that look into the room; wall finishes',
  '    = one side + returns and reveals. surfaces="main" gives the flat figures of 1.5.',
  '  - Every area row shows its workings: gross, openings deducted, main surface, vertical parts or reveals. Rule sets:',
  '    rules="vn" (openings under 0.25 m2 not deducted, 3 decimals); min_deduction_m2 and decimals one by one.',
  '  - Fixed: a stepped ceiling or a wall with a niche drawn as a single skin lost about half its area; a skirting',
  '    running up a stair was measured by its plan length; runs with short returns lost the returns; skirting on both',
  '    faces of a wall end counted once; a casing wrapped round a column was left out; rooms did not add up to the row.',
  '  - New warnings: a finish drawn twice in the same place, a door or window standing in a wall that is not cut.',
  '    Cross-checks: floor against ceiling per room, what create_room built against what is measured now. detail=true',
  '    lists the pieces behind every row; the CSV has the workings and says the quantities come from software.',
  '  - create_room: reveal depth per opening (jambs, head and sill lined with the wall finish); its quantities are the',
  '    ones the takeoff measures. check_design: ceiling heights from the real floor and ceiling levels (a platform',
  '    or a bulkhead in the same group no longer gives a false warning).',
  '',
  '1.5.0',
  '  - New tool insert_furniture: detailed sofa (cushions and pillows), swivel lounge chair, round glass coffee table,',
  '    ficus in a pot (leaf instances) and pillows, built from smooth meshes to the size given, one tagged item each.',
  '  - New tool export_for_render: OBJ with textures (inherited materials kept), the cameras of the scenes and the LT',
  '    light fittings as JSON, and a Blender script that builds a Cycles scene from them.',
  '  - export_file: faces get the material they inherit from their group for OBJ/FBX/DAE/3DS, so textures and UVs are',
  '    exported (the model is unchanged); exporter options; warns when an FBX is ASCII (Blender cannot read it).',
  '  - create_room: openings that touch the floor and the top of the wall (full-height glass walls) are cut through;',
  '    opening type door/window/glass/opening, GL tags make a glass pane, panes without a material get a see-through',
  '    glass one; edge numbering and part axes documented.',
  '  - Names stored in another Unicode form (accented letters decomposed, e.g. after reopening a file) are found by',
  '    the tag, material and component tools and by interior_takeoff measures.',
  '  - run_ruby: undo_step=false and deferred=true (long tasks such as a render); tips for common Ruby API pitfalls.',
  '  - screenshot/export_png: a clear error when the image file cannot be written (locked by another program).',
  '',
  '1.4.0',
  '  - New tool create_room: builds a finished room from its outline (floor finish, one wall-finish panel per wall with',
  '    the doors and windows cut through, ceiling board, skirting interrupted at doors, door leaves and glass panes),',
  '    every part tagged and named "<code> <room> - <location>" inside a room group, ready for interior_takeoff.',
  '    Feature walls (by_edge), open sides, angled and L-shaped rooms.',
  '  - New tools check_model and purge_unused: model health check (geometry outside groups or untagged, raw faces with',
  '    tags, inside-out solids and mixed face orientation, stacked duplicates, loose/tiny edges, unused items, heavy',
  '    textures, hidden objects, tags without a standard code) and a purge that keeps the empty standard tags.',
  '  - New tool create_scenes: furniture plan, reflected ceiling plan, floor finish plan, 4 elevations and a view per',
  '    room, plans per level; section planes on a hidden tag of their own, the ceiling plan in a style of its own with',
  '    X-ray; run again, it replaces its own scenes of the same kinds and rooms; your view, style and tags are restored.',
  '  - New tool check_design: clear ceiling height (and under bulkheads), overall door size, clashes with walls,',
  '    tight passages, furniture in door swing zones, kitchen work triangle; limits are reference values you can set,',
  '    and the checks that could not run are listed (no issue there does not mean compliant).',
  '  - Room and scene part names in any language (labels); kitchen items recognised in several languages.',
  '',
  '1.3.0',
  '  - Professional tags: Claude tags what it models like a finish schedule, "CODE-NN description" (e.g. "FL-01 Engineered',
  '    oak floor 12mm"): one tag per specification = one line of the bill of quantities. Codes: FL floor, SK skirting,',
  '    WL wall finish, PA partition, CL ceiling, CO cornice, DR door, WN window, GL glass partition, JN built-in joinery,',
  '    FN loose furniture, LT lighting, SN sanitary ware, EQ equipment, CU curtain, DE decor, EX existing structure,',
  '    RF reference. A tag scheme already in the model is followed instead.',
  '  - New tool setup_tags: creates the tags of a finish schedule in one Undo step, each in its category folder',
  '    (SketchUp 2021+, e.g. "FL Floor finishes" / "FL San") with a category color (Tags panel > Color by tag).',
  '    New tags created by the modelling tools get the same folder and color; existing tags are not restyled',
  '    (setup_tags restyles them only with update_existing=true).',
  '  - New tool interior_takeoff: interior bill of quantities, one row per tag with the right unit - floors and',
  '    ceilings in m2 (each board once, sloped parts at their real area), walls/partitions/glass in m2 of one side,',
  '    skirting/cornices in m, curtains in width x height, existing structure in m3, items by count - with totals',
  '    per category, warnings (geometry in no tagged object, walls that are not thin objects) and an optional CSV',
  '    file for Excel (comma or semicolon format).',
  '  - Quantities by room: by_room=true splits every line by room (a room = a named group without a tag, e.g.',
  '    "Living room", nested for levels: "Level 2 / Bedroom 1"); the CSV then has one column per room.',
  '  - New tool make_group: puts entities into a new group (e.g. a room).',
  '  - list_tags shows the tag folder. quantity_takeoff: objects on tags inside a hidden tag folder (SketchUp 2021+) are',
  '    now skipped like objects on hidden tags (include_hidden=true includes them).',
  '',
  '1.2.0',
  '  - English edition: the SketchUp menu (Extensions > SU MCP Bridge: Start server, Stop server, Status, Open log file,',
  '    Change port...), status bar, dialogs, error messages, notes, tool descriptions and the instructions for Claude',
  '    are now in English.',
  '  - Bilingual documentation: English guide (GUIDE_EN) and sample prompts (SAMPLE_PROMPTS_EN.txt); the Vietnamese guide',
  '    and sample prompts are in vi/ and quote the English menu and messages.',
  '  - Sample prompt files explain that the wording does not have to be exact: Claude understands natural language in any',
  '    language; only numbers/units, object names, file paths and risky actions need to be precise.',
  `  - Release package: English folder names (${DIR_EXT}, ${DIR_RBZ}); CHANGELOG.txt replaces PHIEN_BAN.txt.`,
  '  - Released under the MIT License (LICENSE.txt, also inside the .mcpb).',
  '  - Tested on SketchUp 2021 and 2023 (Windows).',
  '',
  '1.1.0 (changes since 1.0.0)',
  '  - Errors in run_ruby (including exit and infinite recursion) are reported immediately instead of after 120 s,',
  '    and partial changes are always rolled back; non-UTF-8 strings (TCVN3/VNI) no longer break the result.',
  '  - Stray connections (e.g. port scans) are closed after at most 5 s.',
  '  - Timeout on a model-editing command: clearly says "may have already run, do not repeat" to avoid duplicated geometry.',
  '  - run_ruby errors show the line number in the code; an unsupported command suggests updating the plugin.',
  '  - Ping checks the plugin/extension versions.',
  '  - Screenshot restores the previous view after the capture; the image keeps the viewport aspect ratio (long side 1024 px).',
  '  - Assigning a material no longer silently recolors an EXISTING material (to recolor it: update_existing=true).',
  '  - SketchUp menu: detailed Status (startup error, port taken by another window, last command), Open log file, Change port...',
  '  - create_lines close_face closes the outline automatically and reports face_created; image/file export creates missing folders.',
  '  - Quantity takeoff note: face_area_m2 is the total area of all faces (not floor area).',
  '  - Instructions for Claude: 7 safe working rules (check first, undo when wrong, never guess ids...).',
  '',
  'Notes',
  '  - run_ruby runs on the SketchUp main thread with no time limit - an infinite loop freezes SketchUp; in that case',
  '    close SketchUp with Task Manager (unsaved changes will be lost).',
  '  - Model data: when you ask, Claude reads model information (object names, quantities, screenshots...) and sends it',
  "    to Anthropic's Claude service for processing. Follow your organization's rules for confidential projects and test on",
  '    a copy of the project file.',
  '',
  'License: MIT (see LICENSE.txt). Third-party libraries: see THIRD_PARTY_NOTICES.txt.',
  '',
].join('\r\n'));

// SHA256SUMS + zip
const files = [];
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else files.push(p);
  }
};
walk(OUT);
files.sort();
const rel = (p) => path.relative(OUT, p).split(path.sep).join('/');
const sums = files.map((f) => `${crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')}  ${rel(f)}`);
fs.writeFileSync(path.join(OUT, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
files.push(path.join(OUT, 'SHA256SUMS.txt'));

const entries = {};
for (const f of files) entries[`${NAME}/${rel(f)}`] = new Uint8Array(fs.readFileSync(f));
const zipPath = path.join(OUT_ROOT, `${NAME}.zip`);
fs.writeFileSync(zipPath, zipSync(entries, { level: 9 }));

console.log(`Release folder: ${OUT}`);
for (const f of files) console.log(`  ${rel(f).padEnd(48)} ${String(fs.statSync(f).size).padStart(9)} B`);
console.log(`Zip to share: ${zipPath} (${Math.round(fs.statSync(zipPath).size / 1024)} KB)`);
