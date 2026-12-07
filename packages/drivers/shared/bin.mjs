import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

export const binaryEnvKey = (name) => `${String(name).toUpperCase().replace(/[^A-Z0-9]/g, '_')}_BIN`;

function quoteCmdArg(arg) {
  const s = String(arg ?? '');
  if (!s) return '""';
  const escaped = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  if (/[\s"&|<>^()%!]/.test(s)) return `"${escaped}"`;
  return s;
}

export function spawnCommandSpec(cmd, args = [], platform = process.platform) {
  const list = Array.isArray(args) ? args.map((a) => String(a)) : [];
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(cmd ?? ''))) {
    const cmdExe = process.env.ComSpec || 'cmd.exe';
    const cmdLine = [quoteCmdArg(cmd), ...list.map(quoteCmdArg)].join(' ');
    return { cmd: cmdExe, args: ['/d', '/s', '/c', `"${cmdLine}"`], windowsVerbatimArguments: true };
  }
  return { cmd, args: list, windowsVerbatimArguments: false };
}

export function defaultBinDirs(env = process.env, platform = process.platform) {
  if (env.AGENTD_BIN_PATH !== undefined) {
    return String(env.AGENTD_BIN_PATH)
      .split(delimiter)
      .filter(Boolean)
      .map((path) => ({ label: 'bin', path }));
  }
  const home = homedir();
  const seen = new Set();
  const keyOf = (p) => (platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  const dirs = [];
  const add = (label, path) => {
    if (!path) return;
    const k = keyOf(path);
    if (seen.has(k)) return;
    seen.add(k);
    dirs.push({ label, path });
  };
  for (const p of String(env.PATH ?? env.Path ?? '').split(delimiter)) if (p.trim()) add('PATH', p.trim());
  if (platform === 'win32') {
    const profile = env.USERPROFILE || home;
    add('local', env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'agy', 'bin') : join(profile, 'AppData', 'Local', 'agy', 'bin'));
    add('local', join(profile, '.grok', 'bin'));
    add('local', join(profile, '.local', 'bin'));
    add('local', env.APPDATA ? join(env.APPDATA, 'npm') : join(profile, 'AppData', 'Roaming', 'npm'));
    add('local', join(profile, '.volta', 'bin'));
  } else {
    const unixHome = env.HOME || home;
    add('local', join(unixHome, '.grok', 'bin'));
    add('local', join(unixHome, '.local', 'bin'));
    add('local', '/opt/homebrew/bin');
    add('local', '/usr/local/bin');
    add('local', join(unixHome, '.volta', 'bin'));
  }
  return dirs;
}

export function findBinary(dir, name, platform = process.platform) {
  const names = platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, name] : [name];
  for (const n of names) {
    const file = join(dir, n);
    try {
      if (!statSync(file).isFile()) continue;
      if (platform === 'win32') return file;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
    }
  }
  return null;
}

export function findBinaryInDirs(name, dirs = defaultBinDirs(), platform = process.platform) {
  for (const d of dirs) {
    const dir = typeof d === 'string' ? d : d?.path;
    if (!dir) continue;
    const file = findBinary(dir, name, platform);
    if (file) return file;
  }
  return null;
}
