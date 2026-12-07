import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isRunning } from '../client/index.mjs';
import { callerMeta, resolveCwd, resolvePromptText, withDaemon } from './common.mjs';
import { authFixHint, formatFanoutResult, formatList, formatModels, formatPs, formatRunResult, formatTail } from './format.mjs';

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
      const installedClis = cliStatus ? cliStatus.filter((x) => x.installed).map((x) => x.type) : th.types;
      const missingClis = cliStatus ? cliStatus.filter((x) => !x.installed).map((x) => x.type) : [];
      return {
        clis: th.types,
        installedClis,
        missingClis,
        ...(cliStatus ? { cliStatus } : {}),
        roles: rl.roles,
        workspaces: th.workspaces,
        providers: pv.providers,
      };
    });
    print(data, formatList(data));
    return 0;
  }

  if (cmd === 'models') {
    const cli = rest[0] || (flags.cli ? String(flags.cli) : '');
    const refresh = Boolean(flags.refresh);
    let hintMap = null;
    try {
      const data = await withDaemon(async (c) => {
        const [hello, pv] = await Promise.all([
          c.call('hello', { ...callerMeta() }),
          c.call('provider.list', { ...callerMeta() }),
        ]);
        const cliStatus = Array.isArray(hello.clis) ? hello.clis : null;
        hintMap = cliStatus ? Object.fromEntries(cliStatus.filter((x) => x.authHint).map((x) => [x.type, x.authHint])) : null;
        if (!cli) {
          const installedClis = cliStatus ? cliStatus.filter((x) => x.installed).map((x) => x.type) : (hello.types ?? []);
          const missingClis = cliStatus ? cliStatus.filter((x) => !x.installed).map((x) => x.type) : [];
          return {
            clis: hello.types ?? [],
            installedClis,
            missingClis,
            ...(cliStatus ? { cliStatus } : {}),
            providers: pv.providers ?? [],
          };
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
          ...(data.cliStatus
            ? [
                `已就绪工具 (${data.installedClis.length}): ${data.installedClis.length ? data.installedClis.join(', ') : '(暂无)'}`,
                ...(data.missingClis.length ? [`未安装工具 (${data.missingClis.length}): ${data.missingClis.join(', ')}`] : []),
              ]
            : [`原生工具: ${data.clis.join(', ')}`]),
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
        ? await withDaemon((c) => c.call('thread.list', { ...(cwd ? { cwd } : {}), ...callerMeta() }), { start: false })
        : { workspaces: [], threads: [], types: [] };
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
    const prompt = await resolvePromptText(rest, flags);
    if (!prompt) {
      io.err('缺少任务内容：请提供提示词，或使用 --stdin / --file <路径>。');
      return 2;
    }
    const cwd = resolveCwd(flags);
    const rawWait = flags['sync-wait'] !== undefined ? flags['sync-wait'] : flags.wait;
    const waitSec = rawWait !== undefined ? Number(rawWait) : 90;
    const effectiveAsync = Boolean(flags.async) || (rawWait !== undefined && Number.isFinite(waitSec) && waitSec <= 0);
    const waitMs = effectiveAsync ? undefined : (Number.isFinite(waitSec) && waitSec > 0 ? waitSec * 1000 : 90_000);
    const timeoutMs = flags.timeout ? Number(flags.timeout) * 1000 : undefined;
    const rpcTimeoutMs = Math.max(900_000, (waitMs ?? 0) + 30_000);
    try {
      const res = await withDaemon((c) =>
        c.call(
          'run',
          {
            cwd,
            ...(flags.thread ? { thread: String(flags.thread) } : {}),
            ...(flags.topic ? { topic: String(flags.topic) } : {}),
            ...(flags.cli ? { cli: String(flags.cli) } : {}),
            ...(flags.role ? { role: String(flags.role) } : {}),
            ...(flags.model ? { model: String(flags.model) } : {}),
            ...(flags.effort ? { effort: String(flags.effort) } : {}),
            ...(flags.native || flags['clear-provider'] || flags.provider === ''
              ? { provider: null }
              : flags.provider && flags.provider !== true
                ? { provider: String(flags.provider) }
                : {}),
            ...(flags.dir ? { dir: String(flags.dir) } : {}),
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
      const hint = authFixHint(flags.cli, err.message);
      if (hint) io.err(hint);
      return 1;
    }
  }

  if (cmd === 'fanout') {
    const cwd = resolveCwd(flags);
    const prompt = await resolvePromptText(rest, flags);
    let targets = [];
    if (flags['spec-file']) {
      targets = JSON.parse(readFileSync(resolve(String(flags['spec-file'])), 'utf8'));
    } else if (flags.targets) {
      targets = String(flags.targets)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((cli) => ({
          cli,
          ...(flags.role ? { role: String(flags.role) } : {}),
          ...(flags.model ? { model: String(flags.model) } : {}),
          ...(flags.effort ? { effort: String(flags.effort) } : {}),
          ...(flags.provider ? { provider: String(flags.provider) } : {}),
          ...(flags.dir ? { dir: String(flags.dir) } : {}),
        }));
    }
    if (!targets.length) {
      io.err('缺少并行目标：请指定 --targets claude,codex 或 --spec-file <json>。');
      return 2;
    }
    const rawWait = flags['sync-wait'] !== undefined ? flags['sync-wait'] : flags.wait;
    const waitSec = rawWait !== undefined ? Number(rawWait) : 180;
    const effectiveAsync = Boolean(flags.async) || (rawWait !== undefined && Number.isFinite(waitSec) && waitSec <= 0);
    const waitMs = effectiveAsync ? undefined : (Number.isFinite(waitSec) && waitSec > 0 ? waitSec * 1000 : 180_000);
    const timeoutMs = flags.timeout ? Number(flags.timeout) * 1000 : undefined;
    const rpcTimeoutMs = Math.max(900_000, (waitMs ?? 0) + 30_000);
    const res = await withDaemon((c) =>
      c.call(
        'fanout',
        {
          cwd,
          ...(flags.dir ? { dir: String(flags.dir) } : {}),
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
    const target = rest[0] || flags.job || flags.topic || flags.thread;
    if (!target) {
      io.err('请指定 jobId、工作线主题名或 thread key。');
      return 2;
    }
    const mode = String(flags.mode || (flags.full ? 'full' : 'summary'));
    const cwd = resolveCwd(flags);
    const snap = await withDaemon(async (c) => {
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
    const timeoutMs = (Number(flags.timeout) || 60) * 1000;
    const stallWarnMs = flags['stall-warn'] !== undefined ? Number(flags['stall-warn']) * 1000 : 120_000;
    const rpcTimeoutMs = Math.max(900_000, timeoutMs + 30_000);
    const res = await withDaemon((c) => c.call('wait', { jobIds, timeoutMs, stallWarnMs, ...callerMeta() }, { timeoutMs: rpcTimeoutMs }));
    const waitHint = res.reason === 'error' ? (res.authHint || authFixHint(res.cli, res.error)) : null;
    const summary =
      res.reason === 'done'
        ? `任务完成: ${res.jobId}\n${formatTail(res.snapshot, 'summary')}`
        : res.reason === 'error'
          ? `任务失败: ${res.jobId} — ${res.error}${waitHint && !String(res.error ?? '').includes(waitHint) ? `\n${waitHint}` : ''}\n${formatTail(res.snapshot, 'tools')}`
          : res.reason === 'stall'
            ? `静默预警: ${res.jobId} 长时间无进展\n${formatTail(res.snapshot, 'tools')}`
            : res.reason === 'empty'
              ? '当前没有在运行的目标任务。'
              : `等待超时，仍有 ${(res.active ?? []).length} 个任务在后台运行。`;
    print(res, summary);
    return res.reason === 'error' ? 1 : 0;
  }

  if (cmd === 'cancel') {
    const target = rest[0] || flags.topic || flags.thread;
    if (!target) {
      io.err('请指定要取消的任务或工作线名称。');
      return 2;
    }
    const cwd = resolveCwd(flags);
    const res = await withDaemon(async (c) => {
      if (flags.remove) {
        if (String(target).includes('~')) {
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
      try {
        return await c.call('thread.cancel', { jobId: target, ...callerMeta() });
      } catch (err) {
        if (!/unknown job/i.test(err?.message ?? '')) throw err;
      }
      if (String(target).includes('~')) return c.call('thread.cancel', { thread: target, ...callerMeta() });
      const byTopic = await c.call('thread.list', { cwd, ...callerMeta() });
      const found = (byTopic.threads ?? []).find(
        (t) => t.topic === target || t.id === target || t.activity?.jobId === target || (t.waitingJobs ?? []).some((w) => w.jobId === target),
      );
      if (!found) throw new Error(`未找到匹配的工作线或任务: ${target}`);
      const isJob = found.activity?.jobId === target || (found.waitingJobs ?? []).some((w) => w.jobId === target);
      return c.call('thread.cancel', { thread: found.key, jobId: isJob ? target : undefined, ...callerMeta() });
    });
    print(res, flags.remove ? `已移除工作线: ${res?.removed || target}` : `已发送取消信号: ${target}`);
    return 0;
  }

  return null;
}
