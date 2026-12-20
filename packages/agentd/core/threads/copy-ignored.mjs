import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { gitExec, isExcludedPath, isPathInCone, normExcludePath, normalizeScopeDirs } from './git.mjs';
import { relativeInside, resolveInside } from './paths.mjs';

const DEFAULT_RULES = ['.env', '.env.*'];
const MAX_CONFIG_FILE_BYTES = 1 * 1024 * 1024;
const COPY_TIMEOUT_MS = 2_500;
const SCAN_BATCH_SIZE = 200;

const HARD_BLACKLIST_DIRS = new Set([
  'node_modules',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.gradle',
  'vendor',
  'pods',
  '.git',
  '.hg',
  '.svn',
  'coverage',
  '.nyc_output',
]);

function stripScopePrefix(relPath, cleanScope) {
  const norm = String(relPath ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleanScope || cleanScope.length === 0) return norm;
  const cmp = process.platform === 'win32' ? norm.toLowerCase() : norm;
  for (const sd of cleanScope) {
    const sdCmp = process.platform === 'win32' ? sd.toLowerCase() : sd;
    if (cmp === sdCmp) return '';
    if (cmp.startsWith(`${sdCmp}/`)) return norm.slice(sd.length + 1);
  }
  return norm;
}

function hasBlacklistedSegment(relPath, cleanScope = null) {
  const tail = stripScopePrefix(relPath, cleanScope);
  if (!tail) return false;
  const segs = tail.split('/').filter(Boolean);
  return segs.some((s) => HARD_BLACKLIST_DIRS.has(s.toLowerCase()));
}

function globToRegex(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function compileIncludeRules(lines) {
  const rules = [];
  for (const raw of lines) {
    let line = String(raw ?? '').trim();
    if (!line || line.startsWith('#')) continue;
    let negated = false;
    if (line.startsWith('!')) {
      negated = true;
      line = line.slice(1).trim();
    }
    if (!line) continue;
    const dirOnly = line.endsWith('/');
    if (dirOnly) line = line.replace(/\/+$/, '');
    const anchored = line.startsWith('/');
    if (anchored) line = line.replace(/^\/+/, '');
    const hasSlash = line.includes('/');
    const body = globToRegex(line);
    let re;
    if (dirOnly) {
      re = anchored || hasSlash ? new RegExp(`^${body}/.*$`) : new RegExp(`^(?:.*/)?${body}/.*$`);
    } else if (anchored || hasSlash) {
      re = new RegExp(`^${body}(?:/.*)?$`);
    } else {
      re = new RegExp(`^(?:.*/)?${body}(?:/.*)?$`);
    }
    rules.push({ negated, re });
  }
  return rules;
}

function matchesIncludeRules(relPath, rules) {
  const norm = String(relPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  let matched = false;
  for (const rule of rules) {
    if (rule.re.test(norm)) matched = !rule.negated;
  }
  return matched;
}

function collectFilesInDir(repoRoot, relDir, out, deadline, budget, cleanScope = null, excludeSet = null) {
  if (Date.now() > deadline || budget.left <= 0) return;
  if (hasBlacklistedSegment(relDir, cleanScope) || isExcludedPath(relDir, excludeSet)) return;
  let absDir;
  try {
    absDir = resolveInside(repoRoot, relDir);
  } catch {
    return;
  }
  let entries;
  try {
    entries = readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (Date.now() > deadline || budget.left <= 0) return;
    budget.left -= 1;
    const childRel = relDir ? `${relDir}/${ent.name}` : ent.name;
    if (hasBlacklistedSegment(childRel, cleanScope) || isExcludedPath(childRel, excludeSet)) continue;
    if (ent.isDirectory()) {
      collectFilesInDir(repoRoot, childRel, out, deadline, budget, cleanScope, excludeSet);
    } else if (ent.isFile() || ent.isSymbolicLink()) {
      out.push(childRel);
    }
  }
}

function lstatExists(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function diskRelInRepo(repoRoot, rel) {
  if (!rel) return '';
  try {
    const full = join(repoRoot, rel);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) return rel;
    const canon = relativeInside(repoRoot, full);
    return canon === '.' ? '' : canon;
  } catch {
    return null;
  }
}

function collectConeScanPaths(repoRoot, cleanScope) {
  const normKey = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const ancestors = [''];
  const ancSeen = new Set(['']);
  for (const dir of cleanScope) {
    const parts = dir.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const anc = parts.slice(0, i).join('/');
      const key = normKey(anc);
      if (!ancSeen.has(key)) {
        ancSeen.add(key);
        ancestors.push(anc);
      }
    }
  }

  const scanPaths = [];
  const seen = new Set();
  const addPath = (p) => {
    if (!p || hasBlacklistedSegment(p, cleanScope)) return;
    const key = normKey(p);
    if (seen.has(key)) return;
    seen.add(key);
    scanPaths.push(p);
  };

  for (const anc of ancestors) {
    const exactAnc = anc ? diskRelInRepo(repoRoot, anc) : '';
    if (exactAnc === null) continue;
    const ancAbs = exactAnc ? join(repoRoot, exactAnc) : repoRoot;
    let entries;
    try {
      entries = readdirSync(ancAbs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name === '.git' || ent.isDirectory()) continue;
      const rel = exactAnc ? `${exactAnc}/${ent.name}` : ent.name;
      addPath(rel);
    }
  }

  for (const sd of cleanScope) {
    const diskSd = diskRelInRepo(repoRoot, sd);
    if (diskSd) addPath(diskSd);
  }

  return scanPaths;
}

export async function copyIgnoredConfigs(
  repoRoot,
  worktreeRoot,
  { timeoutMs = COPY_TIMEOUT_MS, scopeDirs = null, excludeDirs = [] } = {},
) {
  const copied = [];
  const warnings = [];
  const deadline = Date.now() + timeoutMs;
  const excludeSet = new Set((excludeDirs ?? []).map((p) => normExcludePath(p)).filter(Boolean));

  const includeFile = join(repoRoot, '.worktreeinclude');
  let ruleLines = DEFAULT_RULES;
  if (existsSync(includeFile)) {
    try {
      const safeInclude = resolveInside(repoRoot, '.worktreeinclude');
      if (statSync(safeInclude).isFile()) {
        ruleLines = readFileSync(safeInclude, 'utf8').split(/\r?\n/);
      }
    } catch (err) {
      warnings.push(`读取 .worktreeinclude 失败: ${err.message}`);
    }
  }
  const rules = compileIncludeRules(ruleLines);
  if (!rules.length) return { copied, warnings };

  const cleanScope = normalizeScopeDirs(scopeDirs);
  const isScoped = cleanScope.length > 0;
  const rawEntries = [];

  if (!isScoped) {
    const ignoredRes = await gitExec(
      ['--no-optional-locks', 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
      { cwd: repoRoot, timeoutMs, allowFail: true },
    );
    if (ignoredRes.code !== 0) {
      warnings.push(
        `扫描忽略配置文件失败: ${String(ignoredRes.stderr || ignoredRes.error?.message || 'unknown error').trim().slice(0, 160)}`,
      );
      return { copied, warnings };
    }
    for (const item of ignoredRes.stdout.split('\0').filter(Boolean)) rawEntries.push(item);
  } else {
    const scanPaths = collectConeScanPaths(repoRoot, cleanScope);
    if (scanPaths.length === 0) return { copied, warnings };
    for (let i = 0; i < scanPaths.length; i += SCAN_BATCH_SIZE) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        warnings.push('扫描忽略配置文件超时，已跳过剩余项');
        break;
      }
      const batch = scanPaths.slice(i, i + SCAN_BATCH_SIZE);
      const ignoredRes = await gitExec(
        ['--no-optional-locks', 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z', '--', ...batch],
        { cwd: repoRoot, env: { GIT_LITERAL_PATHSPECS: '1' }, timeoutMs: remainingMs, allowFail: true },
      );
      if (ignoredRes.code !== 0) {
        warnings.push(
          `扫描忽略配置文件失败: ${String(ignoredRes.stderr || ignoredRes.error?.message || 'unknown error').trim().slice(0, 160)}`,
        );
        return { copied, warnings };
      }
      for (const item of ignoredRes.stdout.split('\0').filter(Boolean)) rawEntries.push(item);
    }
  }

  const directFiles = [];
  const ignoredDirs = [];
  for (const raw of rawEntries) {
    const clean = raw.replace(/\\/g, '/');
    if (isScoped && !isPathInCone(clean, cleanScope)) continue;
    if (clean.endsWith('/')) {
      const dirRel = clean.replace(/\/+$/, '');
      if (!hasBlacklistedSegment(dirRel, cleanScope) && !isExcludedPath(dirRel, excludeSet)) ignoredDirs.push(dirRel);
    } else if (!hasBlacklistedSegment(clean, cleanScope) && !isExcludedPath(clean, excludeSet)) {
      directFiles.push(clean);
    }
  }

  const candidateFiles = [...directFiles];
  for (const dirRel of ignoredDirs) {
    if (Date.now() > deadline) {
      warnings.push('扫描忽略配置文件超时，已跳过剩余目录');
      break;
    }
    const perDirDeadline = Math.min(deadline, Date.now() + 400);
    collectFilesInDir(repoRoot, dirRel, candidateFiles, perDirDeadline, { left: 1000 }, cleanScope, excludeSet);
  }

  for (const rel of candidateFiles) {
    if (Date.now() > deadline) {
      warnings.push('拷贝忽略配置文件超时，已跳过剩余项');
      break;
    }
    if (hasBlacklistedSegment(rel, cleanScope) || isExcludedPath(rel, excludeSet)) continue;
    if (!matchesIncludeRules(rel, rules)) continue;
    try {
      const safeSrc = resolveInside(repoRoot, rel);
      const lst = lstatSync(join(repoRoot, rel));
      if (lst.isDirectory()) continue;
      const st = statSync(safeSrc);
      if (!st.isFile()) continue;
      if (st.size > MAX_CONFIG_FILE_BYTES) {
        warnings.push(`跳过过大配置文件 ${rel} (${Math.round(st.size / 1024)} KB)`);
        continue;
      }
      const parentRel = dirname(rel);
      const safeDestDir = parentRel === '.' ? worktreeRoot : resolveInside(worktreeRoot, parentRel);
      const destLeaf = join(safeDestDir, basename(rel));
      if (lstatExists(destLeaf)) continue;
      mkdirSync(safeDestDir, { recursive: true });
      copyFileSync(safeSrc, destLeaf);
      copied.push(rel);
    } catch (err) {
      warnings.push(`跳过配置文件 ${rel}: ${err.message}`);
    }
  }

  return { copied, warnings };
}
