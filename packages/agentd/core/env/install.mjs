import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { binaryEnvKey, defaultBinDirs, findBinaryInDirs, findMissingPlatformDeps, getDriver, spawnCommandSpec, wantedBinaries } from '@harness-bus/drivers';
import { GLOBAL_DIR } from '../base/index.mjs';

export const CLIS_FILE = process.env.AGENTD_CLIS_FILE || join(GLOBAL_DIR, 'clis.json');

let cached = { mtime: -1, data: null };
let npmRootCache = { at: 0, path: null };
const binCompatCache = new Map();
const healthyPkgCache = new Map();
const NPM_ROOT_TTL_MS = 60_000;
const HEALTHY_PKG_TTL_MS = 5_000;

function isFileSafe(p) {
  if (!p) return false;
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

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
    if (match.rejectVersionRe.test(text) || r.error || (r.status !== 0 && r.status !== undefined)) {
      binCompatCache.set(key, false);
      return false;
    }
    binCompatCache.set(key, true);
    return true;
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

function nodeBin() {
  return process.env.MCODE_NODE_BIN || readManifest()?.node || process.execPath;
}

const readVersion = (dir) => {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
};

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
    for (const part of String(env.AGENTD_NODE_MODULES).split(delimiter)) add(part);
    return roots;
  }

  const npmPrefix = env.NPM_CONFIG_PREFIX || env.npm_config_prefix;
  if (npmPrefix) {
    add(platform === 'win32' ? join(npmPrefix, 'node_modules') : join(npmPrefix, 'lib', 'node_modules'));
  }

  const home = homedir();
  if (platform === 'win32') {
    const profile = env.USERPROFILE || home;
    add(env.APPDATA ? join(env.APPDATA, 'npm', 'node_modules') : join(profile, 'AppData', 'Roaming', 'npm', 'node_modules'));
    if (node) add(join(dirname(node), 'node_modules'));
  } else {
    const unixHome = env.HOME || home;
    if (node) {
      add(join(dirname(dirname(node)), 'lib', 'node_modules'));
      add(join(dirname(node), 'node_modules'));
    }
    add('/opt/homebrew/lib/node_modules');
    add('/usr/local/lib/node_modules');
    add(join(unixHome, '.npm-global', 'lib', 'node_modules'));
  }
  return roots;
}

function cachedNpmGlobalRoot(env = process.env, platform = process.platform) {
  if (env.AGENTD_NODE_MODULES !== undefined) return null;
  const now = Date.now();
  if (npmRootCache.at && now - npmRootCache.at < NPM_ROOT_TTL_MS) return npmRootCache.path;
  let found = null;
  try {
    const r =
      platform === 'win32'
        ? spawnSync('npm.cmd root -g', [], { encoding: 'utf8', timeout: 5_000, shell: true, windowsHide: true })
        : spawnSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 5_000, windowsHide: true });
    const out = String(r.stdout ?? '').trim().split(/\r?\n/).pop();
    if (r.status === 0 && out && existsSync(out)) found = out;
  } catch {
  }
  npmRootCache = { at: now, path: found };
  return found;
}

export function currentInstall() {
  const node = nodeBin();
  const manifest = readManifest();
  const fastRoots = candidateNodeModuleRoots({ node });
  const brokenPackages = new Map();
  const checkPkgDir = (name, dir, rootDir = null) => {
    const pkgFile = dir ? join(dir, 'package.json') : null;
    if (!pkgFile) return null;
    let mtime;
    try {
      mtime = statSync(pkgFile).mtimeMs;
    } catch {
      return null;
    }
    const cacheKey = `${dir}|${rootDir ?? ''}|${mtime}|${process.env.CODEX_PATH ?? ''}|${process.env.CODEX_BINARY_PATH ?? ''}`;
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
  const find = (name) => {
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

export function piPaths() {
  return getDriver('pi').paths(currentInstall());
}
