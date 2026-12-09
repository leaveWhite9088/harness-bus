import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { binaryEnvKey, defaultBinDirs, findBinaries, findMissingPlatformDeps, prioritizeBinDirs, spawnCommandSpec } from '@harness-bus/drivers';
import { compareVersions } from './version.mjs';

export { defaultBinDirs, findMissingPlatformDeps };

function isFileSafe(p) {
  if (!p) return false;
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function splitNodeModulesEnv(raw, platform = process.platform) {
  const sep = platform === 'win32' ? ';' : ':';
  return String(raw ?? '')
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
}

function fallbackGlobalRoots(node = process.execPath, { env = process.env, platform = process.platform, home = homedir() } = {}) {
  const out = [];
  const npmPrefix = env.NPM_CONFIG_PREFIX || env.npm_config_prefix;
  if (npmPrefix) {
    out.push(platform === 'win32' ? join(npmPrefix, 'node_modules') : join(npmPrefix, 'lib', 'node_modules'));
  }
  if (platform === 'win32') {
    const profile = env.USERPROFILE || home;
    out.push(env.APPDATA ? join(env.APPDATA, 'npm', 'node_modules') : join(profile, 'AppData', 'Roaming', 'npm', 'node_modules'));
    if (node) out.push(join(dirname(node), 'node_modules'));
  } else {
    const unixHome = env.HOME || home;
    if (node) {
      out.push(join(dirname(dirname(node)), 'lib', 'node_modules'));
      out.push(join(dirname(node), 'node_modules'));
    }
    if (platform === 'darwin') out.push('/opt/homebrew/lib/node_modules');
    out.push('/usr/local/lib/node_modules');
    out.push(join(unixHome, '.npm-global', 'lib', 'node_modules'));
  }
  return out;
}

export function dataDir() {
  if (process.env.AGENTD_DATA_DIR) return resolve(process.env.AGENTD_DATA_DIR);
  return join(homedir(), '.harness-bus');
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
  try {
    // On Windows npm is npm.cmd, which only a shell can start; one command string, so no argument is passed through the shell.
    const r =
      platform === 'win32'
        ? spawn('npm.cmd root -g', [], { encoding: 'utf8', timeout: 20_000, shell: true, windowsHide: true, env })
        : spawn('npm', ['root', '-g'], { encoding: 'utf8', timeout: 20_000, windowsHide: true, env });
    const out = String(r.stdout ?? '').trim().split(/\r?\n/).pop();
    if (r.status === 0 && out && existsSync(out)) return out;
  } catch {
  }
  for (const candidate of fallbackGlobalRoots(node, { env, platform, home })) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function defaultRoots(
  node = process.execPath,
  { env = process.env, platform = process.platform, home = homedir(), spawn = spawnSync } = {},
) {
  const roots = [{ label: 'scaffold', path: join(ownPrefix(), 'node_modules') }];
  const seen = new Set();
  const normKey = (p) => (platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  const pushGlobal = (p) => {
    const clean = String(p ?? '').trim();
    if (!clean) return;
    const k = normKey(clean);
    if (seen.has(k)) return;
    seen.add(k);
    roots.push({ label: 'global', path: clean });
  };
  seen.add(normKey(roots[0].path));

  if (env.AGENTD_NODE_MODULES) {
    for (const part of splitNodeModulesEnv(env.AGENTD_NODE_MODULES, platform)) pushGlobal(part);
    return roots;
  }

  const g = globalRoot(node, { env, platform, home, spawn });
  if (g) pushGlobal(g);
  for (const candidate of fallbackGlobalRoots(node, { env, platform, home })) {
    if (existsSync(candidate)) pushGlobal(candidate);
  }
  return roots;
}

function readJsonSafe(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function readPackage(root, name) {
  const dir = join(root, name);
  const json = readJsonSafe(join(dir, 'package.json'));
  if (!json) return null;
  return { dir, version: typeof json.version === 'string' ? json.version : null };
}

export function detectPackages(wanted, roots, opts = {}) {
  const out = {};
  for (const w of wanted) {
    const found = roots
      .map((r) => {
        const pkg = readPackage(r.path, w.name);
        if (!pkg) return null;
        const missingPlatformDeps = findMissingPlatformDeps(pkg.dir, r.path, opts);
        return { ...pkg, source: r.label, missingPlatformDeps, broken: missingPlatformDeps.length > 0 };
      })
      .filter(Boolean);
    const healthy = found.filter((f) => !f.broken);
    const candidates = healthy.length > 0 ? healthy : found;
    const exact = candidates.find((f) => f.version === w.version);
    const pick = exact ?? candidates[0] ?? null;
    let status = 'missing';
    let missingPlatformDeps = [];
    if (pick) {
      const c = compareVersions(pick.version, w.version);
      status = c === 0 ? 'ok' : c === 1 ? 'newer' : c === -1 ? 'older' : 'unknown';
      missingPlatformDeps = pick.missingPlatformDeps;
      if (missingPlatformDeps.length > 0) status = 'broken';
    }
    out[w.name] = {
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
  return out;
}

export function readBinaryVersion(file, spawn = spawnSync, match = null) {
  try {
    const spec = spawnCommandSpec(file, ['--version']);
    const r = spawn(spec.cmd, spec.args, { encoding: 'utf8', timeout: 10_000, windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments });
    const text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
    if (match?.rejectVersionRe?.test(text)) return { rejected: true };
    if (r.error || (r.status !== 0 && r.status !== undefined)) {
      return match?.rejectVersionRe ? { rejected: true } : null;
    }
    const m = text.match(/(?:^|[^0-9A-Za-z])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/i);
    return m ? m[1] : null;
  } catch {
    return match?.rejectVersionRe ? { rejected: true } : null;
  }
}

export function detectBinaries(wanted, dirs, { env = process.env, readVersion = readBinaryVersion, platform = process.platform } = {}) {
  const out = {};
  const keyOf = (p) => (platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  for (const w of wanted) {
    const seen = new Set();
    const found = [];
    const match = w.match ?? null;
    const push = (file, source) => {
      const k = keyOf(file);
      if (seen.has(k)) return;
      seen.add(k);
      const probed = readVersion === readBinaryVersion ? readBinaryVersion(file, spawnSync, match) : readVersion(file, match);
      if (probed && typeof probed === 'object' && probed.rejected) return;
      found.push({ dir: file, version: typeof probed === 'string' ? probed : null, source });
    };
    const envKey = binaryEnvKey(w.name);
    if (env[envKey] && isFileSafe(env[envKey])) push(env[envKey], envKey);
    for (const d of prioritizeBinDirs(dirs, match?.preferDirs, platform)) {
      for (const file of findBinaries(d.path, w.name, platform)) {
        push(file, d.label);
      }
    }
    const exact = found.find((f) => f.version === w.version);
    const pick = exact ?? found[0] ?? null;
    let status = 'missing';
    if (pick) {
      const c = compareVersions(pick.version, w.version);
      status = c === 0 ? 'ok' : c === 1 ? 'newer' : c === -1 ? 'older' : 'unknown';
    }
    out[w.name] = {
      name: w.name,
      wanted: w.version,
      types: w.types,
      status,
      dir: pick?.dir ?? null,
      version: pick?.version ?? null,
      source: pick?.source ?? null,
      others: found.filter((f) => f !== pick).map((f) => ({ dir: f.dir, version: f.version, source: f.source })),
    };
  }
  return out;
}
