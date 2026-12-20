import { CLI_TYPES, cliCapabilityGroups } from '@harness-bus/catalog';
import { isRunning, readOfflineProviders } from '../client/index.mjs';
import { callerMeta, parseJsonOr, runPreflightAsync, withDaemon } from './common.mjs';
import { formatLocalTime } from './format.mjs';

const KNOWN_CLI_SET = new Set(CLI_TYPES);
const DEVICE_LOGIN_CLI_SET = new Set(cliCapabilityGroups().deviceLoginTypes);
const NON_INSTALL_LOGIN_ERR_RE = /暂不支持无头设备码登录|已有进行中的设备码登录|不支持 --|仅支持:|格式无效/;

const READY_MARK = { authenticated: '✓', 'channel-ready': '✓', unconfigured: '✗', unknown: '?', 'not-installed': '·' };
const READY_WORD = { authenticated: '已登录', 'channel-ready': '渠道可用', unconfigured: '未就绪', unknown: '无法判断', 'not-installed': '未安装' };
const LOGIN_STATE_WORD = {
  starting: '启动中',
  waiting: '等待浏览器确认',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
  expired: '已超时',
};
const AUTH_SUBCOMMANDS = new Set(['login', 'status', 'wait', 'cancel']);

function readinessOf(r, channels) {
  if (!r.installed || r.state === 'not-installed') return 'not-installed';
  if (r.state === 'authenticated') return 'authenticated';
  if (channels.length > 0) return 'channel-ready';
  if (r.state === 'unauthenticated') return 'unconfigured';
  return 'unknown';
}

function inferSupportsProvider(r) {
  if (typeof r.supportsProvider === 'boolean') return r.supportsProvider;
  return !String((r.guidance ?? []).join('\n')).includes('暂不支持第三方渠道');
}

/**
 * Puts what preflight saw on this machine together with what the daemon would actually dispatch with:
 * the channels bound to each CLI, and whether the daemon's own environment carries the credential
 * or config-dir variables this terminal has. The daemon inherits its environment when it starts, so
 * a variable exported after it came up is invisible to every dispatch until it is restarted.
 */
function providerMatchesCli(p, r, supportsProvider) {
  if (!p?.id || !r?.type) return false;
  if (Array.isArray(p.support)) {
    const entry = p.support.find((s) => s.type === r.type);
    if (entry) return Boolean(entry.supported && entry.enabled);
  }
  if (Array.isArray(p.types) && !p.types.includes(r.type)) return false;
  if (!supportsProvider) return false;
  const cliProtos = Array.isArray(r.providerProtocols) ? r.providerProtocols : [];
  const provProtos = Array.isArray(p.protocols)
    ? p.protocols
    : p.endpoints && typeof p.endpoints === 'object'
      ? Object.entries(p.endpoints)
          .filter(([, url]) => typeof url === 'string' && url.trim())
          .map(([proto]) => proto)
      : [];
  if (!provProtos.length) return true;
  return cliProtos.length ? provProtos.some((proto) => cliProtos.includes(proto)) : true;
}

export function mergeAuthReport({ preflight, daemon = null, providers = [] }) {
  const daemonEnv = Object.fromEntries((daemon?.clis ?? []).map((c) => [c.type, c.envKeys ?? []]));
  const daemonDirEnv = Object.fromEntries((daemon?.clis ?? []).map((c) => [c.type, c.dirEnvKeys ?? []]));
  const results = (preflight?.results ?? []).map((r) => {
    const supportsProvider = inferSupportsProvider(r);
    const channels = (providers ?? []).filter((p) => providerMatchesCli(p, r, supportsProvider)).map((p) => p.id);
    const shellKeys = (r.checks ?? []).filter((c) => c.id === 'env' && c.ok).flatMap((c) => c.keys ?? []);
    const shellDirKeys = r.dirEnvKeys ?? (r.checks ?? []).filter((c) => c.id === 'env').flatMap((c) => c.dirKeys ?? []);
    const daemonKeys = daemon ? (daemonEnv[r.type] ?? []) : null;
    const daemonDirKeys = daemon ? (daemonDirEnv[r.type] ?? []) : null;
    const gap = daemonKeys ? shellKeys.filter((k) => !daemonKeys.includes(k)) : [];
    const dirGap = daemonDirKeys ? shellDirKeys.filter((k) => !daemonDirKeys.includes(k)) : [];
    const readiness = readinessOf(r, channels);
    return {
      ...r,
      supportsProvider,
      readiness,
      channels,
      ...(daemonKeys ? { daemonEnvKeys: daemonKeys } : {}),
      ...(gap.length ? { daemonEnvGap: gap } : {}),
      ...(dirGap.length ? { daemonDirEnvGap: dirGap } : {}),
      usable: readiness === 'authenticated' || readiness === 'channel-ready',
    };
  });
  return {
    node: preflight?.node ?? null,
    daemon: daemon ? { pid: daemon.pid ?? null, startedAt: daemon.startedAt ?? null } : null,
    results,
  };
}

function effectiveReadiness(r) {
  return r.readiness ?? readinessOf(r, r.channels ?? []);
}

function guidanceFor(r) {
  const ready = effectiveReadiness(r);
  if (ready === 'authenticated' || ready === 'not-installed') return [];
  if (ready === 'channel-ready') {
    const lines = [
      `直接使用已配置渠道: hbus run --provider ${r.channels[0]} --cli ${r.type} "<任务>"`,
    ];
    if (r.login) {
      lines.push(`如需改用原生自带登录，可在交互终端运行 "${r.login}"（hbus 不会替你登录）`);
    }
    return lines;
  }
  const base = (r.guidance ?? []).map((g) =>
    r.channels?.length && g.includes('hbus 渠道')
      ? `或直接用已配置的渠道: ${r.channels.join(', ')}（例: hbus run --provider ${r.channels[0]} --cli ${r.type} "<任务>"）`
      : g,
  );
  if (r.deviceLogin) {
    base.push(`支持无头登录交接: 运行 "hbus auth login ${r.type}" 获取官方授权链接或登录二维码后自行确认`);
  }
  return base;
}

const rowHead = (r, ready) => `  ${READY_MARK[ready] ?? '?'} ${String(r.type).padEnd(10)} ${(READY_WORD[ready] ?? ready).padEnd(6)}`;
const nativeNoteOf = (r) => (r.state === 'unauthenticated' ? '原生未登录' : '原生登录态未确认');
const envGapOf = (r) => [...(r.daemonEnvGap ?? []), ...(r.daemonDirEnvGap ?? [])];

export function formatAuthReport(report) {
  const lines = ['=== Harness Bus 可用与登录状态 ==='];
  for (const r of report.results ?? []) {
    const ready = effectiveReadiness(r);
    if (ready === 'not-installed' && r.native?.installed && r.adapter) {
      const reason = r.adapterStatus === 'broken' ? 'ACP 适配器不完整' : '缺少 ACP 适配器';
      lines.push(`${rowHead(r, 'unconfigured')} 原生命令已安装，${reason} ${r.adapter}`);
      if (r.repairCommand) lines.push(`      安装/修复: ${r.repairCommand}`);
      continue;
    }
    let detail = r.detail === READY_WORD[ready] ? '' : r.detail ?? '';
    if (ready === 'authenticated' && r.channels?.length) detail = `${detail}${detail ? '；' : ''}另配渠道: ${r.channels.join(', ')}`;
    else if (ready === 'channel-ready') detail = `已绑定渠道: ${r.channels.join(', ')}（${nativeNoteOf(r)}）`;
    lines.push(`${rowHead(r, ready)} ${detail}`.trimEnd());
    for (const g of guidanceFor(r)) lines.push(`      ${g}`);
  }

  lines.push('');
  if (report.daemon) {
    lines.push(`守护进程: pid ${report.daemon.pid ?? '?'}${report.daemon.startedAt ? `（启动于 ${formatLocalTime(report.daemon.startedAt)}）` : ''}`);
    const gaps = (report.results ?? []).map((r) => [r, envGapOf(r)]).filter(([, m]) => m.length);
    for (const [r, missing] of gaps) {
      lines.push(`  ⚠ ${r.type}: 当前终端有 ${missing.join(', ')}，但守护进程的环境里没有；现在派活可能找不到凭证或配置目录。`);
      lines.push('     先运行 "hbus stop"，下次调用会按当前终端环境重新拉起守护进程。');
    }
    if (!gaps.length) lines.push('  守护进程与当前终端的凭证/目录环境变量一致。');
  } else {
    lines.push('守护进程: 未运行，或版本较旧读不到它的环境（下次调用会按当前终端环境拉起，凭证环境变量会被继承）。');
  }

  lines.push('', '提示: 已绑定第三方渠道的 CLI 可直接通过 "--provider" 派活，无需登录官方账号；hbus 不会替你登录任何 CLI（支持无头交接的工具可手动运行 "hbus auth login <cli>" 获取授权链接或登录二维码后自行确认）。');
  return lines.join('\n');
}

/** One line per installed CLI, for the doctor report. */
export function formatAuthBrief(report) {
  const rows = (report?.results ?? []).filter((r) => r.installed);
  if (!rows.length) return ['  · (暂无安装完整的工具可检查登录状态)'];
  const lines = rows.map((r) => {
    const ready = effectiveReadiness(r);
    const head = rowHead(r, ready);
    if (ready === 'authenticated') return `${head} ${r.detail ?? ''}${r.channels?.length ? `（另配渠道: ${r.channels.join(', ')}）` : ''}`.trimEnd();
    if (ready === 'channel-ready') return `${head} 已配渠道 ${r.channels.join(', ')}（${nativeNoteOf(r)}）`;
    const supportsProvider = inferSupportsProvider(r);
    if (ready === 'unconfigured') {
      return supportsProvider
        ? `${head} ${r.login ? `可运行 "${r.login}" 登录官方` : '可完成官方登录'}，或通过 "hbus ui" / "hbus provider add" 配置第三方渠道`
        : `${head} ${r.login ? `在终端运行 "${r.login}" 完成官方登录` : '在终端完成官方登录'}（不支持第三方渠道）`;
    }
    return `${head} 登录状态未确认，运行 "hbus auth ${r.type}" 查看详情`;
  });
  for (const r of rows) {
    const missing = envGapOf(r);
    if (missing.length) lines.push(`  ⚠ ${r.type}: 当前终端有 ${missing.join(', ')}，但运行中守护进程没有；请先运行 "hbus stop" 重拉。`);
  }
  return lines;
}

export async function collectAuthReport({ types = [], allowDaemon = true, preflight = null } = {}) {
  const prePromise = preflight ? null : runPreflightAsync(['auth', '--json', ...(types.length ? ['--type', types.join(',')] : [])]);
  const daemonPromise = allowDaemon
    ? (async () => {
        let daemon = null;
        let providers = null;
        try {
          await withDaemon(
            async (c) => {
              const meta = callerMeta();
              const [view, list] = await Promise.allSettled([c.call('cli.auth', meta), c.call('provider.list', meta)]);
              if (view.status === 'fulfilled') daemon = view.value;
              if (list.status === 'fulfilled') providers = list.value?.providers ?? [];
            },
            { start: false },
          );
        } catch {}
        return { daemon, providers: providers ?? readOfflineProviders() };
      })()
    : Promise.resolve({ daemon: null, providers: readOfflineProviders() });

  const [pre, { daemon, providers }] = await Promise.all([prePromise, daemonPromise]);
  const data = preflight ?? parseJsonOr(pre.stdout, null);
  if (!data?.results) {
    return { ok: false, error: String(pre?.stderr || pre?.stdout || `preflight exited with code ${pre?.status}`).trim(), report: null };
  }
  return { ok: true, error: null, report: mergeAuthReport({ preflight: data, daemon, providers }) };
}

const SUB_FLAGS = {
  login: new Set(['region', 'provider', 'method', 'timeout']),
  status: new Set(),
  wait: new Set(['timeout']),
  cancel: new Set(),
  probe: new Set(['strict']),
};

function checkSubFlags(sub, flags, io) {
  const allowed = SUB_FLAGS[sub ?? 'probe'];
  const bad = Object.keys(flags ?? {}).filter((k) => k !== 'json' && !allowed.has(k));
  if (!bad.length) return true;
  io.err(`子命令 "hbus auth${sub ? ` ${sub}` : ''}" 不支持参数: ${bad.map((k) => `--${k}`).join(', ')}。运行 "hbus auth --help" 查看可用参数。`);
  return false;
}

function parseTimeoutSec(raw, fallback = null) {
  if (raw == null || raw === '') return { ok: true, value: fallback };
  const text = String(raw).trim();
  const n = Number(text);
  return /^\d+$/.test(text) && Number.isSafeInteger(n) && n >= 1
    ? { ok: true, value: n }
    : { ok: false, error: `参数 --timeout 必须为正整数秒数，收到: "${raw}"` };
}

export function formatDeviceLoginAttempt(a, heading = null, { winSpawnedDaemon = false } = {}) {
  if (!a) return '当前没有设备码登录记录。';
  const isQr = Boolean(a.qrImage);
  const stateWord = a.state === 'waiting' && isQr ? '等待扫码确认' : (LOGIN_STATE_WORD[a.state] ?? a.state);
  const defaultHeading = isQr ? `=== 扫码登录交接（${a.label || a.cli} / ${a.cli}）===` : `=== 设备码登录交接（${a.label || a.cli} / ${a.cli}）===`;
  const lines = [heading || defaultHeading, `  状态: ${stateWord}`];
  if (a.options && Object.keys(a.options).length) {
    lines.push(`  参数: ${Object.entries(a.options).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  }
  if (a.state === 'waiting') {
    if (a.url) lines.push(`  链接: ${a.url}`);
    if (a.userCode) lines.push(`  设备码: ${a.userCode}`);
    if (a.qrImage) lines.push(`  二维码图片: ${a.qrImage}`);
    const sec = a.remainingSec ?? a.expiresInSec;
    if (typeof sec === 'number') lines.push(`  有效期: 约 ${sec} 秒${a.expiresAt ? `（截止 ${formatLocalTime(a.expiresAt)}）` : ''}`);
    if (isQr && !a.url) {
      lines.push('', `请打开上方二维码图片并使用对应官方 App 扫码确认；确认后运行 "hbus auth status ${a.cli}" 或 "hbus auth wait ${a.cli}" 查看结果，取消请运行 "hbus auth cancel ${a.cli}"。`);
    } else {
      lines.push('', `请在任意设备浏览器打开上方链接${a.userCode ? '并核对设备码' : ''}完成确认；确认后运行 "hbus auth status ${a.cli}" 或 "hbus auth wait ${a.cli}" 查看结果，取消请运行 "hbus auth cancel ${a.cli}"。`);
    }
    if (winSpawnedDaemon) {
      lines.push('提示: 本次由当前命令新拉起了守护进程；在 Windows 代理短命令沙盒中退出时可能连带回收后台进程，请确保守护进程常驻（例如独立终端运行 "hbus ui" 或以常驻任务启动守护进程）并用 "hbus auth status" 复核仍在等待。');
    }
  } else {
    if (a.detail) lines.push(`  说明: ${a.detail}`);
    if (a.error) lines.push(`  原因: ${a.error}`);
    if (a.finishedAt) lines.push(`  结束于: ${formatLocalTime(a.finishedAt)}`);
  }
  return lines.join('\n');
}

function formatDeviceLoginStatus(data) {
  if (data?.daemonRunning === false) return '守护进程未运行，当前没有进行中的设备码登录。';
  if (data?.cli) {
    if (!data.attempt) {
      return `${data.label || data.cli} (${data.cli}): 当前没有设备码登录记录（${data.supported ? `可运行 "hbus auth login ${data.cli}" 发起` : '该工具不支持无头设备码交接'}）。`;
    }
    const heading = data.attempt.qrImage
      ? `=== 扫码登录状态（${data.label || data.cli} / ${data.cli}）===`
      : `=== 设备码登录状态（${data.label || data.cli} / ${data.cli}）===`;
    return formatDeviceLoginAttempt(data.attempt, heading);
  }
  const lines = ['=== 设备码登录状态 ==='];
  if (!data?.attempts?.length) {
    lines.push('  (当前没有进行中或近期的设备码登录)');
  } else {
    for (const a of data.attempts) {
      const stateWord = a.state === 'waiting' && a.qrImage ? '等待扫码确认' : (LOGIN_STATE_WORD[a.state] ?? a.state);
      const extra = a.state === 'waiting' ? `剩余约 ${a.remainingSec ?? a.expiresInSec ?? '?'}s${a.userCode ? `，设备码 ${a.userCode}` : ''}` : (a.detail || a.error || '');
      lines.push(`  - ${String(a.cli).padEnd(10)} ${stateWord.padEnd(8)} ${extra}`.trimEnd());
      if (a.state === 'waiting' && a.url) lines.push(`      链接: ${a.url}`);
      if (a.state === 'waiting' && a.qrImage) lines.push(`      二维码图片: ${a.qrImage}`);
    }
  }
  if (data?.supported?.length) lines.push('', `支持无头登录交接的工具: ${data.supported.join(', ')}`);
  return lines.join('\n');
}

export async function runAuthCli({ cmd, rest, flags, io, print }) {
  if (cmd !== 'auth') return null;

  const sub = rest[0];
  if (AUTH_SUBCOMMANDS.has(sub)) {
    if (!checkSubFlags(sub, flags, io)) return 2;
    const cli = String(rest[1] ?? '').trim();
    if (sub !== 'status' && !cli) {
      io.err(`缺少目标 CLI：运行 "hbus auth --help" 查看 "hbus auth ${sub}" 用法。`);
      return 2;
    }
    const parsedTimeout = parseTimeoutSec(flags.timeout, sub === 'wait' ? 60 : null);
    if (!parsedTimeout.ok) {
      io.err(parsedTimeout.error);
      return 2;
    }
    if (sub !== 'login' && !(await isRunning())) {
      if (sub === 'wait') {
        io.err(`守护进程未运行，${cli} 当前没有进行中的设备码登录；请先运行 "hbus auth login ${cli}"。`);
        return 1;
      }
      const offline = sub === 'cancel'
        ? { daemonRunning: false, cli, cancelled: false, attempt: null }
        : cli ? { daemonRunning: false, cli, attempt: null } : { daemonRunning: false, attempts: [] };
      print(offline, sub === 'cancel' ? `守护进程未运行，${cli} 当前没有进行中的设备码登录。` : formatDeviceLoginStatus(offline));
      return 0;
    }
    try {
      if (sub === 'login') {
        const winSpawnedDaemon = process.platform === 'win32' && !(await isRunning());
        const res = await withDaemon((c) => c.call('auth.login.start', {
          ...callerMeta(),
          cli,
          ...(flags.region ? { region: String(flags.region) } : {}),
          ...(flags.provider ? { provider: String(flags.provider) } : {}),
          ...(flags.method ? { method: String(flags.method) } : {}),
          ...(parsedTimeout.value ? { timeoutSec: parsedTimeout.value } : {}),
        }, { timeoutMs: 90_000 }));
        print(res, formatDeviceLoginAttempt(res, null, { winSpawnedDaemon }));
        return res?.state === 'waiting' || res?.state === 'succeeded' ? 0 : 1;
      }
      if (sub === 'status') {
        const res = await withDaemon((c) => c.call('auth.login.status', { ...callerMeta(), ...(cli ? { cli } : {}) }), { start: false });
        print(res, formatDeviceLoginStatus(res));
        return 0;
      }
      if (sub === 'wait') {
        const waitMs = parsedTimeout.value * 1000;
        const res = await withDaemon((c) => c.call('auth.login.wait', { ...callerMeta(), cli, timeoutMs: waitMs }, { timeoutMs: waitMs + 15_000 }), { start: false });
        const waitLabel = res?.qrImage ? '仍在等待扫码确认' : '仍在等待浏览器确认';
        const heading = res?.timedOut ? `=== 等待超时（${waitLabel}：${res.label || res.cli} / ${res.cli}）===` : `=== 登录结果（${res.label || res.cli} / ${res.cli}）===`;
        print(res, formatDeviceLoginAttempt(res, heading));
        return res?.state === 'succeeded' ? 0 : 1;
      }
      const res = await withDaemon((c) => c.call('auth.login.cancel', { ...callerMeta(), cli }), { start: false });
      print(res, res?.cancelled ? `已取消 ${cli} 的设备码登录并清理后台进程。` : `${cli} 当前没有进行中的设备码登录。`);
      return 0;
    } catch (err) {
      const msg = err?.message ?? String(err);
      io.err(`设备码登录操作失败: ${msg}`);
      const unsupportedDeviceLogin = sub === 'login' && KNOWN_CLI_SET.has(cli) && !DEVICE_LOGIN_CLI_SET.has(cli);
      if (!unsupportedDeviceLogin && !NON_INSTALL_LOGIN_ERR_RE.test(msg)) {
        io.err('下一步: 运行 "hbus doctor --json" 查看该工具的安装与登录状态（含精确安装命令 repairCommand）。');
      }
      return 1;
    }
  }

  if (!checkSubFlags(null, flags, io)) return 2;

  const types = rest.map((t) => String(t).trim()).filter(Boolean);
  const { ok, error, report } = await collectAuthReport({ types, allowDaemon: true });
  if (!ok || !report) {
    io.err(`登录探测失败: ${error}`);
    return 2;
  }

  print(report, formatAuthReport(report));
  if (flags.strict && report.results.some((r) => r.installed && ['unconfigured', 'unknown'].includes(effectiveReadiness(r)))) return 1;
  return 0;
}
