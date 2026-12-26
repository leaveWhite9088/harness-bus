'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAIN_PACKAGE = '@leavewhite9088/harness-bus';
const REPO_URL = 'https://github.com/leaveWhite9088/harness-bus';
const DOCS_URL = `${REPO_URL}#readme`;
const INSTALL_COMMAND = `npm install -g ${MAIN_PACKAGE} && hbus init`;
const DEFAULT_DASHBOARD_PORT = 8787;

function pathEntries(env = process.env, platform = process.platform) {
  const pathKey = Object.keys(env || {}).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const raw = String(env?.[pathKey] ?? '');
  const sep = platform === 'win32' ? ';' : ':';
  return raw
    .split(sep)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
}

function candidateBinNames(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return ['hbus'];
  const rawExt = String(env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD');
  const exts = rawExt
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const preferred = ['.cmd', '.exe', '.bat'];
  const ordered = [...new Set([...preferred, ...exts])];
  return [...ordered.map((ext) => `hbus${ext}`), 'hbus'];
}

function defaultExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveHbusExecutable({ env = process.env, platform = process.platform, exists = defaultExists } = {}) {
  const dirs = pathEntries(env, platform);
  const names = candidateBinNames(platform, env);
  const joinPath = platform === 'win32' ? path.win32.join : path.posix.join;
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = joinPath(dir, name);
      if (exists(candidate)) {
        return { installed: true, command: 'hbus', path: candidate };
      }
    }
  }
  return { installed: false, command: null, path: null };
}

function normalizePort(raw, fallback = DEFAULT_DASHBOARD_PORT) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return fallback;
  return n;
}

function dashboardUrl(port = DEFAULT_DASHBOARD_PORT) {
  return `http://127.0.0.1:${normalizePort(port)}`;
}

function buildTerminalCommand(action, { port = DEFAULT_DASHBOARD_PORT } = {}) {
  const safePort = normalizePort(port);
  switch (action) {
    case 'install':
      return INSTALL_COMMAND;
    case 'ui':
      return `hbus ui --no-open --port ${safePort}`;
    case 'doctor':
      return 'hbus doctor';
    case 'ps':
      return 'hbus ps --watch';
    case 'init':
      return 'hbus init';
    case 'upgrade':
      return 'hbus upgrade';
    default:
      throw new Error(`Unsupported Harness Bus action: ${String(action)}`);
  }
}

async function probeDashboardHealth(port = DEFAULT_DASHBOARD_PORT, { fetchImpl = globalThis.fetch, timeoutMs = 1500 } = {}) {
  const safePort = normalizePort(port);
  const url = dashboardUrl(safePort);
  if (typeof fetchImpl !== 'function') {
    return { running: false, activeRuns: 0, threadCount: 0, url };
  }
  try {
    const res = await fetchImpl(`${url}/api/health`, {
      method: 'GET',
      headers: { 'x-harness-bus': '1', accept: 'application/json' },
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (!res?.ok) return { running: false, activeRuns: 0, threadCount: 0, url };
    const data = await res.json().catch(() => null);
    const valid = Boolean(data && (data.service === 'harness-bus' || (data.ok === true && Array.isArray(data.threads))));
    if (!valid) return { running: false, activeRuns: 0, threadCount: 0, url };
    const threads = Array.isArray(data.threads) ? data.threads : [];
    const activeRuns = threads.filter((t) => Boolean(t?.running || t?.busy)).length;
    return { running: true, activeRuns, threadCount: threads.length, url };
  } catch {
    return { running: false, activeRuns: 0, threadCount: 0, url };
  }
}

async function waitForDashboardReady(
  port = DEFAULT_DASHBOARD_PORT,
  { probe = probeDashboardHealth, timeoutMs = 12_000, intervalMs = 250, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {},
) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const status = await probe(port);
    if (status.running) return status;
    if (Date.now() >= deadline) return status;
    await sleep(intervalMs);
  }
}

function formatStatusBarState({ installed, dashboard }) {
  if (!installed) {
    return {
      text: '$(terminal) Harness Bus: 未安装',
      tooltip: '未检测到本地 hbus CLI。点击打开快捷菜单以查看安装引导或文档。',
    };
  }
  if (dashboard?.running) {
    const activeLabel = dashboard.activeRuns > 0 ? ` · ${dashboard.activeRuns} 运行中` : ' · 仪表盘在线';
    return {
      text: `$(radio-tower) Harness Bus${activeLabel}`,
      tooltip: `Harness Bus 本地仪表盘运行于 ${dashboard.url}（点击打开快捷菜单）`,
    };
  }
  return {
    text: '$(layers) Harness Bus',
    tooltip: 'Harness Bus 本地 CLI 已就绪（点击打开仪表盘、体检或查看活跃任务）',
  };
}

module.exports = {
  DEFAULT_DASHBOARD_PORT,
  DOCS_URL,
  INSTALL_COMMAND,
  MAIN_PACKAGE,
  REPO_URL,
  buildTerminalCommand,
  candidateBinNames,
  dashboardUrl,
  formatStatusBarState,
  normalizePort,
  pathEntries,
  probeDashboardHealth,
  resolveHbusExecutable,
  waitForDashboardReady,
};
