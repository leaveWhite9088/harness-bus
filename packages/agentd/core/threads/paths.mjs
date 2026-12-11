import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const isWin = process.platform === 'win32';
const normCmp = (p) => (isWin ? p.toLowerCase() : p);
const MAX_SYMLINK_HOPS = 40;

export function pathCompareKey(p) {
  const raw = String(p ?? '').trim();
  if (!raw) return '';
  let s = resolve(raw);
  try {
    s = realAnchor(s);
  } catch {
  }
  const cased = normCmp(s);
  const stripped = cased.replace(/[\\/]+$/, '');
  if (!stripped) return cased;
  if (isWin && /^[a-z]:$/i.test(stripped)) return `${stripped}\\`;
  return stripped;
}

export function samePath(a, b) {
  const ka = pathCompareKey(a);
  const kb = pathCompareKey(b);
  return Boolean(ka && kb && ka === kb);
}

export function stripWinLongPrefix(p, win = isWin) {
  if (!win) return p;
  const s = String(p ?? '');
  if (/^\\\\\?\\UNC\\/i.test(s)) return `\\\\${s.slice(8)}`;
  return s.replace(/^\\\\\?\\(?=[A-Za-z]:[\\/])/, '');
}

function nativeRealpath(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return realpathSync(p);
  }
}

export function realAnchor(p, hops = 0) {
  if (hops > MAX_SYMLINK_HOPS) {
    throw new Error(`too many symbolic link levels while resolving "${p}"`);
  }
  let cur = resolve(p);
  const tail = [];
  while (true) {
    let st = null;
    try {
      st = lstatSync(cur);
    } catch {
      st = null;
    }

    if (st) {
      if (st.isSymbolicLink()) {
        const rawTarget = stripWinLongPrefix(readlinkSync(cur));
        const linkAbs = isAbsolute(rawTarget) ? resolve(rawTarget) : resolve(dirname(cur), rawTarget);
        const nextPath = tail.length ? resolve(linkAbs, ...tail) : linkAbs;
        return realAnchor(nextPath, hops + 1);
      }
      let base = cur;
      try {
        base = nativeRealpath(cur);
      } catch {
      }
      return tail.length ? resolve(base, ...tail) : base;
    }

    const parent = dirname(cur);
    if (parent === cur) {
      return tail.length ? resolve(cur, ...tail) : cur;
    }
    tail.unshift(basename(cur));
    cur = parent;
  }
}

export function canonicalDir(dir) {
  const raw = String(dir ?? '').trim();
  if (!raw) throw new Error('a working directory (cwd) is required');
  const abs = resolve(raw);
  if (!existsSync(abs)) throw new Error(`working directory does not exist: ${abs}`);
  if (!statSync(abs).isDirectory()) throw new Error(`working path is not a directory: ${abs}`);
  try {
    return nativeRealpath(abs);
  } catch {
    return abs;
  }
}

const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function resolveInside(root, target = '.') {
  const realRoot = realAnchor(root);
  const raw = String(target ?? '.').trim() || '.';
  const candidate = isAbsolute(raw) ? resolve(raw) : resolve(realRoot, raw);
  const realTarget = realAnchor(candidate);
  const rel = relative(normCmp(realRoot), normCmp(realTarget));
  if (rel === '..' || rel.startsWith(`..${sep}`) || (isWin && rel.startsWith('../')) || isAbsolute(rel)) {
    throw new Error(`path "${raw}" escapes workspace root "${realRoot}"`);
  }
  return realTarget;
}

export function workspaceIdOf(root) {
  const canonicalRoot = realAnchor(root);
  const canon = normCmp(canonicalRoot).replace(/[\\/]+$/, '');
  const hash = createHash('sha1').update(canon).digest('hex').slice(0, 8);
  const slug = basename(canonicalRoot)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return `ws-${slug || 'dir'}-${hash}`;
}

export function threadIdForTopic(topic) {
  const trimmed = String(topic ?? '').trim();
  if (!trimmed) throw new Error('topic cannot be empty');
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(trimmed) && !trimmed.endsWith('.') && !WIN_RESERVED_RE.test(trimmed)) {
    return trimmed;
  }
  const hash = createHash('sha1').update(trimmed).digest('hex').slice(0, 10);
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_.]+$/g, '')
    .slice(0, 18)
    .replace(/[-_.]+$/g, '');
  const safePrefix = ascii && /^[a-z0-9]/.test(ascii) && !WIN_RESERVED_RE.test(ascii) ? ascii : '';
  return safePrefix ? `${safePrefix}-${hash.slice(0, 6)}` : `topic-${hash}`;
}

export function relativeInside(root, target) {
  const abs = resolveInside(root, target);
  const rel = relative(realAnchor(root), abs).split(sep).join('/');
  return rel || '.';
}
