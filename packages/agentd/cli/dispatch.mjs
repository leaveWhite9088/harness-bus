import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CLI_TYPES } from '@harness-bus/catalog';
import { ensureTool } from './setup.mjs';
import { isRunning } from '../client/index.mjs';
import { callerMeta, isManagedCliEnv, parseNumberFlag, resolveCwd, resolvePromptText, splitListArg, strVal, withDaemon } from './common.mjs';
import { authFixHint, formatCliStatusLines, formatDuration, formatFanoutResult, formatIsoTurnLine, formatList, formatModels, formatPs, formatRunResult, formatTail, threadCommandRef } from './format.mjs';

function partitionCliStatus(cliStatus, fallbackTypes = []) {
  const installedClis = cliStatus ? cliStatus.filter((x) => x.installed).map((x) => x.type) : fallbackTypes;
  const brokenClis = cliStatus ? cliStatus.filter((x) => !x.installed && x.broken).map((x) => x.type) : [];
  const missingClis = cliStatus ? cliStatus.filter((x) => !x.installed && !x.broken).map((x) => x.type) : [];
  return {
    installedClis,
    ...(brokenClis.length ? { brokenClis } : {}),
    missingClis,
    ...(cliStatus ? { cliStatus } : {}),
  };
}

function parseRunTiming(flags, defaultSec) {
  const syncWait = parseNumberFlag(flags['sync-wait'], '--sync-wait', { allowZero: true });
  if (!syncWait.ok) return syncWait;
  const wait = parseNumberFlag(flags.wait, '--wait', { allowZero: true });
  if (!wait.ok) return wait;
  const timeout = parseNumberFlag(flags.timeout, '--timeout');
  if (!timeout.ok) return timeout;
  const rawWait = syncWait.value !== undefined ? syncWait.value : wait.value;
  const effectiveAsync = Boolean(flags.async) || (rawWait !== undefined && rawWait <= 0);
  const waitMs = effectiveAsync ? undefined : (rawWait !== undefined ? rawWait : defaultSec) * 1000;
  const timeoutMs = timeout.value !== undefined ? timeout.value * 1000 : undefined;
  return { ok: true, effectiveAsync, waitMs, timeoutMs, rpcTimeoutMs: Math.max(900_000, (waitMs ?? 0) + 30_000) };
}

const CANCEL_REASON_TEXT = {
  no_active_run: '当前会话空闲，没有正在运行的任务',
  not_running: '该任务已结束或不在运行/排队中',
};

function checkProviderConflict(flags) {
  if (strVal(flags.provider) && (flags.native || flags['clear-provider'])) {
    return `参数冲突：不能同时指定 --provider 与 ${flags.native ? '--native' : '--clear-provider'}。`;
  }
  return null;
}

function providerPatchOf(flags) {
  if (flags.native || flags['clear-provider'] || flags.provider === '') return { provider: null };
  return strVal(flags.provider) ? { provider: String(flags.provider) } : {};
}

export async function runDispatchCli({ cmd, rest, flags, io, print }) {
  const cwdFor = (val) => (String(val ?? '').includes('~') && !strVal(flags.cwd) ? {} : { cwd: resolveCwd(flags) });

  if (cmd === 'list') {
    const cwd = resolveCwd(flags);
    const data = await withDaemon(async (c) => {
      const [th, rl, pv] = await Promise.all([
        c.call('thread.list', { cwd, ...callerMeta() }),
        c.call('role.list', { cwd, ...callerMeta() }),
        c.call('provider.list', { ...callerMeta() }),
      ]);
      const cliStatus = Array.isArray(th.clis) ? th.clis : null;
      return { clis: th.types, ...partitionCliStatus(cliStatus, th.types), roles: rl.roles, workspaces: th.workspaces, providers: pv.providers };
    });
    print(data, formatList(data));
    return 0;
  }

  if (cmd === 'models') {
    const cli = rest[0] || strVal(flags.cli);
    const refresh = Boolean(flags.refresh);
    let hintMap = null;
    try {
      const data = await withDaemon(async (c) => {
        const [hello, pv] = await Promise.all([c.call('hello', { ...callerMeta() }), c.call('provider.list', { ...callerMeta() })]);
        const cliStatus = Array.isArray(hello.clis) ? hello.clis : null;
        hintMap = cliStatus ? Object.fromEntries(cliStatus.filter((x) => x.authHint).map((x) => [x.type, x.authHint])) : null;
        if (!cli) {
          return { clis: hello.types ?? [], ...partitionCliStatus(cliStatus, hello.types ?? []), providers: pv.providers ?? [] };
        }
        if (!(hello.types ?? []).includes(cli)) {
          throw new Error(`未知原生工具 "${cli}"；可选: ${(hello.types ?? []).join(', ')}`);
        }
        const catalog = await c.call('cli.models', { type: cli, refresh, ...callerMeta() });
        let effort = catalog?.effort ?? null;
        if (flags.model || flags.provider) {
          effort = await c
            .call('cli.effort', {
              type: cli,
              model: flags.model ? String(flags.model) : undefined,
              refresh,
              provider: flags.provider ? { id: String(flags.provider), model: flags.model ? String(flags.model) : '' } : undefined,
              ...callerMeta(),
            })
            .catch(() => effort);
        }
        return { cli, catalog, effort, providers: pv.providers ?? [], authHint: hintMap?.[cli] ?? null };
      });
      if (!cli) {
        const lines = [
          '=== 可查询模型的原生工具 ===',
          ...formatCliStatusLines(data.cliStatus, data.clis, { emptyFallback: '' }),
          '查看某一款的详细模型与推理强度: hbus models <cli> [--refresh]',
          '',
          `已配置第三方渠道 (${data.providers.length}):`,
          ...data.providers.map((p) => `  - ${p.id} [${(p.types ?? []).join(',')}]: ${(p.models ?? []).join(', ') || '(未配置)'}`),
        ];
        print(data, lines.join('\n'));
        return 0;
      }
      print(data, formatModels(data));
      return 0;
    } catch (err) {
      io.err(`模型探测失败: ${err.message}`);
      const hint = authFixHint(cli, err.message, hintMap);
      if (hint) io.err(hint);
      return 1;
    }
  }

  if (cmd === 'ps') {
    const intervalParsed = parseNumberFlag(flags.interval, '--interval');
    if (!intervalParsed.ok) {
      io.err(intervalParsed.error);
      return 2;
    }
    const cwd = strVal(flags.cwd) ? resolve(String(flags.cwd)) : flags.all ? null : resolveCwd(flags, { fallbackNull: true });
    const psOpts = { all: Boolean(flags.all), active: Boolean(flags.active), full: Boolean(flags.full), ...(cwd ? { cwd } : {}) };
    const renderOnce = async () => {
      const running = await isRunning();
      const data = running
        ? {
            daemonRunning: true,
            ...(await withDaemon(
              (c) => c.call('thread.list', { ...(cwd ? { cwd } : {}), ...(flags.active ? { onlyBusy: true } : {}), ...callerMeta() }),
              { start: false },
            )),
          }
        : { daemonRunning: false, workspaces: [], threads: [], types: [] };
      return data;
    };
    if (!flags.watch) {
      const data = await renderOnce();
      print(data, formatPs(data, psOpts));
      return 0;
    }
    const interval = Math.max(500, intervalParsed.value ?? 1500);
    const watchErr = io.liveErr ?? io.err;
    await new Promise((resolveDone) => {
      let stopped = false;
      let busy = false;
      const tick = async () => {
        if (stopped || busy) return;
        busy = true;
        try {
          const data = await renderOnce();
          if (stopped) return;
          if (flags.json) {
            io.out(JSON.stringify(data));
          } else {
            if (process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[H');
            io.out(`${formatPs(data, psOpts)}\n\n(每 ${interval / 1000}s 刷新，按 Ctrl+C 退出)`);
          }
        } catch (e) {
          if (!stopped) watchErr(`ps refresh error: ${e.message}`);
        } finally {
          busy = false;
        }
      };
      void tick();
      const t = setInterval(tick, interval);
      const stop = () => {
        if (stopped) return;
        stopped = true;
        clearInterval(t);
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        resolveDone();
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    });
    return 0;
  }

  if (cmd === 'run') {
    if (flags.worktree && flags['no-worktree']) {
      io.err('参数冲突：不能同时指定 --worktree 与 --no-worktree。');
      return 2;
    }
    const provConflict = checkProviderConflict(flags);
    if (provConflict) {
      io.err(provConflict);
      return 2;
    }
    const timing = parseRunTiming(flags, 90);
    if (!timing.ok) {
      io.err(timing.error);
      return 2;
    }
    const promptRes = await resolvePromptText(rest, flags);
    if (!promptRes.ok) {
      io.err(promptRes.error);
      return 2;
    }
    const prompt = promptRes.text;
    if (!prompt.trim()) {
      io.err('缺少任务内容：请提供提示词，或使用 --stdin / --file <路径>。');
      return 2;
    }
    const cli = strVal(flags.cli);
    if (flags.yes && (!CLI_TYPES.includes(cli) || isManagedCliEnv())) {
      io.err('--yes 仅限宿主显式指定 --cli 时使用。');
      return 2;
    }
    // Complete setup before the single run RPC. Never replay a submitted prompt.
    if (CLI_TYPES.includes(cli) && !isManagedCliEnv()) {
      let hello;
      try {
        hello = await withDaemon((c) => c.call('hello', {}));
      } catch (err) {
        io.err('派活前检查失败 ' + err.message);
        return 1;
      }
      const tool = hello.clis?.find((t) => t.type === cli);
      if ((tool && !tool.installed) || flags.yes) {
        const setup = await ensureTool(cli, flags);
        if (!setup.ok) {
          print({ ok: false, error: { message: setup.error }, setup }, setup.error);
          return 1;
        }
      }
    }
    const cwdPatch = cwdFor(strVal(flags.thread));
    const { effectiveAsync, waitMs, timeoutMs, rpcTimeoutMs } = timing;
    const provPatch = providerPatchOf(flags);
    const isolate = flags.worktree ? true : flags['no-worktree'] ? false : undefined;
    const baseRef = strVal(flags.base) || undefined;
    try {
      const res = await withDaemon((c) =>
        c.call(
          'run',
          {
            ...cwdPatch,
            ...(flags.thread ? { thread: String(flags.thread) } : {}),
            ...(flags.topic ? { topic: String(flags.topic) } : {}),
            ...(strVal(flags.title) ? { title: String(flags.title) } : {}),
            ...(flags.cli ? { cli: String(flags.cli) } : {}),
            ...(flags.role ? { role: String(flags.role) } : {}),
            ...(flags.model ? { model: String(flags.model) } : {}),
            ...(flags.effort ? { effort: String(flags.effort) } : {}),
            ...provPatch,
            ...(flags.dir ? { dir: String(flags.dir) } : {}),
            ...(isolate !== undefined ? { isolate } : {}),
            ...(baseRef ? { baseRef } : {}),
            ...(flags.reset ? { reset: true } : {}),
            ...(effectiveAsync ? { async: true } : {}),
            ...(waitMs ? { waitMs } : {}),
            ...(timeoutMs ? { timeoutMs } : {}),
            prompt,
            ...callerMeta(),
          },
          { timeoutMs: rpcTimeoutMs },
        ),
      );
      print(res, formatRunResult(res));
      return res.cancelled ? 1 : 0;
    } catch (err) {
      io.err(`执行失败: ${err.message}`);
      const hint = authFixHint(flags.cli, err.message, null, { providerId: provPatch.provider ?? null });
      if (hint) io.err(hint);
      return 1;
    }
  }

  if (cmd === 'fanout') {
    if (flags.worktree && flags['no-worktree']) {
      io.err('参数冲突：不能同时指定 --worktree 与 --no-worktree。');
      return 2;
    }
    const provConflict = checkProviderConflict(flags);
    if (provConflict) {
      io.err(provConflict);
      return 2;
    }
    if (strVal(flags['spec-file']) && strVal(flags.targets)) {
      io.err('参数冲突：--spec-file 与 --targets 不能同时使用。');
      return 2;
    }
    const timing = parseRunTiming(flags, 180);
    if (!timing.ok) {
      io.err(timing.error);
      return 2;
    }
    const cwd = resolveCwd(flags);
    const providerPatch = providerPatchOf(flags);
    const shared = {
      ...(strVal(flags.title) ? { title: String(flags.title) } : {}),
      ...(strVal(flags.role) ? { role: String(flags.role) } : {}),
      ...(strVal(flags.model) ? { model: String(flags.model) } : {}),
      ...(strVal(flags.effort) ? { effort: String(flags.effort) } : {}),
      ...providerPatch,
      ...(strVal(flags.dir) ? { dir: String(flags.dir) } : {}),
    };
    const isolate = flags.worktree ? true : flags['no-worktree'] ? false : undefined;
    const baseRef = strVal(flags.base) || undefined;
    let targets = [];
    if (strVal(flags['spec-file'])) {
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(resolve(String(flags['spec-file'])), 'utf8'));
      } catch (err) {
        io.err(`无法读取或解析任务清单文件 (--spec-file): ${err?.message ?? String(err)}`);
        return 2;
      }
      if (!Array.isArray(parsed)) {
        io.err('任务清单文件 (--spec-file) 必须为 JSON 数组。');
        return 2;
      }
      targets = [];
      for (let i = 0; i < parsed.length; i += 1) {
        const item = parsed[i];
        if (typeof item === 'string') {
          const cliName = item.trim();
          if (!cliName) {
            io.err(`任务清单文件 (--spec-file) 第 ${i + 1} 项不能为空字符串。`);
            return 2;
          }
          targets.push({ cli: cliName, ...shared });
          continue;
        }
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          io.err(`任务清单文件 (--spec-file) 第 ${i + 1} 项必须为非空对象或 CLI 名称字符串。`);
          return 2;
        }
        const merged = { ...item };
        for (const [k, v] of Object.entries(shared)) {
          if (merged[k] === undefined) merged[k] = v;
        }
        targets.push(merged);
      }
    } else if (strVal(flags.targets)) {
      targets = splitListArg(flags.targets).map((cli) => ({ cli, ...shared }));
    }
    if (!targets.length) {
      io.err('缺少并行目标：请指定 --targets claude,codex 或 --spec-file <json>。');
      return 2;
    }
    const missingOwnPrompt = targets.some((t) => !t || typeof t !== 'object' || typeof t.prompt !== 'string' || !t.prompt.trim());
    const needsPrompt = Boolean(flags.file || flags.stdin || rest.length > 0 || missingOwnPrompt);
    let prompt = '';
    if (needsPrompt) {
      const promptRes = await resolvePromptText(rest, flags);
      if (!promptRes.ok) {
        io.err(promptRes.error);
        return 2;
      }
      prompt = promptRes.text;
    }
    if (missingOwnPrompt && !prompt.trim()) {
      io.err('缺少任务内容：存在未自带 prompt 的目标项，请提供公共提示词或使用 --stdin / --file <路径>。');
      return 2;
    }
    const { effectiveAsync, waitMs, timeoutMs, rpcTimeoutMs } = timing;
    const res = await withDaemon((c) =>
      c.call(
        'fanout',
        {
          cwd,
          ...(strVal(flags.dir) ? { dir: String(flags.dir) } : {}),
          ...(isolate !== undefined ? { isolate } : {}),
          ...(baseRef ? { baseRef } : {}),
          prompt: prompt || undefined,
          targets,
          ...(effectiveAsync ? { async: true } : {}),
          ...(timeoutMs ? { timeoutMs } : {}),
          ...(waitMs ? { waitMs } : {}),
          ...callerMeta(),
        },
        { timeoutMs: rpcTimeoutMs },
      ),
    );
    print(res, formatFanoutResult(res));
    return res.failed > 0 && res.succeeded === 0 && res.running === 0 ? 1 : 0;
  }

  if (cmd === 'tail') {
    const explicitJob = strVal(flags.job).trim();
    const explicitTopic = strVal(flags.topic).trim();
    const explicitThread = strVal(flags.thread).trim();
    const positional = String(rest[0] ?? '').trim();
    if (!positional && !explicitJob && !explicitTopic && !explicitThread) {
      io.err('请指定 jobId、会话主题名或 thread key。');
      return 2;
    }
    const mode = String(flags.mode || (flags.full ? 'full' : 'summary'));
    const payload = explicitJob
      ? { jobId: explicitJob }
      : explicitTopic
        ? { cwd: resolveCwd(flags), topic: explicitTopic }
        : explicitThread
          ? { ...cwdFor(explicitThread), thread: explicitThread }
          : { ...cwdFor(positional), target: positional };
    const snap = await withDaemon((c) => c.call('tail', { ...payload, mode, ...callerMeta() }));
    print(snap, formatTail(snap, mode, { full: Boolean(flags.full) }));
    return snap ? 0 : 1;
  }

  if (cmd === 'wait') {
    const parsedTimeout = parseNumberFlag(flags.timeout, '--timeout', { allowZero: true });
    if (!parsedTimeout.ok) {
      io.err(parsedTimeout.error);
      return 2;
    }
    const parsedStall = parseNumberFlag(flags['stall-warn'], '--stall-warn', { allowZero: true });
    if (!parsedStall.ok) {
      io.err(parsedStall.error);
      return 2;
    }
    const jobIds = rest.length ? rest : null;
    if (!(await isRunning())) {
      if (jobIds?.length) {
        const msg = `守护进程当前未运行，无法追踪指定任务 (${jobIds.join(', ')})；可能已重启或被宿主沙盒回收，请用 "hbus ps" / "hbus thread transcript" / "hbus logs" 核查。`;
        print({ reason: 'daemon_stopped', jobIds }, msg);
        return 1;
      }
      print({ reason: 'empty', jobIds: [] }, '当前没有在运行的目标任务。');
      return 0;
    }
    const timeoutMs = (parsedTimeout.value ?? 60) * 1000;
    const stallWarnMs = (parsedStall.value ?? 120) * 1000;
    const rpcTimeoutMs = Math.max(900_000, timeoutMs + 30_000);
    const cwd = resolveCwd(flags);
    const res = await withDaemon((c) => c.call('wait', { jobIds, cwd, timeoutMs, stallWarnMs, ...callerMeta() }, { timeoutMs: rpcTimeoutMs }), { start: false });
    const waitHint = res.reason === 'error' ? (res.authHint || authFixHint(res.cli, res.error, null, { providerId: res.providerId ?? null })) : null;
    const waitIsoLine = formatIsoTurnLine(res.isolation, threadCommandRef(res));
    const remLine = res.remaining?.length
      ? `\n仍有 ${res.remaining.length} 个任务未结束: ${res.remaining.join(', ')}（可继续执行: hbus wait ${res.remaining.join(' ')}）`
      : '';
    const provTag = res.providerId ? ` [@${res.providerId}]` : '';
    const formatWaitTimeout = () => {
      const waitedSec = Math.round(timeoutMs / 1000);
      const activeList = Array.isArray(res.active) ? res.active : [];
      const activeIds = activeList.map((a) => a.jobId).filter(Boolean);
      const nextTimeout = Math.max(300, waitedSec * 2);
      const continueCmd = activeIds.length ? `hbus wait --timeout ${nextTimeout} ${activeIds.join(' ')}` : `hbus wait --timeout ${nextTimeout}`;
      const rows = activeList.map((a) => {
        const label = a.topic || a.jobId || a.thread || 'unknown';
        if (a.queued) return `  - ${label} 正在排队，前方还有 ${a.ahead} 个任务，已等待 ${formatDuration(a.elapsedMs)}`;
        const stage = [a.cli, a.phase || 'running'].filter(Boolean).join('/');
        return `  - ${label} (${stage}, 已用时 ${formatDuration(a.elapsedMs)}, 静默 ${formatDuration(a.idleMs)})`;
      });
      return [
        `等待超时（已等待 ${waitedSec}s，后台任务未被取消），仍有 ${activeList.length} 个任务未结束。`,
        ...rows,
        `长任务可加大 --timeout 继续等待: ${continueCmd}（也可用 "hbus ps --active" 查看全部进度）`,
      ].join('\n');
    };
    const summary = res.cancelled
      ? `任务已取消: ${res.jobId}${provTag}${waitIsoLine ? `\n${waitIsoLine}` : ''}${remLine}${res.snapshot ? `\n${formatTail(res.snapshot, 'tools')}` : ''}`
      : res.reason === 'done'
        ? `任务完成: ${res.jobId}${provTag}${waitIsoLine ? `\n${waitIsoLine}` : ''}${remLine}\n${formatTail(res.snapshot, 'summary')}`
        : res.reason === 'error'
          ? `任务失败: ${res.jobId}${provTag} — ${res.error}${waitHint && !String(res.error ?? '').includes(waitHint) ? `\n${waitHint}` : ''}${waitIsoLine ? `\n${waitIsoLine}` : ''}${remLine}\n${formatTail(res.snapshot, 'tools')}`
          : res.reason === 'stall'
            ? `静默预警: ${res.jobId} 长时间无进展\n${formatTail(res.snapshot, 'tools')}`
            : res.reason === 'idle'
              ? `指定会话 (${(res.threads ?? []).map((t) => t.topic || t.thread).join(', ')}) 当前没有运行中或排队任务。`
              : res.reason === 'unknown'
                ? `未找到指定任务或活跃会话 (${(res.jobIds ?? jobIds ?? []).join(', ')})；请确认传的是 jobId 或当前目录的会话主题名（留空 "hbus wait" 可等待任意活跃任务），或用 "hbus ps" / "hbus stats" 核查。`
                : res.reason === 'empty'
                  ? '当前没有在运行的目标任务。'
                  : formatWaitTimeout();
    print(res, summary);
    return res.reason === 'error' || res.reason === 'unknown' ? 1 : 0;
  }

  if (cmd === 'cancel') {
    const explicitTopic = strVal(flags.topic).trim();
    const explicitThread = strVal(flags.thread).trim();
    const positional = String(rest[0] ?? '').trim();
    const target = positional || explicitTopic || explicitThread;
    if (!target) {
      io.err('请指定要取消的任务或会话名称。');
      return 2;
    }
    const payload = explicitTopic && !positional && !explicitThread
      ? { cwd: resolveCwd(flags), topic: explicitTopic }
      : explicitThread && !positional
        ? { ...cwdFor(explicitThread), thread: explicitThread }
        : { ...cwdFor(target), target };
    const op = flags.remove ? 'thread.remove' : 'thread.cancel';
    const res = await withDaemon((c) => c.call(op, { ...payload, ...(flags.remove && flags.force ? { force: true } : {}), ...callerMeta() }));
    if (flags.remove) {
      print(res, `已移除会话: ${res?.removed || target}`);
      return 0;
    }
    if (res?.cancelled === false) {
      const why = CANCEL_REASON_TEXT[res.reasonCode] || String(res.reason ?? '').trim() || '未找到运行中的任务';
      print(res, `未取消任务: ${target}（${why}）`);
      return 1;
    }
    const okMsg = res?.queued ? `已从排队队列移出任务: ${res.jobId || target}` : `已发送取消信号: ${target}`;
    print(res, okMsg);
    return 0;
  }

  return null;
}
