import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const binaryEnvKey = (name) => `${String(name).toUpperCase().replace(/[^A-Z0-9]/g, '_')}_BIN`;

function escapeCmdExe(cmd) {
  const s = String(cmd ?? '');
  if (/[\r\n\0]/.test(s)) throw new Error('command path must not contain newlines or NUL bytes');
  if (!s) return '""';
  if (!/[\s"&|<>^()%!]/.test(s)) return s;
  if (!/["%!]/.test(s)) return `"${s.replace(/(\\+)$/, '$1$1')}"`;
  return s.replace(/([()%!^"<>&| ])/g, '^$1');
}

function quoteCmdArg(arg) {
  let s = String(arg ?? '');
  if (/[\r\n\0]/.test(s)) throw new Error('command argument must not contain newlines or NUL bytes');
  if (!s) return '""';
  if (!/[\s"&|<>^()%!;,=]/.test(s)) return s;
  if (!/["&|<>^()%!]/.test(s)) return `"${s.replace(/(\\+)$/, '$1$1')}"`;
  // Double-escape cmd.exe metacharacters (outer cmd /c + inner %* batch expansion) after MSVC quoting.
  s = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  s = `"${s}"`;
  s = s.replace(/([()%!^"<>&|])/g, '^$1');
  s = s.replace(/([()%!^"<>&|])/g, '^$1');
  return s;
}

export function spawnCommandSpec(cmd, args = [], platform = process.platform) {
  const list = Array.isArray(args) ? args.map((a) => String(a)) : [];
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(cmd ?? ''))) {
    const cmdExe = process.env.ComSpec || 'cmd.exe';
    const cmdLine = [escapeCmdExe(cmd), ...list.map(quoteCmdArg)].join(' ');
    return { cmd: cmdExe, args: ['/d', '/s', '/c', `"${cmdLine}"`], windowsVerbatimArguments: true };
  }
  return { cmd, args: list, windowsVerbatimArguments: false };
}

function cleanPathEntry(raw, platform) {
  const s = String(raw ?? '').trim();
  if (platform === 'win32' && s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).trim();
  }
  return s;
}

export function defaultBinDirs(env = process.env, platform = process.platform) {
  const pathSep = platform === 'win32' ? ';' : ':';
  if (env.AGENTD_BIN_PATH !== undefined) {
    return String(env.AGENTD_BIN_PATH)
      .split(pathSep)
      .map((p) => cleanPathEntry(p, platform))
      .filter(Boolean)
      .map((path) => ({ label: 'bin', path }));
  }
  const home = homedir();
  const seen = new Set();
  const keyOf = (p) => (platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  const dirs = [];
  const add = (label, path) => {
    const clean = cleanPathEntry(path, platform);
    if (!clean) return;
    const k = keyOf(clean);
    if (seen.has(k)) return;
    seen.add(k);
    dirs.push({ label, path: clean });
  };
  for (const p of String(env.PATH ?? env.Path ?? '').split(pathSep)) {
    const clean = cleanPathEntry(p, platform);
    if (clean) add('PATH', clean);
  }
  const baseHome = platform === 'win32' ? env.USERPROFILE || home : env.HOME || home;
  if (platform === 'win32') {
    add('local', env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'agy', 'bin') : join(baseHome, 'AppData', 'Local', 'agy', 'bin'));
    add('local', join(baseHome, '.grok', 'bin'));
    add('local', join(baseHome, '.stepcode', 'bin'));
    add('local', join(baseHome, '.local', 'bin'));
    add('local', env.APPDATA ? join(env.APPDATA, 'npm') : join(baseHome, 'AppData', 'Roaming', 'npm'));
    add('local', join(baseHome, '.volta', 'bin'));
  } else {
    add('local', join(baseHome, '.grok', 'bin'));
    add('local', join(baseHome, '.stepcode', 'bin'));
    add('local', join(baseHome, '.local', 'bin'));
    add('local', '/opt/homebrew/bin');
    add('local', '/usr/local/bin');
    add('local', join(baseHome, '.volta', 'bin'));
  }
  return dirs;
}

export function fallbackNodeModuleRoots(node = process.execPath, { env = process.env, platform = process.platform, home = homedir() } = {}) {
  const out = [];
  const npmPrefix = env.NPM_CONFIG_PREFIX || env.npm_config_prefix;
  if (npmPrefix) out.push(platform === 'win32' ? join(npmPrefix, 'node_modules') : join(npmPrefix, 'lib', 'node_modules'));
  if (platform === 'win32') {
    const profile = env.USERPROFILE || home;
    out.push(env.APPDATA ? join(env.APPDATA, 'npm', 'node_modules') : join(profile, 'AppData', 'Roaming', 'npm', 'node_modules'));
    if (node) out.push(join(dirname(node), 'node_modules'));
  } else {
    const unixHome = env.HOME || home;
    if (node) out.push(join(dirname(dirname(node)), 'lib', 'node_modules'), join(dirname(node), 'node_modules'));
    if (platform === 'darwin') out.push('/opt/homebrew/lib/node_modules');
    out.push('/usr/local/lib/node_modules', join(unixHome, '.npm-global', 'lib', 'node_modules'));
  }
  return out;
}

export function probeNpmGlobalRoot({ env = process.env, platform = process.platform, timeout = 20_000, spawn = spawnSync } = {}) {
  try {
    const r =
      platform === 'win32'
        ? spawn('npm.cmd root -g', [], { encoding: 'utf8', timeout, shell: true, windowsHide: true, env })
        : spawn('npm', ['root', '-g'], { encoding: 'utf8', timeout, windowsHide: true, env });
    const out = String(r.stdout ?? '').trim().split(/\r?\n/).pop();
    if (r.status === 0 && out && existsSync(out)) return out;
  } catch {}
  return null;
}

export function prioritizeBinDirs(dirs = [], preferDirs = [], platform = process.platform) {
  if (!Array.isArray(preferDirs) || preferDirs.length === 0) return dirs;
  const norm = (p) => {
    const s = String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    return platform === 'win32' ? s.toLowerCase() : s;
  };
  const suffixes = preferDirs.map((s) => norm(s).replace(/^\/+/, '')).filter(Boolean);
  if (!suffixes.length) return dirs;
  const isPreferred = (entry) => {
    const p = norm(typeof entry === 'string' ? entry : entry?.path);
    return suffixes.some((suf) => p === suf || p.endsWith(`/${suf}`));
  };
  const preferred = [];
  const rest = [];
  for (const d of dirs) (isPreferred(d) ? preferred : rest).push(d);
  return [...preferred, ...rest];
}

export function findBinaries(dir, name, platform = process.platform) {
  const names = platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name];
  const found = [];
  for (const n of names) {
    const file = join(dir, n);
    try {
      if (!statSync(file).isFile()) continue;
      if (platform !== 'win32') accessSync(file, constants.X_OK);
      found.push(file);
    } catch {}
  }
  return found;
}

export function findBinary(dir, name, platform = process.platform) {
  return findBinaries(dir, name, platform)[0] ?? null;
}

export function findBinaryInDirs(name, dirs = defaultBinDirs(), platform = process.platform, opts = {}) {
  const ordered = prioritizeBinDirs(dirs, opts?.preferDirs, platform);
  for (const d of ordered) {
    const dir = typeof d === 'string' ? d : d?.path;
    if (!dir) continue;
    for (const file of findBinaries(dir, name, platform)) {
      if (!opts?.filter || opts.filter(file)) return file;
    }
  }
  return null;
}
