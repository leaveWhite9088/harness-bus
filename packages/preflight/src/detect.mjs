import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { binaryEnvKey, defaultBinDirs, findBinary, spawnCommandSpec } from '@harness-bus/drivers';
import { compareVersions } from './version.mjs';

export { binaryEnvKey, defaultBinDirs, findBinary };

export function dataDir() {
  if (process.env.AGENTD_DATA_DIR) return resolve(process.env.AGENTD_DATA_DIR);
  return join(homedir(), '.harness-bus');
}

export const manifestPath = () => process.env.AGENTD_CLIS_FILE || join(dataDir(), 'global', 'clis.json');

export const ownPrefix = () => join(dataDir(), 'global', 'tools');

export function globalRoot(node = process.execPath) {
  if (process.env.AGENTD_NODE_MODULES) return process.env.AGENTD_NODE_MODULES;
  try {
    // On Windows npm is npm.cmd, which only a shell can start; one command string, so no argument is passed through the shell.
    const r = process.platform === 'win32'
      ? spawnSync('npm.cmd root -g', [], { encoding: 'utf8', timeout: 20_000, shell: true, windowsHide: true })
      : spawnSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
    const out = String(r.stdout ?? '').trim().split(/\r?\n/).pop();
    if (r.status === 0 && out && existsSync(out)) return out;
  } catch {
  }
  // Windows puts global packages next to node.exe.
  const beside = join(dirname(node), 'node_modules');
  return existsSync(beside) ? beside : null;
}

export function defaultRoots(node = process.execPath) {
  const roots = [{ label: 'scaffold', path: join(ownPrefix(), 'node_modules') }];
  const g = globalRoot(node);
  if (g) roots.push({ label: 'global', path: g });
  return roots;
}

const OS_TOKENS = {
  win32: ['win32', 'windows'],
  darwin: ['darwin', 'macos'],
  linux: ['linux'],
};

const ALL_OS_RE = /(?:^|[-_/@])(win32|windows|darwin|macos|linux)(?:$|[-_])/i;
const ALL_ARCH_RE = /(?:^|[-_/@])(x64|arm64|ia32|amd64|aarch64)(?:$|[-_])/i;

function matchesCurrentPlatform(pkgName, platform, arch) {
  const osMatch = ALL_OS_RE.exec(pkgName);
  if (!osMatch) return false;
  const wantOs = OS_TOKENS[platform] ?? [platform];
  if (!wantOs.includes(osMatch[1].toLowerCase())) return false;
  const archMatch = ALL_ARCH_RE.exec(pkgName);
  if (!archMatch) return true;
  const a = archMatch[1].toLowerCase();
  const norm = a === 'amd64' ? 'x64' : a === 'aarch64' ? 'arm64' : a;
  return norm === arch;
}

function readJsonSafe(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isPkgPresent(pkgName, searchRoots) {
  for (const r of searchRoots) {
    if (r && existsSync(join(r, pkgName, 'package.json'))) return true;
  }
  return false;
}

export function findMissingPlatformDeps(pkgDir, rootDir = null, { platform = process.platform, arch = process.arch, env = process.env } = {}) {
  const missing = [];
  const checkOne = (dir, extraRoots) => {
    const json = readJsonSafe(join(dir, 'package.json'));
    if (!json || typeof json !== 'object') return json;
    if (json.name === '@openai/codex' && env?.CODEX_BINARY_PATH && existsSync(env.CODEX_BINARY_PATH)) {
      return json;
    }
    const optKeys = Object.keys(json.optionalDependencies ?? {});
    const platformKeys = optKeys.filter((k) => ALL_OS_RE.test(k));
    if (platformKeys.length > 0) {
      const wantKeys = platformKeys.filter((k) => matchesCurrentPlatform(k, platform, arch));
      if (wantKeys.length > 0) {
        const searchRoots = [join(dir, 'node_modules'), ...extraRoots];
        if (!wantKeys.some((k) => isPkgPresent(k, searchRoots))) {
          missing.push(...wantKeys);
        }
      }
    }
    return json;
  };

  const baseRoots = [join(pkgDir, 'node_modules'), rootDir].filter(Boolean);
  const top = checkOne(pkgDir, baseRoots);
  if (top?.dependencies && typeof top.dependencies === 'object') {
    for (const dep of Object.keys(top.dependencies)) {
      const depDir = [join(pkgDir, 'node_modules', dep), rootDir ? join(rootDir, dep) : null].find(
        (p) => p && existsSync(join(p, 'package.json')),
      );
      if (depDir) checkOne(depDir, [join(depDir, 'node_modules'), ...baseRoots]);
    }
  }
  return [...new Set(missing)];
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
    const found = roots.map((r) => ({ ...readPackage(r.path, w.name), rootPath: r.path, source: r.label })).filter((f) => f.dir);
    const exact = found.find((f) => f.version === w.version);
    const pick = exact ?? found[0] ?? null;
    let status = 'missing';
    let missingPlatformDeps = [];
    if (pick) {
      const c = compareVersions(pick.version, w.version);
      status = c === 0 ? 'ok' : c === 1 ? 'newer' : c === -1 ? 'older' : 'unknown';
      missingPlatformDeps = findMissingPlatformDeps(pick.dir, pick.rootPath, opts);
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

export function readBinaryVersion(file, spawn = spawnSync) {
  try {
    const spec = spawnCommandSpec(file, ['--version']);
    const r = spawn(spec.cmd, spec.args, { encoding: 'utf8', timeout: 10_000, windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments });
    if (r.error || (r.status !== 0 && r.status !== undefined)) return null;
    const text = `${r.stdout ?? ''}${r.status === 0 ? `\n${r.stderr ?? ''}` : ''}`;
    const m = text.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function detectBinaries(wanted, dirs, { env = process.env, readVersion = readBinaryVersion, platform = process.platform } = {}) {
  const out = {};
  const keyOf = (p) => (platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  for (const w of wanted) {
    const seen = new Set();
    const found = [];
    const push = (file, source) => {
      const k = keyOf(file);
      if (seen.has(k)) return;
      seen.add(k);
      found.push({ dir: file, version: readVersion(file), source });
    };
    const envKey = binaryEnvKey(w.name);
    if (env[envKey] && existsSync(env[envKey])) push(env[envKey], envKey);
    for (const d of dirs) {
      const file = findBinary(d.path, w.name, platform);
      if (file) push(file, d.label);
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
