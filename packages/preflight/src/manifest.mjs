import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const SCHEMA = 1;

const slash = (p) => String(p).replace(/\\/g, '/');

export function buildManifest({ node, detected, binaries = {}, now = new Date() }) {
  const packages = {};
  for (const d of Object.values(detected)) {
    if (d.dir && d.status !== 'broken') packages[d.name] = { dir: slash(d.dir), version: d.version, source: d.source };
  }
  const bins = {};
  for (const b of Object.values(binaries)) {
    if (b.dir) bins[b.name] = { path: slash(b.dir), version: b.version, source: b.source };
  }
  return { schema: SCHEMA, generatedAt: now.toISOString(), node: slash(node), packages, binaries: bins };
}

export function writeManifest(file, manifest) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  renameSync(tmp, file);
  return file;
}
