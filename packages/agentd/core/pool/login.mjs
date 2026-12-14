import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultBinDirs, findBinaryInDirs, packageBin, spawnCommandSpec } from '@harness-bus/drivers';
import { killTree, waitForProcessExit } from '../base/index.mjs';
import { AGENTS, currentInstall } from '../env/index.mjs';

const ANSI_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\r/g;
const LINE_DECOR_RE = /^[│┃|◇◆●○▪▸›>─┌└├┤┬┴┼\s]+/;
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const INLINE_CODE_RE = /(?:one-time\s+code|user[\s_-]*code|confirm\s+this\s+code|enter(?:\s+this)?(?:\s+one-time)?\s+code|device\s+code|\bcode)\b[^:\r\n]*[:：]\s*([A-Za-z0-9][A-Za-z0-9-]{3,23})\b/i;
const CODE_PROMPT_RE = /(?:one-time\s+code|confirm\s+this\s+code|enter\s+(?:this\s+)?(?:one-time\s+)?code|device\s+code|\bcode\b)/i;
const EXPIRY_RE = /\bexpires?\s+in\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hour|hours)\b/i;
const INTERACTIVE_RE = /\b(?:requires an interactive terminal|not a tty|tty required|raw mode is not supported)\b/i;
const AUTH_URL_HINT_RE = /device|oauth|authorize|login|auth|user_code/i;
const CALLBACK_PARAM_RE = /^(?:redirect_uri|callback|callback_url|return_to|next)$/i;
const QR_IMAGE_LINE_RE = /^[ \t]*QR_IMAGE=[ \t]*(\S[^\n]*?)[ \t]*\n/m;
const QR_IMAGE_EOF_RE = /^[ \t]*QR_IMAGE=[ \t]*(\S[^\n]*?)[ \t]*$/m;
const ALREADY_LOGGED_IN_RE = /already\s+logged\s*in|登录成功|账号已通过验证|(?<![未无没不])已登录/i;
const NOT_LOGGED_IN_RE = /\b(?:not\s+logged\s*in|login[_ ]required)\b|未登录|未检测到/i;

const ACTIVE = new Set(['starting', 'waiting']);
const DEFAULT_CAPTURE_MS = 20_000;
const DEFAULT_EXPIRY_SEC = 600;
const MIN_EXPIRY_SEC = 60;
const MAX_EXPIRY_SEC = 1_800;
const MAX_BUF = 65_536;

const clamp = (raw, fallback, min, max) => (Number.isFinite(Number(raw)) ? Math.min(max, Math.max(min, Math.round(Number(raw)))) : fallback);
const stripAnsi = (s) => String(s ?? '').replace(ANSI_RE, '');
const isDeviceCode = (tok) => /^[A-Z0-9]{3,8}(?:-[A-Z0-9]{2,8})+$/.test(tok) || /^(?=[A-Z0-9]{6,12}$)(?=.*[0-9])[A-Z0-9]+$/.test(tok);

const requireCli = (cli) => {
  const key = String(cli ?? '').trim();
  if (!AGENTS[key]) throw new Error(`未知 CLI "${key}"；可选: ${Object.keys(AGENTS).join(', ')}`);
  return key;
};

const isLoopbackHost = (host) => {
  const h = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0' || h.endsWith('.localhost');
};

const hasLoopbackParam = (urlObj) =>
  [...urlObj.searchParams.entries()].some(([k, v]) => {
    if (!CALLBACK_PARAM_RE.test(k)) return false;
    try { return isLoopbackHost(new URL(v).hostname); } catch { return /(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?/i.test(v); }
  });

export const supportedDeviceLoginClis = () =>
  Object.values(AGENTS).filter((a) => Boolean(a.driver?.auth?.deviceLogin)).map((a) => a.type);

export function sanitizeLoginError(raw, fallback = '设备码登录启动失败') {
  const lines = stripAnsi(raw)
    .replace(URL_RE, '[redacted-url]')
    .replace(/\b(?:user_code|challenge|machine_token|token|code)=[^\s&"']+/gi, '[redacted]')
    .split('\n')
    .map((l) => l.replace(LINE_DECOR_RE, '').trim())
    .filter(Boolean);
  if (!lines.length) return fallback;
  const tail = lines.slice(-2).join(' | ');
  return tail.length > 240 ? `${tail.slice(0, 237)}...` : tail;
}

export function parseDeviceLoginOutput(rawText, { requiresCode = true, qrImage = false, requireQrNewline = false } = {}) {
  const text = stripAnsi(rawText);
  const lines = text.split('\n').map((l) => l.replace(LINE_DECOR_RE, '').trim()).filter(Boolean);

  let loopbackDetected = false;
  const urls = [];
  for (const m of text.matchAll(URL_RE)) {
    const raw = m[0].replace(/[.,;:!?]+$/, '');
    let parsed;
    try { parsed = new URL(raw); } catch { continue; }
    if (isLoopbackHost(parsed.hostname) || hasLoopbackParam(parsed)) loopbackDetected = true;
    else if (parsed.protocol === 'https:') urls.push({ raw, parsed });
  }

  const chosen = urls.find((u) => AUTH_URL_HINT_RE.test(u.raw)) ?? urls[0] ?? null;
  let userCode = null;
  if (requiresCode !== false) {
    const qCode = chosen?.parsed.searchParams.get('user_code')?.trim() ?? '';
    if (qCode && isDeviceCode(qCode.toUpperCase())) userCode = qCode;
    for (let i = 0; !userCode && i < lines.length; i += 1) {
      const m = INLINE_CODE_RE.exec(lines[i]);
      if (m && isDeviceCode(m[1])) userCode = m[1];
    }
    for (let i = 0; !userCode && i < lines.length; i += 1) {
      if (!CODE_PROMPT_RE.test(lines[i])) continue;
      for (let j = i + 1; j <= Math.min(lines.length - 1, i + 2); j += 1) {
        if (isDeviceCode(lines[j])) { userCode = lines[j]; break; }
      }
    }
  }

  let qrImagePath = null;
  if (qrImage) {
    const m = (requireQrNewline ? QR_IMAGE_LINE_RE : QR_IMAGE_EOF_RE).exec(text);
    const candidate = m ? m[1].trim() : '';
    if (candidate && !/[\r\n\0]/.test(candidate)) qrImagePath = candidate;
  }

  const exp = EXPIRY_RE.exec(text);
  const expNum = exp ? Number(exp[1]) : NaN;
  const unit = exp ? exp[2][0].toLowerCase() : '';
  const expiresInSec = Number.isFinite(expNum) && expNum > 0 ? Math.round(expNum * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1)) : null;

  return { url: chosen?.raw ?? null, userCode, qrImage: qrImagePath, expiresInSec, loopbackDetected, interactiveError: INTERACTIVE_RE.test(text) };
}

function checkOption(name, raw) {
  const v = String(raw ?? '').trim();
  if (!v || v.length > 120 || v.startsWith('-') || /[\r\n\0]/.test(v)) throw new Error(`参数 ${name} 格式无效`);
  return v;
}

function resolveCommand(spec, install, env) {
  if (spec.pkg && spec.entry) {
    const dir = install?.dir?.(spec.pkg);
    const entry = dir ? join(dir, spec.entry) : null;
    return entry && existsSync(entry) ? { cmd: install.node, args: [entry, ...(spec.args ?? [])] } : null;
  }
  if (spec.pkg && spec.bin) {
    const dir = install?.dir?.(spec.pkg);
    const target = dir ? packageBin(dir, spec.bin, spec.fallback) : null;
    if (!target || !existsSync(target)) return null;
    return /\.(?:m?js|cjs)$/i.test(target)
      ? { cmd: install.node, args: [target, ...(spec.args ?? [])] }
      : { cmd: target, args: [...(spec.args ?? [])] };
  }
  const binName = spec.bin || spec.optionalBin;
  const bin = binName ? (install?.bin?.(binName) ?? (spec.optionalBin ? findBinaryInDirs(binName, defaultBinDirs(env)) : null)) : null;
  return bin ? { cmd: bin, args: [...(spec.args ?? [])] } : null;
}

export function buildDeviceLoginInvocation(cli, { region, provider, method } = {}, { install = currentInstall(), env = process.env } = {}) {
  const key = requireCli(cli);
  const entry = AGENTS[key];
  const driver = entry.driver;
  const spec = driver?.auth?.deviceLogin;
  if (!spec) {
    const hints = [
      driver?.auth?.login ? `请在交互终端运行 "${driver.auth.login}" 完成官方登录` : null,
      driver?.provider ? '或通过 "hbus ui" / "hbus provider add" 配置第三方渠道' : null,
    ].filter(Boolean);
    throw new Error(`${key} 暂不支持无头设备码登录交接${hints.length ? `（${hints.join('，')}）` : ''}。当前支持设备码登录的工具: ${supportedDeviceLoginClis().join(', ')}`);
  }

  const extraArgs = [];
  const options = {};
  if (region != null && String(region).trim() !== '') {
    if (!spec.regionFlag || !spec.regions?.length) throw new Error(`${key} 不支持 --region 参数`);
    const r = checkOption('--region', region);
    if (!spec.regions.includes(r)) throw new Error(`${key} 的 --region 仅支持: ${spec.regions.join(', ')}`);
    extraArgs.push(spec.regionFlag, r);
    options.region = r;
  }

  const hasProv = provider != null && String(provider).trim() !== '';
  const hasMethod = method != null && String(method).trim() !== '';
  if (hasProv || hasMethod || (spec.providerFlag && spec.defaultPreset)) {
    if (!spec.providerFlag) throw new Error(`${key} 不支持 --provider / --method 参数`);
    const p = hasProv ? checkOption('--provider', provider) : spec.presets?.[spec.defaultPreset]?.provider;
    if (!p) throw new Error(`${key} 指定 --method 时需要同时提供 --provider`);
    const m = hasMethod ? checkOption('--method', method) : (spec.presets?.[p]?.method ?? null);
    if (!m && spec.methodFlag) {
      const presets = Object.keys(spec.presets ?? {});
      throw new Error(`${key} 指定 --provider ${p} 时请同时传入非交互登录方式 --method <方式>${presets.length ? `（默认预设支持: ${presets.join(', ')}）` : ''}`);
    }
    extraArgs.push(spec.providerFlag, p);
    options.provider = p;
    if (m && spec.methodFlag) { extraArgs.push(spec.methodFlag, m); options.method = m; }
  }

  const base = resolveCommand(spec, install, env);
  if (!base) throw new Error(spec.missingHint || `${key} 尚未安装或找不到可执行文件，无法发起设备码登录`);
  return {
    cli: key,
    label: entry.label,
    cmd: base.cmd,
    args: [...base.args, ...extraArgs],
    env: { ...(spec.env ?? {}) },
    suppressBrowserPath: Boolean(spec.suppressBrowserPath),
    requiresCode: spec.requiresCode !== false,
    qrImage: Boolean(spec.qrImage),
    options,
  };
}

export function createDeviceLoginManager() {
  const attempts = new Map();

  const snapshot = (rec) => {
    if (!rec) return null;
    return {
      cli: rec.cli,
      label: rec.label,
      state: rec.state,
      requiresCode: rec.requiresCode,
      startedAt: rec.startedAt,
      ...(Object.keys(rec.options).length ? { options: { ...rec.options } } : {}),
      ...(rec.state === 'waiting'
        ? {
            ...(rec.url ? { url: rec.url } : {}),
            ...(rec.userCode ? { userCode: rec.userCode } : {}),
            ...(rec.qrImage ? { qrImage: rec.qrImage } : {}),
            expiresInSec: rec.expiresInSec,
            expiresAt: rec.expiresAt,
            remainingSec: Math.max(0, Math.ceil((rec.expiresAtMs - Date.now()) / 1000)),
          }
        : rec.finishedAt
          ? { finishedAt: rec.finishedAt }
          : {}),
      ...(rec.detail ? { detail: rec.detail } : {}),
      ...(rec.error ? { error: rec.error } : {}),
    };
  };

  const notifyWaiters = (rec) => {
    for (const w of [...rec.waiters]) {
      clearTimeout(w.timer);
      rec.waiters.delete(w);
      w.resolve({ ...snapshot(rec), timedOut: false });
    }
  };

  const rmTemp = (rec) => {
    if (!rec.emptyPathDir) return;
    const dir = rec.emptyPathDir;
    rec.emptyPathDir = null;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  };

  const terminate = async (rec) => {
    if (!rec.child || rec.closed) return;
    const pid = rec.child.pid;
    try { killTree(rec.child); } catch {}
    await Promise.race([rec.closePromise, pid ? waitForProcessExit(pid, 3_000, 40) : Promise.resolve(true)]).catch(() => {});
  };

  const transition = (rec, state, { error = null, detail = null, kill = false } = {}) => {
    if (!ACTIVE.has(rec.state)) return Promise.resolve();
    rec.state = state;
    rec.finishedAt = new Date().toISOString();
    rec.error = error;
    rec.detail = detail;
    clearTimeout(rec.captureTimer);
    clearTimeout(rec.expiryTimer);
    rec.url = null;
    rec.userCode = null;
    rec.qrImage = null;
    rec.rawOutput = '';
    const failStart = rec.failStart;
    rec.failStart = null;
    const settle = () => {
      if (failStart && state !== 'succeeded') failStart(error || detail || `${rec.cli} 登录已终止 (${state})`);
      notifyWaiters(rec);
    };
    return kill ? terminate(rec).finally(settle) : Promise.resolve(settle());
  };

  async function start({ cli, region, provider, method, timeoutSec, captureTimeoutMs = DEFAULT_CAPTURE_MS, maxWaitMs, install = currentInstall(), env = process.env } = {}) {
    const inv = buildDeviceLoginInvocation(cli, { region, provider, method }, { install, env });
    const existing = attempts.get(inv.cli);
    if (existing && ACTIVE.has(existing.state)) {
      throw new Error(`${inv.cli} 已有进行中的设备码登录（状态: ${existing.state}），请运行 "hbus auth status ${inv.cli}" 查看进度，或先运行 "hbus auth cancel ${inv.cli}" 取消后再重新发起`);
    }

    const rec = { cli: inv.cli, label: inv.label, state: 'starting', requiresCode: inv.requiresCode, expectQrImage: Boolean(inv.qrImage), qrImage: null, options: inv.options, startedAt: new Date().toISOString(), rawOutput: '', closed: false, closePromise: Promise.resolve(), waiters: new Set() };
    attempts.set(inv.cli, rec);

    let child;
    const childEnv = { ...env, ...inv.env };
    try {
      const spawnSpec = spawnCommandSpec(inv.cmd, inv.args);
      if (inv.suppressBrowserPath) {
        rec.emptyPathDir = mkdtempSync(join(tmpdir(), 'hbus-nobrowser-'));
        for (const k of Object.keys(childEnv)) {
          const low = k.toLowerCase();
          if (low === 'path' || low === 'browser') delete childEnv[k];
        }
        childEnv.PATH = rec.emptyPathDir;
        if (!childEnv.NO_BROWSER) childEnv.NO_BROWSER = '1';
      }
      child = spawn(spawnSpec.cmd, spawnSpec.args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
        windowsHide: true,
        detached: process.platform !== 'win32',
        windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
      });
    } catch (err) {
      rmTemp(rec);
      void transition(rec, 'failed', { error: sanitizeLoginError(err?.message ?? String(err)) });
      throw new Error(rec.error);
    }
    rec.child = child;
    let resolveClose;
    rec.closePromise = new Promise((r) => { resolveClose = r; });

    const captureMs = clamp(captureTimeoutMs, DEFAULT_CAPTURE_MS, 500, 60_000);
    return new Promise((resolveStart, rejectStart) => {
      let settled = false;
      const ok = (v) => !settled && ((settled = true), (rec.failStart = null), resolveStart(v));
      const fail = (msg) => !settled && ((settled = true), (rec.failStart = null), rejectStart(new Error(msg)));
      rec.failStart = fail;

      const onData = (chunk) => {
        if (rec.state !== 'starting') return;
        if (rec.rawOutput.length < MAX_BUF) rec.rawOutput += String(chunk ?? '').slice(0, MAX_BUF - rec.rawOutput.length);
        const parsed = parseDeviceLoginOutput(rec.rawOutput, { requiresCode: rec.requiresCode, qrImage: rec.expectQrImage, requireQrNewline: true });
        if (parsed.loopbackDetected && !parsed.url && !parsed.qrImage) {
          const msg = `${rec.cli} 输出了本机回环回调链接，不属于设备码登录，已中止`;
          void transition(rec, 'failed', { error: msg, kill: true }).finally(() => fail(msg));
          return;
        }
        const ready = rec.expectQrImage ? Boolean(parsed.qrImage) : Boolean(parsed.url && (!rec.requiresCode || parsed.userCode));
        if (!ready) return;

        clearTimeout(rec.captureTimer);
        const parsedSec = parsed.expiresInSec ?? DEFAULT_EXPIRY_SEC;
        const reqSec = timeoutSec ? clamp(timeoutSec, parsedSec, MIN_EXPIRY_SEC, MAX_EXPIRY_SEC) : parsedSec;
        const ttlMs = Number(maxWaitMs) > 0
          ? Math.min(MAX_EXPIRY_SEC * 1000, Math.max(200, Math.round(Number(maxWaitMs))))
          : clamp(Math.min(parsedSec, reqSec), DEFAULT_EXPIRY_SEC, MIN_EXPIRY_SEC, MAX_EXPIRY_SEC) * 1000;

        rec.state = 'waiting';
        rec.url = rec.expectQrImage ? null : (parsed.url ?? null);
        rec.userCode = rec.expectQrImage ? null : (parsed.userCode ?? null);
        rec.qrImage = parsed.qrImage ?? null;
        rec.rawOutput = '';
        rec.expiresInSec = Math.max(1, Math.ceil(ttlMs / 1000));
        rec.expiresAtMs = Date.now() + ttlMs;
        rec.expiresAt = new Date(rec.expiresAtMs).toISOString();
        rec.expiryTimer = setTimeout(() => void transition(rec, 'expired', { detail: rec.expectQrImage ? '扫码登录已超时，请重新发起登录' : '设备码授权已超时，请重新发起登录', kill: true }), ttlMs);
        rec.expiryTimer.unref?.();
        ok(snapshot(rec));
      };

      child.stdout?.setEncoding?.('utf8');
      child.stderr?.setEncoding?.('utf8');
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);

      rec.captureTimer = setTimeout(() => {
        if (rec.state !== 'starting') return;
        const parsed = parseDeviceLoginOutput(rec.rawOutput, { requiresCode: rec.requiresCode, qrImage: rec.expectQrImage });
        const kindLabel = rec.expectQrImage ? '扫码登录二维码' : '设备码授权信息';
        const msg = parsed.interactiveError ? `${rec.cli} 需要交互式终端，无法在无头模式下完成登录` : `等待 ${rec.cli} 输出${kindLabel}超时（${Math.round(captureMs / 1000)}s）`;
        void transition(rec, 'failed', { error: msg, kill: true }).finally(() => fail(msg));
      }, captureMs);
      rec.captureTimer.unref?.();

      child.once('error', (err) => {
        rec.closed = true; rmTemp(rec); resolveClose();
        const msg = sanitizeLoginError(err?.message ?? String(err), `启动 ${rec.cli} 登录进程失败`);
        void transition(rec, 'failed', { error: msg });
        fail(msg);
      });

      child.once('close', (code, signal) => {
        rec.closed = true; rmTemp(rec); resolveClose();
        if (rec.state === 'starting') {
          const clean = stripAnsi(rec.rawOutput);
          if (code === 0 && ALREADY_LOGGED_IN_RE.test(clean) && !NOT_LOGGED_IN_RE.test(clean)) {
            void transition(rec, 'succeeded', { detail: `${rec.cli} 已处于登录状态，无需重复登录` }).finally(() => ok(snapshot(rec)));
            return;
          }
          const msg = sanitizeLoginError(rec.rawOutput, `${rec.cli} 登录进程提前退出（exit=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`);
          void transition(rec, 'failed', { error: msg });
          fail(msg);
        } else if (rec.state === 'waiting') {
          void transition(rec, code === 0 ? 'succeeded' : 'failed', {
            detail: code === 0 ? `${rec.cli} 官方登录已完成` : null,
            error: code === 0 ? null : `${rec.cli} 登录进程未完成即退出（exit=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`,
          });
        }
      });
    });
  }

  function status({ cli = null } = {}) {
    if (cli != null && String(cli).trim() !== '') {
      const key = requireCli(cli);
      return { cli: key, label: AGENTS[key].label, supported: Boolean(AGENTS[key].driver?.auth?.deviceLogin), attempt: snapshot(attempts.get(key)) };
    }
    return { supported: supportedDeviceLoginClis(), attempts: [...attempts.values()].map(snapshot) };
  }

  async function wait({ cli, timeoutMs = 60_000 } = {}) {
    const key = requireCli(cli);
    const rec = attempts.get(key);
    if (!rec) throw new Error(`${key} 当前没有设备码登录记录，请先运行 "hbus auth login ${key}"`);
    if (!ACTIVE.has(rec.state)) return { ...snapshot(rec), timedOut: false };
    return new Promise((resolve) => {
      const w = { resolve, timer: setTimeout(() => { rec.waiters.delete(w); resolve({ ...snapshot(rec), timedOut: true }); }, clamp(timeoutMs, 60_000, 100, MAX_EXPIRY_SEC * 1000)) };
      w.timer.unref?.();
      rec.waiters.add(w);
    });
  }

  async function cancel({ cli } = {}) {
    const key = requireCli(cli);
    const rec = attempts.get(key);
    if (!rec || !ACTIVE.has(rec.state)) return { cli: key, cancelled: false, attempt: snapshot(rec) };
    await transition(rec, 'cancelled', { detail: '已手动取消设备码登录', kill: true });
    return { cli: key, cancelled: true, attempt: snapshot(rec) };
  }

  const activeCount = () => [...attempts.values()].filter((r) => ACTIVE.has(r.state)).length;
  const shutdownAll = () => Promise.all([...attempts.values()].filter((r) => ACTIVE.has(r.state)).map((r) => transition(r, 'cancelled', { detail: '守护进程关闭，已中止未完成的设备码登录', kill: true })));

  return { start, status, wait, cancel, activeCount, shutdownAll };
}

const defaultManager = createDeviceLoginManager();
export const startDeviceLogin = (args) => defaultManager.start(args);
export const getDeviceLoginStatus = (args) => defaultManager.status(args);
export const waitDeviceLogin = (args) => defaultManager.wait(args);
export const cancelDeviceLogin = (args) => defaultManager.cancel(args);
export const activeDeviceLoginCount = () => defaultManager.activeCount();
export const shutdownDeviceLogins = () => defaultManager.shutdownAll();
