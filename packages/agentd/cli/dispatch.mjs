import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isRunning } from '../client/index.mjs';
import { callerMeta, resolveCwd, resolvePromptText, splitListArg, strVal, withDaemon } from './common.mjs';
import { authFixHint, formatCliStatusLines, formatFanoutResult, formatIsoTurnLine, formatList, formatModels, formatPs, formatRunResult, formatTail, threadCommandRef } from './format.mjs';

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
  const rawWait = flags['sync-wait'] !== undefined ? flags['sync-wait'] : flags.wait;
  const waitSec = rawWait !== undefined ? Number(rawWait) : defaultSec;
  const effectiveAsync = Boolean(flags.async) || (rawWait !== undefined && Number.isFinite(waitSec) && waitSec <= 0);
  const waitMs = effectiveAsync ? undefined : (Number.isFinite(waitSec) && waitSec > 0 ? waitSec * 1000 : defaultSec * 1000);
  const timeoutMs = flags.timeout ? Number(flags.timeout) * 1000 : undefined;
  return { effectiveAsync, waitMs, timeoutMs, rpcTimeoutMs: Math.max(900_000, (waitMs ?? 0) + 30_000) };
}

function providerPatchOf(flags) {
  if (flags.native || flags['clear-provider'] || flags.provider === '') return { provider: null };
  return strVal(flags.provider) ? { provider: String(flags.provider) } : {};
}

export async function runDispatchCli({ cmd, rest, flags, io, print }) {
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
    const cwd = resolveCwd(flags, { fallbackNull: true });
    const psOpts = { all: Boolean(flags.all) };
    const renderOnce = async () => {
      const running = await isRunning();
      const data = running
        ? { daemonRunning: true, ...(await withDaemon((c) => c.call('thread.list', { ...(cwd ? { cwd } : {}), ...callerMeta() }), { start: false })) }
        : { daemonRunning: false, workspaces: [], threads: [], types: [] };
      return data;
    };
    if (!flags.watch) {
      const data = await renderOnce();
      print(data, formatPs(data, psOpts));
      return 0;
    }
    const interval = Math.max(500, Number(flags.interval) || 1500);
    await new Promise((resolveDone) => {
      const tick = async () => {
        try {
          const data = await renderOnce();
          process.stdout.write('\x1b[2J\x1b[H');
          io.out(`${formatPs(data, psOpts)}\n\n(每 ${interval / 1000}s 刷新，按 Ctrl+C 退出)`);
        } catch (e) {
          io.err(`ps refresh error: ${e.message}`);
        }
      };
      void tick();
      const t = setInterval(tick, interval);
      const stop = () => {
        clearInterval(t);
        resolveDone();
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    return 0;
  }

  if (cmd === 'run') {
    if (flags.worktree && flags['no-worktree']) {
      io.err('参数冲突：不能同时指定 --worktree 与 --no-worktree。');
      return 2;
    }
    const prompt = await resolvePromptText(rest, flags);
    if (!prompt) {
      io.err('缺少任务内容：请提供提示词，或使用 --stdin / --file <路径>。');
      return 2;
    }
    const threadArg = strVal(flags.thread);
    const hasFullThreadKey = threadArg.includes('~');
    const cwd = hasFullThreadKey && !strVal(flags.cwd) ? undefined : resolveCwd(flags);
    const { effectiveAsync, waitMs, timeoutMs, rpcTimeoutMs } = parseRunTiming(flags, 90);
    const provPatch = providerPatchOf(flags);
    const isolate = flags.worktree ? true : flags['no-worktree'] ? false : undefined;
    const baseRef = strVal(flags.base) || undefined;
    try {
      const res = await withDaemon((c) =>
        c.call(
          'run',
          {
            ...(cwd ? { cwd } : {}),
            ...(flags.thread ? { thread: String(flags.thread) } : {}),
            ...(flags.topic ? { topic: String(flags.topic) } : {}),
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
      return 0;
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
    const cwd = resolveCwd(flags);
    const providerPatch = providerPatchOf(flags);
    const isolate = flags.worktree ? true : flags['no-worktree'] ? false : undefined;
    const baseRef = strVal(flags.base) || undefined;
    let targets = [];
    if (strVal(flags['spec-file'])) {
      const parsed = JSON.parse(readFileSync(resolve(String(flags['spec-file'])), 'utf8'));
      if (!Array.isArray(parsed)) {
        io.err('任务清单文件 (--spec-file) 必须为 JSON 数组。');
        return 2;
      }
      targets = parsed.map((item) => {
        if (typeof item === 'string') return { cli: item, ...providerPatch };
        return item && typeof item === 'object' && item.provider === undefined && 'provider' in providerPatch ? { ...item, ...providerPatch } : item;
      });
    } else if (strVal(flags.targets)) {
      const shared = {
        ...(strVal(flags.role) ? { role: String(flags.role) } : {}),
        ...(strVal(flags.model) ? { model: String(flags.model) } : {}),
        ...(strVal(flags.effort) ? { effort: String(flags.effort) } : {}),
        ...providerPatch,
        ...(strVal(flags.dir) ? { dir: String(flags.dir) } : {}),
      };
      targets = splitListArg(flags.targets).map((cli) => ({ cli, ...shared }));
    }
    if (!targets.length) {
      io.err('缺少并行目标：请指定 --targets claude,codex 或 --spec-file <json>。');
      return 2;
    }
    const needsPrompt = Boolean(flags.file || flags.stdin || rest.length > 0 || targets.some((t) => !t || typeof t !== 'object' || !t.prompt));
    const prompt = needsPrompt ? await resolvePromptText(rest, flags) : '';
    const { effectiveAsync, waitMs, timeoutMs, rpcTimeoutMs } = parseRunTiming(flags, 180);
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
    const explicitTopic = flags.topic && flags.topic !== true ? String(flags.topic).trim() : null;
    const target = rest[0] || flags.job || explicitTopic || flags.thread;
    if (!target) {
      io.err('请指定 jobId、会话主题名或 thread key。');
      return 2;
    }
    const mode = String(flags.mode || (flags.full ? 'full' : 'summary'));
    const cwd = resolveCwd(flags);
    const isExplicitTopic = Boolean(explicitTopic && explicitTopic === String(target).trim() && !flags.job && !flags.thread && !rest[0]);
    const snap = await withDaemon(async (c) => {
      if (isExplicitTopic) {
        return c.call('tail', { cwd, topic: target, mode, ...callerMeta() }).catch(() => null);
      }
      // Real jobIds always include '~' (workspace~thread-ts-rand), so check jobId first before thread key.
      const byJob = await c.call('tail', { jobId: target, mode, ...callerMeta() });
      if (byJob) return byJob;
      if (String(target).includes('~')) {
        try {
          return await c.call('tail', { thread: target, mode, ...callerMeta() });
        } catch {
          return null;
        }
      }
      return c.call('tail', { cwd, topic: target, mode, ...callerMeta() }).catch(() => null);
    });
    print(snap, formatTail(snap, mode, { full: Boolean(flags.full) }));
    return snap ? 0 : 1;
  }

  if (cmd === 'wait') {
    const jobIds = rest.length ? rest : null;
    const rawTimeoutSec = flags.timeout !== undefined ? Number(flags.timeout) : 60;
    const timeoutMs = Number.isFinite(rawTimeoutSec) && rawTimeoutSec >= 0 ? rawTimeoutSec * 1000 : 60_000;
    const stallWarnMs = flags['stall-warn'] !== undefined ? Number(flags['stall-warn']) * 1000 : 120_000;
    const rpcTimeoutMs = Math.max(900_000, timeoutMs + 30_000);
    const res = await withDaemon((c) => c.call('wait', { jobIds, timeoutMs, stallWarnMs, ...callerMeta() }, { timeoutMs: rpcTimeoutMs }));
    const waitHint = res.reason === 'error' ? (res.authHint || authFixHint(res.cli, res.error, null, { providerId: res.providerId ?? null })) : null;
    const waitIsoLine = formatIsoTurnLine(res.isolation, threadCommandRef(res));
    const summary =
      res.reason === 'done'
        ? `任务完成: ${res.jobId}${waitIsoLine ? `\n${waitIsoLine}` : ''}\n${formatTail(res.snapshot, 'summary')}`
        : res.reason === 'error'
          ? `任务失败: ${res.jobId} — ${res.error}${waitHint && !String(res.error ?? '').includes(waitHint) ? `\n${waitHint}` : ''}${waitIsoLine ? `\n${waitIsoLine}` : ''}\n${formatTail(res.snapshot, 'tools')}`
          : res.reason === 'stall'
            ? `静默预警: ${res.jobId} 长时间无进展\n${formatTail(res.snapshot, 'tools')}`
            : res.reason === 'empty'
              ? '当前没有在运行的目标任务。'
              : `等待超时，仍有 ${(res.active ?? []).length} 个任务在后台运行。`;
    print(res, summary);
    return res.reason === 'error' ? 1 : 0;
  }

  if (cmd === 'cancel') {
    const explicitTopic = flags.topic && flags.topic !== true ? String(flags.topic).trim() : null;
    const target = rest[0] || explicitTopic || flags.thread;
    if (!target) {
      io.err('请指定要取消的任务或会话名称。');
      return 2;
    }
    const cwd = resolveCwd(flags);
    const isExplicitTopic = Boolean(explicitTopic && explicitTopic === String(target).trim() && !flags.thread && !rest[0]);
    const res = await withDaemon(async (c) => {
      if (flags.remove) {
        if (!isExplicitTopic && String(target).includes('~')) {
          try {
            return await c.call('thread.remove', { thread: target, ...callerMeta() });
          } catch (err) {
            if (!/unknown thread/i.test(err?.message ?? '')) throw err;
            return c.call('thread.remove', { jobId: target, ...callerMeta() });
          }
        }
        try {
          return await c.call('thread.remove', { cwd, topic: target, ...callerMeta() });
        } catch (err) {
          if (!/thread key|unknown thread/i.test(err?.message ?? '')) throw err;
          return c.call('thread.remove', { jobId: target, ...callerMeta() });
        }
      }
      // Try cancelling by exact jobId first (covers real jobIds with '~', waitingJobs, and cross-cwd tasks).
      if (!isExplicitTopic) {
        let unknownJob = false;
        try {
          return await c.call('thread.cancel', { jobId: target, ...callerMeta() });
        } catch (err) {
          if (!/unknown job/i.test(err?.message ?? '')) throw err;
          unknownJob = true;
        }
        if (String(target).includes('~')) {
          try {
            return await c.call('thread.cancel', { thread: target, ...callerMeta() });
          } catch (err) {
            if (unknownJob && /unknown thread/i.test(err?.message ?? '') && /~.+-[0-9a-z]{8,9}-[0-9a-z]{1,4}$/.test(String(target))) {
              return { cancelled: false, jobId: target, reason: 'not running' };
            }
            throw err;
          }
        }
      }
      const byTopic = await c.call('thread.list', { cwd, ...callerMeta() });
      const found = (byTopic.threads ?? []).find(
        (t) => t.topic === target || t.id === target || t.activity?.jobId === target || (t.waitingJobs ?? []).some((w) => w.jobId === target),
      );
      if (!found) throw new Error(`未找到匹配的会话或任务: ${target}`);
      const isJob = found.activity?.jobId === target || (found.waitingJobs ?? []).some((w) => w.jobId === target);
      return c.call('thread.cancel', { thread: found.key, jobId: isJob ? target : undefined, ...callerMeta() });
    });
    if (flags.remove) {
      print(res, `已移除会话: ${res?.removed || target}`);
      return 0;
    }
    if (res?.cancelled === false) {
      const rawReason = String(res.reason ?? '').trim();
      const why = /no active (?:session|run)/i.test(rawReason)
        ? '当前会话空闲，没有正在运行的任务'
        : /not running/i.test(rawReason)
          ? '该任务已结束或不在运行/排队中'
          : rawReason || '未找到运行中的任务';
      print(res, `未取消任务: ${target}（${why}）`);
      return 1;
    }
    const okMsg = res?.queued ? `已从排队队列移出任务: ${res.jobId || target}` : `已发送取消信号: ${target}`;
    print(res, okMsg);
    return 0;
  }

  return null;
}
