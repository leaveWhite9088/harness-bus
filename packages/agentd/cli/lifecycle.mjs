import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isRunning, readOfflineDaemonLog, terminateChild } from '../client/index.mjs';
import { AGENTD_ROOT, MONO_ROOT, callerMeta, locateScript, openBrowser, parseNumberFlag, resolveCwd, stopRunningDaemon, withDaemon } from './common.mjs';
import { runDoctorCli } from './doctor.mjs';
import { formatStats } from './format.mjs';
import { runInitCli } from './init.mjs';
import { checkForUpdate } from './update.mjs';
import { runUninstallCli, runUpgradeCli } from './upgrade.mjs';

export { buildInitOnboarding } from './init.mjs';

const UI_HEALTH_PROBE_TIMEOUT_MS = 2_000;
const UI_STARTUP_WAIT_MS = 15_000;

async function isHarnessBusDashboardListening(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { 'x-harness-bus': '1' },
      signal: AbortSignal.timeout(UI_HEALTH_PROBE_TIMEOUT_MS),
    });
    if (!r.ok) return false;
    const data = await r.json().catch(() => null);
    return Boolean(data && (data.service === 'harness-bus' || (data.ok === true && Array.isArray(data.threads))));
  } catch {
    return false;
  }
}

export async function runLifecycleCli(ctx) {
  const { cmd, flags, io, print, readCurrentVersion } = ctx;

  if (cmd === '__bg-update-check') {
    await checkForUpdate({ currentVersion: readCurrentVersion(), force: true, timeoutMs: 2500 });
    return 0;
  }
  if (cmd === 'init') return runInitCli(ctx);
  if (cmd === 'doctor') return runDoctorCli(ctx);
  if (cmd === 'upgrade' || cmd === 'update') return runUpgradeCli(ctx);
  if (cmd === 'uninstall') return runUninstallCli(ctx);

  if (cmd === 'ui') {
    const rawPort =
      flags.port !== undefined && flags.port !== true
        ? String(flags.port).trim()
        : process.env.BACKEND_PORT?.trim() || '8787';
    const port = /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      io.err(`无效端口号: "${rawPort}"，请指定 1-65535 之间的整数，例如: hbus ui --port 8788`);
      return 2;
    }
    const serverScript = locateScript(join('packages', 'backend', 'src', 'server.mjs'), join('..', 'backend', 'src', 'server.mjs'));
    if (!existsSync(serverScript)) {
      io.err(`找不到本地网关入口: ${serverScript}`);
      return 1;
    }
    const isSourceCheckout = existsSync(join(MONO_ROOT, 'scripts', 'build-release.mjs'));
    const webDistIndex = process.env.WEB_DIST_DIR
      ? join(process.env.WEB_DIST_DIR, 'index.html')
      : join(MONO_ROOT, 'packages', 'web', 'dist', 'index.html');
    const missingSourceWebDist = isSourceCheckout && !existsSync(webDistIndex);
    if (missingSourceWebDist) {
      io.err(`警告: 当前源码目录尚未构建前端静态产物 (${webDistIndex})，直接访问页面将返回 503；请先运行 "npm run build -w @harness-bus/web"。`);
    }
    const url = `http://127.0.0.1:${port}`;
    if (await isHarnessBusDashboardListening(port)) {
      io.out(`Harness Bus 本地仪表盘已在运行: ${url}`);
      if (!flags['no-open'] && !missingSourceWebDist && !openBrowser(url)) {
        io.out(`未检测到图形界面，已跳过自动打开浏览器，请手动访问: ${url}`);
      }
      return 0;
    }
    const child = spawn(process.execPath, [serverScript], {
      env: { ...process.env, BACKEND_PORT: String(port), SERVE_WEB_DIST: '1' },
      stdio: 'inherit',
    });
    let exitedEarly = null;
    let stopping = false;
    const exitPromise = new Promise((resolveCode) => {
      const finish = (code) => {
        if (exitedEarly === null) exitedEarly = code;
        resolveCode(exitedEarly);
      };
      child.once('error', (err) => {
        io.err(`启动本地网关失败: ${err.message}`);
        finish(1);
      });
      child.once('exit', (code, signal) => finish(stopping ? 0 : (code ?? (signal ? 0 : 1))));
    });
    const onStopSignal = () => {
      if (stopping) return;
      stopping = true;
      terminateChild(child);
    };
    process.on('SIGINT', onStopSignal);
    process.on('SIGTERM', onStopSignal);
    try {
      let ready = false;
      const deadline = Date.now() + UI_STARTUP_WAIT_MS;
      while (exitedEarly === null && !stopping && Date.now() < deadline) {
        if (await isHarnessBusDashboardListening(port)) {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (exitedEarly !== null) return exitedEarly;
      if (ready && !stopping) {
        io.out(`Harness Bus 本地仪表盘已启动: ${url}  (按 Ctrl+C 停止)`);
        if (!flags['no-open'] && !missingSourceWebDist && !openBrowser(url)) {
          io.out(`未检测到图形界面，已跳过自动打开浏览器，请手动访问: ${url}`);
        }
      } else if (!stopping) {
        io.err(`警告: 等待本地仪表盘就绪超时 (${UI_STARTUP_WAIT_MS / 1000}s)，请检查上方日志或手动访问: ${url}`);
      }
      return await exitPromise;
    } finally {
      process.off('SIGINT', onStopSignal);
      process.off('SIGTERM', onStopSignal);
    }
  }

  if (cmd === 'stats') {
    const parsedDays = parseNumberFlag(flags.days, '--days', { integer: true });
    if (!parsedDays.ok) {
      io.err(`无效天数: "${flags.days}"，请指定正整数，例如: hbus stats --days 7`);
      return 2;
    }
    const parsedLimit = parseNumberFlag(flags.limit, '--limit', { integer: true });
    if (!parsedLimit.ok) {
      io.err(`无效条数: "${flags.limit}"，请指定正整数，例如: hbus stats --limit 30`);
      return 2;
    }
    const parsedN = parseNumberFlag(flags.n, '-n', { integer: true });
    if (!parsedN.ok) {
      io.err(`无效条数: "${flags.n}"，请指定正整数，例如: hbus stats --limit 30`);
      return 2;
    }
    const days = parsedDays.value ?? null;
    const limit = parsedLimit.value ?? parsedN.value ?? 20;
    const cwd = flags.all ? null : resolveCwd(flags, { fallbackNull: true });
    const res = await withDaemon((c) => c.call('stats', { ...(days ? { days } : {}), ...(cwd ? { cwd } : {}), limit, ...callerMeta() }));
    print(res, formatStats(res));
    return 0;
  }

  if (cmd === 'logs') {
    const parsedLines = parseNumberFlag(flags.lines, '--lines', { integer: true });
    if (!parsedLines.ok) {
      io.err(parsedLines.error);
      return 2;
    }
    const parsedN = parseNumberFlag(flags.n, '-n', { integer: true });
    if (!parsedN.ok) {
      io.err(parsedN.error);
      return 2;
    }
    const lines = parsedLines.value ?? parsedN.value ?? 80;
    if (!(await isRunning())) {
      const off = readOfflineDaemonLog(lines);
      const payload = { running: false, ...off };
      const body = off.lines.length
        ? `(守护进程当前未运行，以下为本地日志文件 ${off.file} 末尾 ${off.lines.length} 行)\n${off.lines.join('\n')}`
        : `(守护进程当前未运行，且本地暂无日志内容: ${off.file})`;
      print(payload, body);
      return 0;
    }
    const res = await withDaemon((c) => c.call('logs', { lines, ...callerMeta() }), { start: false });
    print(res, res.lines.length ? res.lines.join('\n') : `(暂无日志: ${res.file})`);
    return 0;
  }

  if (cmd === 'restart') {
    const script = join(AGENTD_ROOT, 'scripts', 'restart-daemon.mjs');
    const r = spawnSync(process.execPath, [script], { stdio: 'inherit', env: process.env });
    if (r.error) {
      io.err(`重启守护进程失败: ${r.error.message}`);
      return 1;
    }
    return r.status ?? 1;
  }

  if (cmd === 'stop') {
    const running = await isRunning();
    if (!running) {
      print({ running: false, stopping: false, exited: true }, '守护进程当前未运行。');
      return 0;
    }
    const res = await stopRunningDaemon();
    print(res, res.exited ? `守护进程已停止 (pid ${res.pid})。` : `守护进程正在停止，等待退出超时 (pid ${res.pid})。`);
    return res.exited ? 0 : 1;
  }

  return null;
}
