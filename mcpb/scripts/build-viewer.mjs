// Builds the web walk viewer (src/webwalk) into dist/webwalk: app.js (viewer.js bundled with three.js and three-mesh-bvh,
// minified), index.html, walk.css and LICENSES.txt. The server copies that folder into every export_web_walk result.
//   node scripts/build-viewer.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src', 'webwalk');

export async function buildViewer(out = path.join(ROOT, 'dist', 'webwalk')) {
  fs.mkdirSync(out, { recursive: true });
  const built = await esbuild.build({
    entryPoints: [path.join(SRC, 'viewer.js')],
    outfile: path.join(out, 'app.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    minify: true,
    legalComments: 'none',
    metafile: true,
    logLevel: 'warning',
  });
  for (const f of ['index.html', 'walk.css', 'bake_lighting.py']) fs.copyFileSync(path.join(SRC, f), path.join(out, f));
  const notices = ['Libraries inside app.js of this web walk (made with SketchUp MCP, MIT).', ''];
  const seen = new Set();
  for (const input of Object.keys(built.metafile.inputs)) {
    const m = /node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/.exec(input);
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    const dir = path.join(ROOT, 'node_modules', m[1]);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const lic = fs.readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
    notices.push('='.repeat(72), `${m[1]} ${meta.version} - ${meta.license}`, '-'.repeat(72),
      lic ? fs.readFileSync(path.join(dir, lic), 'utf8').trim() : '(no LICENSE file in the package)', '');
  }
  fs.writeFileSync(path.join(out, 'LICENSES.txt'), notices.join('\n'));
  return { out, bytes: fs.statSync(path.join(out, 'app.js')).size, libraries: [...seen] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = await buildViewer();
  console.log(`=> ${r.out} (app.js ${(r.bytes / 1024).toFixed(0)} KB; ${r.libraries.join(', ')})`);
}
