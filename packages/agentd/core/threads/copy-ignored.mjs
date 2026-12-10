import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { gitExec } from './git.mjs';
import { resolveInside } from './paths.mjs';

const DEFAULT_RULES = ['.env', '.env.*'];
const MAX_CONFIG_FILE_BYTES = 1 * 1024 * 1024;
const COPY_TIMEOUT_MS = 2_500;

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

function hasBlacklistedSegment(relPath) {
  const segs = String(relPath ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean);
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

function collectFilesInDir(repoRoot, relDir, out, deadline, budget) {
  if (Date.now() > deadline || budget.left <= 0) return;
  if (hasBlacklistedSegment(relDir)) return;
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
    if (hasBlacklistedSegment(childRel)) continue;
    if (ent.isDirectory()) {
      collectFilesInDir(repoRoot, childRel, out, deadline, budget);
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

export async function copyIgnoredConfigs(repoRoot, worktreeRoot, { timeoutMs = COPY_TIMEOUT_MS } = {}) {
  const copied = [];
  const warnings = [];
  const deadline = Date.now() + timeoutMs;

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

  const ignoredRes = await gitExec(
    ['--no-optional-locks', 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
    { cwd: repoRoot, timeoutMs, allowFail: true },
  );
  if (ignoredRes.code !== 0) {
    warnings.push(`扫描忽略配置文件失败: ${String(ignoredRes.stderr || 'unknown error').trim().slice(0, 160)}`);
    return { copied, warnings };
  }

  const directFiles = [];
  const ignoredDirs = [];
  for (const raw of ignoredRes.stdout.split('\0').filter(Boolean)) {
    const clean = raw.replace(/\\/g, '/');
    if (clean.endsWith('/')) {
      const dirRel = clean.replace(/\/+$/, '');
      if (!hasBlacklistedSegment(dirRel)) ignoredDirs.push(dirRel);
    } else if (!hasBlacklistedSegment(clean)) {
      directFiles.push(clean);
    }
  }

  // Process direct ignored files first (e.g. root .env*) so large ignored directories can never starve them.
  const candidateFiles = [...directFiles];
  for (const dirRel of ignoredDirs) {
    if (Date.now() > deadline) {
      warnings.push('扫描忽略配置文件超时，已跳过剩余目录');
      break;
    }
    const perDirDeadline = Math.min(deadline, Date.now() + 400);
    collectFilesInDir(repoRoot, dirRel, candidateFiles, perDirDeadline, { left: 1000 });
  }

  for (const rel of candidateFiles) {
    if (Date.now() > deadline) {
      warnings.push('拷贝忽略配置文件超时，已跳过剩余项');
      break;
    }
    if (hasBlacklistedSegment(rel)) continue;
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
