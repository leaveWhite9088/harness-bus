import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PLATFORM_DEPS_BYPASS_ENV_KEYS } from '@harness-bus/catalog';
import {
  binaryEnvKey,
  defaultBinDirs,
  fallbackNodeModuleRoots,
  findBinaryInDirs,
  findMissingPlatformDeps,
  isFileSafe,
  probeNpmGlobalRoot,
  readJsonSafe,
  spawnCommandSpec,
  managedRoot,
  wantedBinaries,
  wantedPackages,
} from '@harness-bus/drivers';
import { GLOBAL_DIR } from '../base/index.mjs';

export const CLIS_FILE = process.env.AGENTD_CLIS_FILE || join(GLOBAL_DIR, 'clis.json');

let cached = { mtime: -1, data: null };
let npmRootCache = { at: 0, path: null };
const binCompatCache = new Map();
const sharedPkgCache = new Map();
const packageOwners = new Map(wantedPackages().map((p) => [p.name, p.types]));
const NPM_ROOT_TTL_MS = 60_000;
const HEALTHY_PKG_TTL_MS = 5_000;

function isBinaryCompatible(file, match) {
  if (!isFileSafe(file)) return false;
  if (!match?.rejectVersionRe) return true;
  try {
    const mtime = statSync(file).mtimeMs;
    const key = `${file}|${mtime}|${match.rejectVersionRe.source}`;
    if (binCompatCache.has(key)) return binCompatCache.get(key);
    const spec = spawnCommandSpec(file, ['--version']);
    const r = spawnSync(spec.cmd, spec.args, {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    const text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
    const ok = !(match.rejectVersionRe.test(text) || r.error || (r.status !== 0 && r.status !== undefined));
    binCompatCache.set(key, ok);
    return ok;
  } catch {
    return false;
  }
}

function readManifest() {
  try {
    const mtime = statSync(CLIS_FILE).mtimeMs;
    if (mtime !== cached.mtime) {
      const data = JSON.parse(readFileSync(CLIS_FILE, 'utf8'));
      cached = { mtime, data: data && typeof data === 'object' ? data : null };
    }
    return cached.data;
  } catch {
    return null;
  }
}

const nodeBin = () => process.env.MCODE_NODE_BIN || readManifest()?.node || process.execPath;
const readVersion = (dir) => readJsonSafe(join(dir, 'package.json'))?.version ?? null;

export function candidateNodeModuleRoots({
  node = nodeBin(),
  env = process.env,
  platform = process.platform,
  ownToolsDir = join(GLOBAL_DIR, 'tools'),
} = {}) {
  const seen = new Set();
  const roots = [];
  const normKey = (p) => (platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  const add = (p) => {
    const raw = String(p ?? '').trim();
    if (!raw) return;
    const k = normKey(raw);
    if (seen.has(k)) return;
    seen.add(k);
    roots.push(raw);
  };
  if (ownToolsDir) add(join(ownToolsDir, 'node_modules'));
  if (env.AGENTD_NODE_MODULES !== undefined) {
    const sep = platform === 'win32' ? ';' : ':';
    for (const part of String(env.AGENTD_NODE_MODULES).split(sep)) add(part);
    return roots;
  }
  for (const r of fallbackNodeModuleRoots(node, { env, platform })) add(r);
  return roots;
}

function cachedNpmGlobalRoot(env = process.env, platform = process.platform) {
  if (env.AGENTD_NODE_MODULES !== undefined) return null;
  const now = Date.now();
  if (npmRootCache.at && now - npmRootCache.at < NPM_ROOT_TTL_MS) return npmRootCache.path;
  const found = probeNpmGlobalRoot({ env, platform, timeout: 5_000 });
  npmRootCache = { at: now, path: found };
  return found;
}

export function currentInstall() {
  const node = nodeBin();
  const manifest = readManifest();
  const fastRoots = candidateNodeModuleRoots({ node });
  const brokenPackages = new Map();
  const checkPkgDir = (name, dir, rootDir = null, healthyPkgCache = sharedPkgCache) => {
    const pkgFile = dir ? join(dir, 'package.json') : null;
    if (!pkgFile) return null;
    let mtime;
    try {
      mtime = statSync(pkgFile).mtimeMs;
    } catch {
      return null;
    }
    const bypassSig = PLATFORM_DEPS_BYPASS_ENV_KEYS.map((k) => process.env[k] ?? '').join('|');
    const cacheKey = `${dir}|${rootDir ?? ''}|${mtime}|${bypassSig}`;
    const now = Date.now();
    const cachedAt = healthyPkgCache.get(cacheKey);
    if (cachedAt && now - cachedAt < HEALTHY_PKG_TTL_MS) {
      brokenPackages.delete(name);
      return dir;
    }
    const missingDeps = findMissingPlatformDeps(dir, rootDir);
    if (missingDeps.length > 0) {
      healthyPkgCache.delete(cacheKey);
      if (!brokenPackages.has(name)) brokenPackages.set(name, { dir, missingPlatformDeps: missingDeps });
      return null;
    }
    healthyPkgCache.set(cacheKey, now);
    brokenPackages.delete(name);
    return dir;
  };
  // Repair can replace nested binaries without changing the adapter package.json.
  const managedCache = new Map();
  const find = (name) => {
    for (const type of packageOwners.get(name) ?? []) {
      const root = managedRoot(join(GLOBAL_DIR, 'tools'), type);
      if (root) {
        const hit = checkPkgDir(name, join(root, name), root, managedCache);
        if (hit) return hit;
      }
    }
    const m = manifest?.packages?.[name];
    const fromManifest = checkPkgDir(name, m?.dir);
    if (fromManifest) return fromManifest;
    for (const root of fastRoots) {
      const hit = checkPkgDir(name, join(root, name), root);
      if (hit) return hit;
    }
    const npmRoot = cachedNpmGlobalRoot();
    if (npmRoot && !fastRoots.includes(npmRoot)) {
      const hit = checkPkgDir(name, join(npmRoot, name), npmRoot);
      if (hit) return hit;
    }
    return null;
  };
  const binMatchByName = new Map(wantedBinaries().map((b) => [b.name, b.match ?? null]));
  const findBin = (name) => {
    const match = binMatchByName.get(name) ?? null;
    const override = process.env[binaryEnvKey(name)];
    if (override && isFileSafe(override) && isBinaryCompatible(override, match)) return override;
    const m = manifest?.binaries?.[name];
    if (m?.path && isFileSafe(m.path) && isBinaryCompatible(m.path, match)) return m.path;
    return findBinaryInDirs(name, defaultBinDirs(), process.platform, {
      preferDirs: match?.preferDirs,
      filter: match?.rejectVersionRe ? (file) => isBinaryCompatible(file, match) : undefined,
    });
  };
  return {
    node,
    dir: find,
    broken: (name) => {
      if (find(name)) return null;
      return brokenPackages.get(name) ?? null;
    },
    version: (name) => {
      const dir = find(name);
      return dir ? readVersion(dir) : null;
    },
    bin: findBin,
    binVersion: (name) => {
      const m = manifest?.binaries?.[name];
      return m?.path && isFileSafe(m.path) ? (m.version ?? null) : null;
    },
  };
}
