import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { binaryEnvOverridesFor, cliBinaryDirs, cliNodeModuleDirs } from '@harness-bus/catalog';

export const binaryEnvKey = (name) => `${String(name).toUpperCase().replace(/[^A-Z0-9]/g, '_')}_BIN`;

export function binaryEnvKeys(name) {
  const primary = binaryEnvKey(name);
  const extras = binaryEnvOverridesFor(name);
  return extras.length ? [...new Set([primary, ...extras])] : [primary];
}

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
    const winCmd = String(cmd).replace(/\//g, '\\');
    const cmdLine = [escapeCmdExe(winCmd), ...list.map(quoteCmdArg)].join(' ');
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
  const voltaHome = String(env.VOLTA_HOME ?? '').trim() || join(baseHome, '.volta');
  for (const dir of cliBinaryDirs(env, baseHome, platform)) add('local', dir);
  if (platform === 'win32') {
    add('local', join(baseHome, '.local', 'bin'));
    add('local', env.APPDATA ? join(env.APPDATA, 'npm') : join(baseHome, 'AppData', 'Roaming', 'npm'));
    add('local', join(voltaHome, 'bin'));
  } else {
    const xdgBin = String(env.XDG_BIN_HOME ?? '').trim();
    const xdgData = String(env.XDG_DATA_HOME ?? '').trim();
    const npmPrefix = String(env.NPM_CONFIG_PREFIX || env.npm_config_prefix || '').trim();
    const pnpmHome = String(env.PNPM_HOME ?? '').trim();
    const bunInstall = String(env.BUN_INSTALL ?? '').trim() || join(baseHome, '.bun');
    const fnmMulti = String(env.FNM_MULTISHELL_PATH ?? '').trim();
    const fnmDir = String(env.FNM_DIR ?? '').trim();
    const miseData = String(env.MISE_DATA_DIR ?? '').trim() || (xdgData && isAbsolute(xdgData) ? join(xdgData, 'mise') : join(baseHome, '.local', 'share', 'mise'));
    const nvmBin = String(env.NVM_BIN ?? '').trim();
    const hbPrefix = String(env.HOMEBREW_PREFIX ?? '').trim();
    const nodeBinDir = platform === process.platform && process.execPath ? dirname(process.execPath) : null;
    if (xdgBin && isAbsolute(xdgBin)) add('local', xdgBin);
    add('local', join(baseHome, '.local', 'bin'));
    if (npmPrefix) add('local', join(npmPrefix, 'bin'));
    add('local', join(baseHome, '.npm-global', 'bin'));
    if (pnpmHome) add('local', pnpmHome);
    if (platform === 'darwin') add('local', join(baseHome, 'Library', 'pnpm'));
    add('local', join(baseHome, '.local', 'share', 'pnpm'));
    add('local', join(voltaHome, 'bin'));
    add('local', join(bunInstall, 'bin'));
    if (fnmMulti) add('local', join(fnmMulti, 'bin'));
    if (fnmDir) add('local', join(fnmDir, 'aliases', 'default', 'bin'));
    if (platform === 'darwin') add('local', join(baseHome, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin'));
    add('local', join(miseData, 'shims'));
    if (nvmBin) add('local', nvmBin);
    if (nodeBinDir && nodeBinDir !== '/usr/bin' && nodeBinDir !== '/usr/local/bin' && nodeBinDir !== '/opt/homebrew/bin') {
      add('local', nodeBinDir);
    }
    if (platform === 'darwin' && hbPrefix) add('local', join(hbPrefix, 'bin'));
    add('local', '/opt/homebrew/bin');
    add('local', '/usr/local/bin');
    add('local', '/usr/bin');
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
    for (const dir of cliNodeModuleDirs(env, profile, platform)) out.push(dir);
  } else {
    const unixHome = env.HOME || home;
    const nvmBin = String(env.NVM_BIN ?? '').trim();
    const fnmMulti = String(env.FNM_MULTISHELL_PATH ?? '').trim();
    const fnmDir = String(env.FNM_DIR ?? '').trim();
    const pnpmHome = String(env.PNPM_HOME ?? '').trim();
    const bunInstall = String(env.BUN_INSTALL ?? '').trim() || join(unixHome, '.bun');
    const hbPrefix = String(env.HOMEBREW_PREFIX ?? '').trim();
    if (node) out.push(join(dirname(dirname(node)), 'lib', 'node_modules'), join(dirname(node), 'node_modules'));
    if (nvmBin) out.push(join(dirname(nvmBin), 'lib', 'node_modules'));
    if (fnmMulti) out.push(join(fnmMulti, 'lib', 'node_modules'));
    if (fnmDir) out.push(join(fnmDir, 'aliases', 'default', 'lib', 'node_modules'));
    if (platform === 'darwin') {
      if (hbPrefix) out.push(join(hbPrefix, 'lib', 'node_modules'));
      out.push('/opt/homebrew/lib/node_modules');
      out.push(join(unixHome, 'Library', 'pnpm', 'global', '5', 'node_modules'));
      out.push(join(unixHome, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'lib', 'node_modules'));
    }
    if (pnpmHome) out.push(join(pnpmHome, 'global', '5', 'node_modules'));
    out.push(join(bunInstall, 'install', 'global', 'node_modules'));
    out.push('/usr/local/lib/node_modules', '/usr/lib/node_modules', join(unixHome, '.npm-global', 'lib', 'node_modules'));
    for (const dir of cliNodeModuleDirs(env, unixHome, platform)) out.push(dir);
  }
  for (const dir of String(env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':')) {
    const clean = cleanPathEntry(dir, platform);
    if (!clean) continue;
    out.push(platform === 'win32' ? join(clean, 'node_modules') : join(resolve(clean, '..'), 'lib', 'node_modules'));
  }
  return out;
}

export function probeNpmGlobalRoot({ env = process.env, platform = process.platform, timeout = 20_000, spawn = spawnSync, node = process.execPath } = {}) {
  const parse = (r) => {
    const out = String(r?.stdout ?? '').trim().split(/\r?\n/).pop();
    return r?.status === 0 && out && existsSync(out) ? out : null;
  };
  try {
    const r =
      platform === 'win32'
        ? spawn('npm.cmd root -g', [], { encoding: 'utf8', timeout, shell: true, windowsHide: true, env })
        : spawn('npm', ['root', '-g'], { encoding: 'utf8', timeout, windowsHide: true, env });
    const found = parse(r);
    if (found) return found;
    if (platform === 'win32') {
      const sibling = node ? join(dirname(node), 'npm.cmd') : null;
      if (sibling && existsSync(sibling)) {
        const spec = spawnCommandSpec(sibling, ['root', '-g'], 'win32');
        const alt = parse(spawn(spec.cmd, spec.args, { encoding: 'utf8', timeout, windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments, env }));
        if (alt) return alt;
      }
    } else if (r?.error?.code === 'ENOENT') {
      const candidates = [
        ...(platform === process.platform && node ? [join(dirname(node), 'npm')] : []),
        ...(platform === 'darwin' ? ['/opt/homebrew/bin/npm', '/usr/local/bin/npm'] : ['/usr/local/bin/npm', '/usr/bin/npm']),
      ];
      for (const bin of new Set(candidates)) {
        if (!existsSync(bin)) continue;
        const alt = parse(spawn(bin, ['root', '-g'], { encoding: 'utf8', timeout, windowsHide: true, env }));
        if (alt) return alt;
      }
    }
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
