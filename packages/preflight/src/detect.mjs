import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  managedRoot,
  binaryEnvKeys,
  defaultBinDirs,
  fallbackNodeModuleRoots,
  findBinaries,
  findMissingPlatformDeps,
  isFileSafe,
  prioritizeBinDirs,
  probeNpmGlobalRoot,
  readJsonSafe,
  spawnCommandSpec,
} from '@harness-bus/drivers';
import { compareVersions } from './version.mjs';

export { defaultBinDirs, findMissingPlatformDeps };

const splitNodeModulesEnv = (raw, platform = process.platform) =>
  String(raw ?? '')
    .split(platform === 'win32' ? ';' : ':')
    .map((s) => s.trim())
    .filter(Boolean);

const normPathKey = (p, platform) => (platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));

export function dataDir() {
  return process.env.AGENTD_DATA_DIR ? resolve(process.env.AGENTD_DATA_DIR) : join(homedir(), '.harness-bus');
}

export const manifestPath = () => process.env.AGENTD_CLIS_FILE || join(dataDir(), 'global', 'clis.json');
export const ownPrefix = () => join(dataDir(), 'global', 'tools');

export function globalRoot(
  node = process.execPath,
  { env = process.env, platform = process.platform, home = homedir(), spawn = spawnSync } = {},
) {
  if (env.AGENTD_NODE_MODULES) {
    const parts = splitNodeModulesEnv(env.AGENTD_NODE_MODULES, platform);
    return parts.find((p) => existsSync(p)) ?? parts[0] ?? null;
  }
  const probed = probeNpmGlobalRoot({ env, platform, timeout: 20_000, spawn, node });
  if (probed) return probed;
  return fallbackNodeModuleRoots(node, { env, platform, home }).find((c) => existsSync(c)) ?? null;
}

export function defaultRoots(
  node = process.execPath,
  { env = process.env, platform = process.platform, home = homedir(), spawn = spawnSync } = {},
) {
  const roots = [{ label: 'scaffold', prefix: ownPrefix(), path: join(ownPrefix(), 'node_modules') }];
  const seen = new Set([normPathKey(roots[0].path, platform)]);
  const pushGlobal = (p) => {
    const clean = String(p ?? '').trim();
    if (!clean) return;
    const k = normPathKey(clean, platform);
    if (seen.has(k)) return;
    seen.add(k);
    roots.push({ label: 'global', path: clean });
  };
  if (env.AGENTD_NODE_MODULES) {
    for (const part of splitNodeModulesEnv(env.AGENTD_NODE_MODULES, platform)) pushGlobal(part);
    return roots;
  }
  const g = globalRoot(node, { env, platform, home, spawn });
  if (g) pushGlobal(g);
  for (const candidate of fallbackNodeModuleRoots(node, { env, platform, home })) {
    if (existsSync(candidate)) pushGlobal(candidate);
  }
  return roots;
}

export function readPackage(root, name) {
  const dir = join(root, name);
  const json = readJsonSafe(join(dir, 'package.json'));
  return json ? { dir, version: typeof json.version === 'string' ? json.version : null } : null;
}

function summarizeDetected(w, found) {
  const healthy = found.filter((f) => !f.broken);
  const candidates = healthy.length > 0 ? healthy : found;
  const pick = candidates.find((f) => f.explicit || f.source === 'managed') ?? candidates.find((f) => f.version === w.version) ?? candidates[0] ?? null;
  let status = 'missing';
  let missingPlatformDeps = [];
  if (pick) {
    const c = compareVersions(pick.version, w.version);
    status = c === 0 ? 'ok' : c === 1 ? 'newer' : c === -1 ? 'older' : 'unknown';
    missingPlatformDeps = pick.missingPlatformDeps ?? [];
    if (missingPlatformDeps.length > 0) status = 'broken';
  }
  return {
    name: w.name,
    wanted: w.version,
    types: w.types,
    status,
    dir: pick?.dir ?? null,
    version: pick?.version ?? null,
    source: pick?.source ?? null,
    ...(missingPlatformDeps.length > 0 ? { missingPlatformDeps } : {}),
    others: found.filter((f) => f !== pick).map((f) => ({ dir: f.dir, version: f.version, source: f.source })),
  };
}

export function detectPackages(wanted, roots, opts = {}) {
  const out = {};
  for (const w of wanted) {
    const candidates = roots.flatMap((root) => {
      if (!root.prefix) return [root];
      const paths = (w.types ?? []).map((type) => managedRoot(root.prefix, type)).filter(Boolean);
      return [...paths.map((path) => ({ label: 'managed', path })), root];
    });
    const found = candidates
      .map((r) => {
        const pkg = readPackage(r.path, w.name);
        if (!pkg) return null;
        const missingPlatformDeps = findMissingPlatformDeps(pkg.dir, r.path, opts);
        return { ...pkg, source: r.label, missingPlatformDeps, broken: missingPlatformDeps.length > 0 };
      })
      .filter(Boolean);
    out[w.name] = summarizeDetected(w, found);
  }
  return out;
}

export function readBinaryVersion(file, spawn = spawnSync, match = null) {
  try {
    const spec = spawnCommandSpec(file, ['--version']);
    const r = spawn(spec.cmd, spec.args, { encoding: 'utf8', timeout: 10_000, windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments });
    const text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
    if (match?.rejectVersionRe?.test(text)) return { rejected: true };
    if (r.error || (r.status !== 0 && r.status !== undefined)) return match?.rejectVersionRe ? { rejected: true } : null;
    return text.match(/(?:^|[^0-9A-Za-z])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/i)?.[1] ?? null;
  } catch {
    return match?.rejectVersionRe ? { rejected: true } : null;
  }
}

export function detectBinaries(wanted, dirs, { env = process.env, readVersion = readBinaryVersion, platform = process.platform } = {}) {
  const out = {};
  for (const w of wanted) {
    const seen = new Set();
    const found = [];
    const match = w.match ?? null;
    const push = (file, source, { explicit = false } = {}) => {
      const k = normPathKey(file, platform);
      if (seen.has(k)) return;
      seen.add(k);
      const probed = readVersion === readBinaryVersion ? readBinaryVersion(file, spawnSync, match) : readVersion(file, match);
      if (probed && typeof probed === 'object' && probed.rejected) return;
      found.push({ dir: file, version: typeof probed === 'string' ? probed : null, source, ...(explicit ? { explicit: true } : {}) });
    };
    for (const envKey of binaryEnvKeys(w.name)) {
      if (env[envKey] && isFileSafe(env[envKey])) {
        push(env[envKey], envKey, { explicit: true });
        if (found.length) break;
      }
    }
    if (!found.length) {
      for (const d of prioritizeBinDirs(dirs, match?.preferDirs, platform)) {
        for (const file of findBinaries(d.path, w.name, platform)) push(file, d.label);
      }
    }
    out[w.name] = summarizeDetected(w, found);
  }
  return out;
}
