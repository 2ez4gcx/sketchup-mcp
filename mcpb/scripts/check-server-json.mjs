// Checks server.json (the entry in the MCP Registry) without the network, so that a mistake shows in CI and not when a
// release is published: a published version can never be changed. node scripts/check-server-json.mjs [file]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The problems of a server.json as a list of texts. packageVersion: the version in package.json. */
export function checkServerJson(server, packageVersion) {
  const bad = [];
  const text = (key, max) => {
    const v = server[key];
    if (typeof v !== 'string' || !v.trim()) bad.push(`${key} is missing`);
    else if ([...v].length > max) bad.push(`${key} has ${[...v].length} characters, the registry takes ${max} at most`);
  };
  text('description', 100);
  text('title', 100);
  if (!/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/.test(server.name ?? '')) bad.push(`name "${server.name}" is not <namespace>/<server>`);
  const v = server.version;
  const num = (s) => (/^\d+\.\d+\.\d+$/.test(s ?? '') ? s.split('.').map(Number) : null);
  if (!num(v)) bad.push(`version "${v}" is not x.y.z`);
  else if (packageVersion && num(packageVersion)) {
    // server.json follows the release: until then it still names the release before
    const a = num(v), b = num(packageVersion);
    const d = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    if (d > 0) bad.push(`version ${v} is newer than package.json (${packageVersion})`);
  }
  const packages = Array.isArray(server.packages) ? server.packages : [];
  if (!packages.length) bad.push('packages is empty');
  packages.forEach((p, i) => {
    if (p.version !== v) bad.push(`packages[${i}].version is ${p.version}, not ${v}`);
    if (!String(p.identifier ?? '').includes(`/releases/download/v${v}/`)) bad.push(`packages[${i}].identifier does not point at the release v${v}`);
    if (!/^[0-9a-f]{64}$/.test(p.fileSha256 ?? '')) bad.push(`packages[${i}].fileSha256 is not a SHA-256`);
    for (const e of p.environmentVariables ?? []) if (!e.name || !e.description) bad.push(`packages[${i}]: an environment variable without a name or a description`);
  });
  for (const icon of server.icons ?? []) if (!String(icon.src).includes(`/v${v}/`)) bad.push(`the icon is not the one of v${v}: ${icon.src}`);
  return bad;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2] ?? path.join(HERE, '..', '..', 'server.json');
  const bad = checkServerJson(JSON.parse(fs.readFileSync(file, 'utf8')), JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version);
  if (bad.length) {
    console.error(`server.json:\n- ${bad.join('\n- ')}`);
    process.exit(1);
  }
  console.log('server.json OK');
}
