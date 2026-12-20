import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteText, isManagedCliEnv, winCmdSpec } from './common.mjs';

export const PACKAGE_NAME = '@leavewhite9088/harness-bus';
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_NOTICE_COOLDOWN_MS = 12 * 60 * 60 * 1000;
const DEFAULT_REGISTRY_URL = `https://registry.npmjs.org/${PACKAGE_NAME}`;
const HERE = dirname(fileURLToPath(import.meta.url));
const HBUS_ENTRY = join(HERE, 'hbus.mjs');

export function detectInstallPrefix(pkgRoot, { packageName = PACKAGE_NAME, platform = process.platform } = {}) {
  const root = String(pkgRoot || '').replace(/[\\/]+$/, '');
  const name = String(packageName || '');
  if (!root || !name) return null;

  if (platform === 'win32') {
    const normRoot = root.replaceAll('/', '\\');
    const suffix = `\\node_modules\\${name.replaceAll('/', '\\')}`;
    if (!normRoot.toLowerCase().endsWith(suffix.toLowerCase())) return null;
    const prefix = normRoot.slice(0, -suffix.length);
    return prefix || null;
  }

  const suffix = `/lib/node_modules/${name}`;
  if (!root.endsWith(suffix)) return null;

  const prefix = root.slice(0, -suffix.length);
  return prefix || null;
}

export function buildUpgradeNpmArgs(target, { installPrefix = null, packageName = PACKAGE_NAME } = {}) {
  const packageTarget = `${packageName}@${target}`;
  return installPrefix ? ['install', '-g', '--prefix', installPrefix, packageTarget] : ['install', '-g', packageTarget];
}

function resolveDataDir(dataDir) {
  return dataDir || process.env.AGENTD_DATA_DIR || join(homedir(), '.harness-bus');
}

export function updateCacheFile(dataDir) {
  return join(resolveDataDir(dataDir), 'global', 'update-check.json');
}

function parseSemver(raw) {
  const s = String(raw || '').trim().replace(/^v/i, '');
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(s);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : [],
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) return nx > ny ? 1 : -1;
    if (nx !== null) return -1;
    if (ny !== null) return 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

function readUpdateCache({ dataDir } = {}) {
  const file = updateCacheFile(dataDir);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      checkedAt: Number(parsed.checkedAt) || 0,
      latest: typeof parsed.latest === 'string' ? parsed.latest : null,
      notifiedAt: Number(parsed.notifiedAt) || 0,
      notifiedVersion: typeof parsed.notifiedVersion === 'string' ? parsed.notifiedVersion : null,
    };
  } catch {
    return null;
  }
}

export function writeUpdateCache(record, { dataDir } = {}) {
  const prev = record.preserveNotified ? readUpdateCache({ dataDir }) : null;
  const notifiedAt = record.notifiedAt !== undefined ? Number(record.notifiedAt) || 0 : (prev?.notifiedAt ?? 0);
  const notifiedVersion =
    record.notifiedVersion !== undefined ? (record.notifiedVersion ?? null) : (prev?.notifiedVersion ?? null);
  const payload = {
    checkedAt: Number(record.checkedAt) || Date.now(),
    latest: record.latest ?? null,
    ...(notifiedAt > 0 ? { notifiedAt } : {}),
    ...(notifiedVersion ? { notifiedVersion } : {}),
  };
  atomicWriteText(updateCacheFile(dataDir), `${JSON.stringify(payload, null, 2)}\n`);
}

function getCachedUpdateNotice({ currentVersion, dataDir, now = Date.now(), intervalMs = CHECK_INTERVAL_MS } = {}) {
  const cache = readUpdateCache({ dataDir });
  const stale = !cache || !cache.checkedAt || now - cache.checkedAt >= intervalMs;
  const latest = cache?.latest ?? null;
  const hasUpdate = Boolean(latest && compareSemver(latest, currentVersion) > 0);
  return {
    hasUpdate,
    current: currentVersion,
    latest,
    checkedAt: cache?.checkedAt ?? 0,
    notifiedAt: cache?.notifiedAt ?? 0,
    notifiedVersion: cache?.notifiedVersion ?? null,
    stale,
  };
}

function fetchViaNpmView(timeoutMs) {
  try {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const spec = winCmdSpec(npmBin, ['view', PACKAGE_NAME, 'version']);
    const r = spawnSync(spec.cmd, spec.args, {
      encoding: 'utf8',
      timeout: Math.max(2000, timeoutMs),
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      windowsHide: true,
    });
    if (r.status === 0) {
      const latest = String(r.stdout || '').trim().split(/\r?\n/).pop()?.trim() || '';
      if (parseSemver(latest)) return { ok: true, latest };
    }
    const errText = `${r.stderr || ''}\n${r.stdout || ''}`;
    if (/E404|404 Not Found/i.test(errText)) return { ok: false, error: 'HTTP 404 (not published)' };
    return { ok: false, error: r.error?.code === 'ETIMEDOUT' ? 'timeout' : 'npm view failed' };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

async function fetchLatestVersion({ url, timeoutMs = 2500, fetchImpl } = {}) {
  const isCustomFetch = typeof fetchImpl === 'function';
  const doFetch = isCustomFetch ? fetchImpl : globalThis.fetch;
  const regBase = (process.env.npm_config_registry || '').replace(/\/+$/, '');
  const targetUrl = url || process.env.HBUS_UPDATE_URL || (regBase ? `${regBase}/${PACKAGE_NAME}` : DEFAULT_REGISTRY_URL);

  let directErr = 'fetch unavailable';
  if (typeof doFetch === 'function') {
    try {
      const res = await doFetch(targetUrl, {
        headers: { Accept: 'application/vnd.npm.install-v1+json, application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const data = await res.json();
        const latest =
          typeof data?.['dist-tags']?.latest === 'string'
            ? data['dist-tags'].latest.trim()
            : typeof data?.version === 'string'
              ? data.version.trim()
              : '';
        if (parseSemver(latest)) return { ok: true, latest };
        directErr = 'invalid version payload';
      } else {
        directErr = `HTTP ${res.status}`;
        if (res.status === 404) return { ok: false, error: 'HTTP 404 (not published)' };
      }
    } catch (e) {
      directErr = e?.name === 'AbortError' || e?.name === 'TimeoutError' ? 'timeout' : String(e?.message || e);
    }
  }

  // Fallback to npm CLI so user-configured proxy and custom .npmrc registry mirrors work seamlessly.
  if (!isCustomFetch && !url && !process.env.HBUS_UPDATE_URL) {
    const viaNpm = fetchViaNpmView(Math.max(4000, timeoutMs));
    if (viaNpm.ok || viaNpm.error.includes('404')) return viaNpm;
  }
  return { ok: false, error: directErr };
}

export async function checkForUpdate({
  currentVersion,
  dataDir,
  force = false,
  now = Date.now(),
  intervalMs = CHECK_INTERVAL_MS,
  url,
  timeoutMs = 3000,
  fetchImpl,
} = {}) {
  const cached = getCachedUpdateNotice({ currentVersion, dataDir, now, intervalMs });
  if (!force && !cached.stale) {
    return { ...cached, fromCache: true, ok: true };
  }
  const fetched = await fetchLatestVersion({ url, timeoutMs, fetchImpl });
  if (!fetched.ok) {
    if (!cached.checkedAt || now - cached.checkedAt >= intervalMs) {
      try {
        writeUpdateCache({ checkedAt: now, latest: cached.latest, preserveNotified: true }, { dataDir });
      } catch {
      }
    }
    return { ...cached, fromCache: true, ok: false, error: fetched.error };
  }
  try {
    writeUpdateCache({ checkedAt: now, latest: fetched.latest, preserveNotified: true }, { dataDir });
  } catch {
  }
  const hasUpdate = compareSemver(fetched.latest, currentVersion) > 0;
  return { hasUpdate, current: currentVersion, latest: fetched.latest, checkedAt: now, stale: false, fromCache: false, ok: true };
}

function formatUpdateNotice({ current, latest }) {
  return `💡 发现 Harness Bus 新版本 ${latest}（当前 ${current}），运行 "hbus upgrade" 即可一键无痛更新（刷新官方技能，自动保留个人 custom.md）。`;
}

const SKIP_NOTICE_COMMANDS = new Set(['upgrade', 'update', 'uninstall', 'stop', 'version', '__bg-update-check', 'ui']);

function resolveNoticeCooldownMs(override) {
  if (override !== undefined && override !== null) {
    const n = Number(override);
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_NOTICE_COOLDOWN_MS;
  }
  const envVal = process.env.HBUS_UPDATE_NOTICE_COOLDOWN_MS;
  if (envVal !== undefined && envVal !== '') {
    const n = Number(envVal);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return DEFAULT_NOTICE_COOLDOWN_MS;
}

export function maybeNotifyUpdate({
  currentVersion,
  dataDir,
  command,
  asJson = false,
  now = Date.now(),
  spawnBg = true,
  emitNotice = true,
  noticeCooldownMs,
} = {}) {
  if (asJson || SKIP_NOTICE_COMMANDS.has(command) || isManagedCliEnv()) return null;

  const info = getCachedUpdateNotice({ currentVersion, dataDir, now });
  const allowBg =
    spawnBg &&
    info.stale &&
    process.env.HBUS_NO_UPDATE_CHECK !== '1' &&
    !process.env.CI &&
    existsSync(HBUS_ENTRY);

  if (allowBg) {
    try {
      const child = spawn(process.execPath, [HBUS_ENTRY, '__bg-update-check'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: dataDir ? { ...process.env, AGENTD_DATA_DIR: dataDir } : process.env,
      });
      child.on('error', () => {});
      child.unref();
    } catch {
    }
  }

  if (!emitNotice || !info.hasUpdate) return null;
  const cooldownMs = resolveNoticeCooldownMs(noticeCooldownMs);
  if (cooldownMs > 0 && info.notifiedVersion === info.latest && info.notifiedAt > 0 && now - info.notifiedAt < cooldownMs) {
    return null;
  }
  try {
    writeUpdateCache(
      { checkedAt: info.checkedAt || now, latest: info.latest, notifiedAt: now, notifiedVersion: info.latest },
      { dataDir },
    );
  } catch {
  }
  return formatUpdateNotice(info);
}
