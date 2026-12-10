import { existsSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { WORKSPACES_DIR, atomicWriteJson } from '../base/index.mjs';

const DEFAULT_ISOLATION_CONFIG = Object.freeze({
  symlinkDirs: [],
  setup: null,
  cleanup: null,
  hookTimeoutSec: 120,
  cooldownHours: 24,
  ttlDays: 7,
});

const FORBIDDEN_SYMLINK_DIRS = new Set(['.git', '.hg', '.svn']);

function configFile(workspaceId) {
  return join(WORKSPACES_DIR, workspaceId, 'isolation.json');
}

function normalizeSymlinkDir(raw) {
  const input = String(raw ?? '').trim();
  if (!input || isAbsolute(input) || /^[a-zA-Z]:/.test(input) || input.startsWith('\\\\') || input.includes('\0')) {
    throw new Error(`非法快捷链接目录（必须为相对路径）: "${raw}"`);
  }
  const s = input.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!s || s === '.') throw new Error(`非法快捷链接目录: "${raw}"`);
  const segs = s.split('/');
  if (segs.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes(':') || FORBIDDEN_SYMLINK_DIRS.has(seg.toLowerCase()))) {
    throw new Error(`非法快捷链接目录（禁止越界或版本库内部目录）: "${raw}"`);
  }
  return s;
}

function normalizeHookCommand(raw, label) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.length > 2000) throw new Error(`${label} 钩子命令长度不能超过 2000 字符`);
    return trimmed;
  }
  if (Array.isArray(raw)) {
    const parts = raw.map((x) => String(x ?? '')).filter((x) => x.length > 0);
    if (!parts.length) return null;
    return parts;
  }
  throw new Error(`${label} 钩子必须为命令字符串或参数数组`);
}

function clampInt(val, min, max, fallback, label) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${label} 必须为 ${min}..${max} 之间的整数`);
  }
  return n;
}

function normalizeIsolationConfig(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('工作区私有隔离配置必须为对象');
  }
  const symlinkRaw = Array.isArray(raw.symlinkDirs) ? raw.symlinkDirs : [];
  const symlinkDirs = [...new Set(symlinkRaw.map((d) => normalizeSymlinkDir(d)))];
  const setup = normalizeHookCommand(raw.setup, 'setup');
  const cleanup = normalizeHookCommand(raw.cleanup, 'cleanup');
  const hookTimeoutSec = clampInt(raw.hookTimeoutSec, 5, 600, DEFAULT_ISOLATION_CONFIG.hookTimeoutSec, 'hookTimeoutSec');
  const cooldownHours = clampInt(raw.cooldownHours, 1, 720, DEFAULT_ISOLATION_CONFIG.cooldownHours, 'cooldownHours');
  const ttlDays = clampInt(raw.ttlDays, 1, 90, DEFAULT_ISOLATION_CONFIG.ttlDays, 'ttlDays');
  return { symlinkDirs, setup, cleanup, hookTimeoutSec, cooldownHours, ttlDays };
}

export function readWorkspaceIsolationConfig(workspaceId) {
  if (!workspaceId) return { ...DEFAULT_ISOLATION_CONFIG, symlinkDirs: [] };
  const file = configFile(workspaceId);
  if (!existsSync(file)) return { ...DEFAULT_ISOLATION_CONFIG, symlinkDirs: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return normalizeIsolationConfig(parsed);
  } catch {
    return { ...DEFAULT_ISOLATION_CONFIG, symlinkDirs: [] };
  }
}

export function writeWorkspaceIsolationConfig(workspaceId, patch = {}, { reset = false } = {}) {
  if (!workspaceId) throw new Error('workspaceId is required');
  const file = configFile(workspaceId);
  if (reset) {
    try {
      rmSync(file, { force: true });
    } catch {
    }
    return { ...DEFAULT_ISOLATION_CONFIG, symlinkDirs: [] };
  }
  const cur = readWorkspaceIsolationConfig(workspaceId);
  const merged = {
    symlinkDirs: patch.symlinkDirs !== undefined ? patch.symlinkDirs : cur.symlinkDirs,
    setup: patch.setup !== undefined ? patch.setup : cur.setup,
    cleanup: patch.cleanup !== undefined ? patch.cleanup : cur.cleanup,
    hookTimeoutSec: patch.hookTimeoutSec !== undefined ? patch.hookTimeoutSec : cur.hookTimeoutSec,
    cooldownHours: patch.cooldownHours !== undefined ? patch.cooldownHours : cur.cooldownHours,
    ttlDays: patch.ttlDays !== undefined ? patch.ttlDays : cur.ttlDays,
  };
  const clean = normalizeIsolationConfig(merged);
  atomicWriteJson(file, clean);
  return clean;
}

export function removeWorkspaceIsolationConfig(workspaceId) {
  if (!workspaceId) return;
  try {
    rmSync(configFile(workspaceId), { force: true });
  } catch {
  }
}
