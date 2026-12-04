import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { binaryEnvKey, defaultBinDirs, findBinaryInDirs, getDriver } from '@harness-bus/drivers';
import { GLOBAL_DIR } from '../base/index.mjs';

export const CLIS_FILE = process.env.AGENTD_CLIS_FILE || join(GLOBAL_DIR, 'clis.json');

let cached = { mtime: -1, data: null };
let npmRootCache = { at: 0, path: null };
const NPM_ROOT_TTL_MS = 60_000;

export function readManifest() {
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

export function nodeBin() {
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
  const find = (name) => {
    const m = manifest?.packages?.[name];
    if (m?.dir && existsSync(join(m.dir, 'package.json'))) return m.dir;
    for (const root of fastRoots) {
      const dir = join(root, name);
      if (existsSync(join(dir, 'package.json'))) return dir;
    }
    const npmRoot = cachedNpmGlobalRoot();
    if (npmRoot && !fastRoots.includes(npmRoot)) {
      const dir = join(npmRoot, name);
      if (existsSync(join(dir, 'package.json'))) return dir;
    }
    return null;
  };
  const findBin = (name) => {
    const override = process.env[binaryEnvKey(name)];
    if (override && existsSync(override)) return override;
    const m = manifest?.binaries?.[name];
    if (m?.path && existsSync(m.path)) return m.path;
    return findBinaryInDirs(name, defaultBinDirs());
  };
  return {
    node,
    dir: find,
    version: (name) => {
      const dir = find(name);
      return dir ? readVersion(dir) : null;
    },
    bin: findBin,
    binVersion: (name) => {
      const m = manifest?.binaries?.[name];
      return m?.path && existsSync(m.path) ? (m.version ?? null) : null;
    },
  };
}

export function piPaths() {
  return getDriver('pi').paths(currentInstall());
}
