import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAIN_PACKAGE = '@leavewhite9088/harness-bus';
const HERE = dirname(fileURLToPath(import.meta.url));
export const SKILLS_DIR = join(HERE, 'skills');

function pathDelimiter(platform = process.platform) {
  return platform === 'win32' ? ';' : ':';
}

function findPathKey(env = process.env) {
  for (const key of Object.keys(env ?? {})) {
    if (key.toLowerCase() === 'path') return key;
  }
  return 'PATH';
}

function getEnvPath(env = process.env) {
  const key = findPathKey(env);
  return String(env?.[key] ?? '');
}

function findExecutableOnPath(names, env = process.env, platform = process.platform) {
  const pathVal = getEnvPath(env);
  if (!pathVal) return null;
  for (const rawDir of pathVal.split(pathDelimiter(platform))) {
    const dir = rawDir.trim().replace(/^"(.*)"$/u, '$1');
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function hasGlobalHbus(env = process.env, platform = process.platform) {
  const names = platform === 'win32' ? ['hbus.exe', 'hbus.cmd', 'hbus.bat', 'hbus'] : ['hbus'];
  return Boolean(findExecutableOnPath(names, env, platform));
}

// OpenCode runs plugins inside a compiled Bun binary where process.execPath points to `opencode`,
// not Node.js. Always resolve a real Node.js executable for invoking the Node 22+ hbus CLI script.
export function resolveNodeExecutable({ env = process.env, platform = process.platform, execPath = process.execPath, isBun = typeof globalThis.Bun !== 'undefined' } = {}) {
  const override = String(env?.HBUS_NODE_BIN ?? '').trim();
  if (override && existsSync(override)) return override;
  const names = platform === 'win32' ? ['node.exe', 'node.cmd'] : ['node'];
  const onPath = findExecutableOnPath(names, env, platform);
  if (onPath) return onPath;
  if (!isBun && execPath && existsSync(execPath)) return execPath;
  return 'node';
}

export function resolveBundledHbus({ fromUrl = import.meta.url, platform = process.platform } = {}) {
  try {
    const req = createRequire(fromUrl);
    const pkgJson = req.resolve(`${MAIN_PACKAGE}/package.json`);
    const pkgRoot = dirname(pkgJson);
    const scriptPath = join(pkgRoot, 'bin', 'hbus.mjs');
    if (!existsSync(scriptPath)) return null;

    // Walk up from `@leavewhite9088/harness-bus` to its enclosing `node_modules/.bin` directory.
    const binDir = resolve(pkgRoot, '..', '..', '.bin');
    const shimNames = platform === 'win32' ? ['hbus.cmd', 'hbus.exe', 'hbus'] : ['hbus'];
    const hasBinShim = existsSync(binDir) && shimNames.some((n) => existsSync(join(binDir, n)));
    return {
      scriptPath,
      binDir: hasBinShim ? binDir : null,
    };
  } catch {
    return null;
  }
}

export function appendPathEntry(env, dir, platform = process.platform) {
  if (!dir) return;
  const sep = pathDelimiter(platform);
  const key = findPathKey(env);
  const current = String(env[key] ?? getEnvPath(process.env));
  const parts = current ? current.split(sep).filter(Boolean) : [];
  const norm = (p) => (platform === 'win32' ? p.replace(/[\\/]+$/u, '').toLowerCase() : p.replace(/\/+$/u, ''));
  const targetNorm = norm(dir);
  if (parts.some((p) => norm(p.replace(/^"(.*)"$/u, '$1')) === targetNorm)) {
    return;
  }
  env[key] = parts.length ? `${parts.join(sep)}${sep}${dir}` : dir;
}
