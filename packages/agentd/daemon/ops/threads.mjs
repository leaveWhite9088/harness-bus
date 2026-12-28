import { AGENTS, cliAvailability } from '../../core/env/index.mjs';
import { aliveCount, getAgent, lookupJobOwner, maxProcesses, probeThread } from '../../core/pool/index.mjs';
import { appendAudit, readTranscript } from '../../core/records/index.mjs';
import * as threads from '../../core/threads/index.mjs';
import { allocEvent, publish } from '../events.mjs';

const isManagedCaller = (args) => Boolean(args?._scopedWorkspaceId || args?.callerAgent || args?.caller === 'managed');

function assertManagedJobScope(args, ownerKey, op, target) {
  if (!isManagedCaller(args)) return;
  const callerWsId = args?._scopedWorkspaceId ?? (args?.callerAgent ? threads.findThreadByKey(args.callerAgent)?.ws?.id : null) ?? null;
  const ownerWsId = ownerKey ? (threads.findThreadByKey(ownerKey)?.ws?.id ?? null) : null;
  if (!callerWsId || !ownerWsId || callerWsId !== ownerWsId) {
    const actor = args?.callerAgent ? `agent:${args.callerAgent}` : 'managed';
    const detail = `managed child agent "${actor}" cannot cancel job outside its workspace`;
    appendAudit({ actor, project: callerWsId, op, target: String(target ?? ''), status: 'denied', detail });
    throw new Error(detail);
  }
}

function resolveKey(args) {
  return threads.resolveThreadTarget({
    thread: args?.thread,
    cwd: args?.cwd,
    topic: args?.topic,
    allowCrossWorkspaceHint: !isManagedCaller(args),
  }).key;
}

function resolveRemoveKey(args) {
  if (args?.target) {
    const raw = String(args.target).trim();
    const job = lookupJobOwner(raw);
    if (job) return job.threadKey;
    return threads.resolveThreadTarget({
      thread: raw,
      cwd: args?.cwd,
      allowCrossWorkspaceHint: !isManagedCaller(args),
    }).key;
  }
  if (args?.thread) return resolveKey(args);
  if (args?.jobId) {
    const jid = String(args.jobId).trim();
    const job = lookupJobOwner(jid);
    if (job) return job.threadKey;
    throw new Error(`unknown job "${jid}"`);
  }
  return resolveKey(args);
}

export function threadOps(ctx) {
  return {
    'thread.list': ({ cwd, onlyBusy, _scopedThreadKey = null } = {}) => {
      let workspaces = threads.listWorkspaces({ cwd });
      if (_scopedThreadKey) {
        workspaces = workspaces
          .map((w) => ({ ...w, threads: w.threads.filter((t) => t.key === _scopedThreadKey) }))
          .filter((w) => w.threads.length > 0);
      }
      const flat = workspaces.flatMap((w) => w.threads);
      const filtered = onlyBusy ? flat.filter((t) => t.busy || t.waiting > 0) : flat;
      return {
        workspaces: onlyBusy ? workspaces.map((w) => ({ ...w, threads: w.threads.filter((t) => t.busy || t.waiting > 0) })).filter((w) => w.threads.length > 0) : workspaces,
        threads: filtered,
        types: Object.keys(AGENTS),
        clis: cliAvailability(),
        limits: {
          alive: aliveCount(),
          maxProcesses: maxProcesses(),
          idleMinutes: Math.round((ctx?.idleInstanceMs ?? 900_000) / 60_000),
        },
      };
    },

    'thread.get': (args) => threads.getThreadView(resolveKey(args)),

    'thread.resolve': async (args) => {
      const isManaged = isManagedCaller(args);
      let res;
      try {
        res = await threads.resolveThread({ ...args, allowMutateExisting: !isManaged });
      } catch (err) {
        if (isManaged && /not allowed to mutate/i.test(err?.message ?? '')) {
          const actor = args?.callerAgent ? `agent:${args.callerAgent}` : 'managed';
          const callerWsId = args?.callerAgent ? (threads.findThreadByKey(args.callerAgent)?.ws?.id ?? null) : null;
          appendAudit({ actor, project: callerWsId, op: 'thread.resolve', target: args?.topic ?? null, status: 'denied', detail: err.message });
        }
        throw err;
      }
      publish(allocEvent('threads.changed', { workspaceId: res.thread.workspaceId, thread: res.key }));
      return res;
    },

    'thread.update': async (args) => {
      const key = resolveKey(args);
      const updated = await threads.updateThread(key, args);
      publish(allocEvent('threads.changed', { workspaceId: updated.workspaceId, thread: key }));
      return updated;
    },

    'thread.remove': async (args) => {
      const key = resolveRemoveKey(args);
      const res = await threads.removeThread(key, { guardUnabsorbed: !args?.force });
      publish(allocEvent('threads.changed', { thread: key, removed: true }));
      return res;
    },

    'thread.start': async (args) => {
      const a = getAgent(resolveKey(args));
      threads.assertThreadConfigured(a.name);
      let startPromise;
      const { prep } = await threads.runWithPreparedThread(a.name, {}, (p) => {
        startPromise = a.serialized(() => a.ensureReady(p.isolated ? p.cwd : undefined));
        return null;
      });
      if (prep.created) {
        const found = threads.findThreadByKey(a.name);
        publish(allocEvent('threads.changed', { workspaceId: found?.ws?.id ?? a.project, thread: a.name }));
      }
      try {
        await startPromise;
      } catch (err) {
        if (prep.isolated && prep.created) {
          await threads.finishThreadIsolationTurn(a.name, { ok: false, error: err }).catch(() => {});
          const found = threads.findThreadByKey(a.name);
          publish(allocEvent('threads.changed', { workspaceId: found?.ws?.id ?? a.project, thread: a.name }));
        }
        throw err;
      }
      if (prep.isolated && !a.busy && !a.inUse && a.waitingJobs().length === 0) {
        await threads.finishThreadIsolationTurn(a.name, { ok: true }).catch(() => {});
        const found = threads.findThreadByKey(a.name);
        publish(allocEvent('threads.changed', { workspaceId: found?.ws?.id ?? a.project, thread: a.name }));
      }
      return a.status();
    },

    'thread.probe': (args) => {
      const a = getAgent(resolveKey(args));
      threads.assertThreadConfigured(a.name);
      return probeThread(a, { timeoutMs: args?.timeoutMs ?? 45_000 });
    },

    'thread.recover': (args) => {
      const a = getAgent(resolveKey(args));
      a.recover();
      publish(allocEvent('agent.recovered', { agent: a.name, thread: a.name }));
      return a.status();
    },

    'thread.new': async (args) => {
      const a = getAgent(resolveKey(args));
      threads.assertThreadConfigured(a.name);
      if (a.inUse) {
        throw new Error(`cannot reset context while thread "${a.name}" is busy; stop the current task or wait for it to finish`);
      }
      const found = threads.findThreadByKey(a.name);
      if (found) {
        const resetRes = await threads.resetThreadContext(a.name);
        publish(allocEvent('threads.changed', { workspaceId: resetRes.workspaceId ?? a.project, thread: a.name, sessionId: null }));
        return { thread: a.name, sessionId: null, cwd: resetRes.cwd };
      }
      if (a.child) await a.shutdown({ clearQueue: false }).catch(() => {});
      a.sessionId = null;
      a.preferSession = null;
      if (a.tracker) a.tracker.lastUsage = null;
      publish(allocEvent('threads.changed', { workspaceId: a.project, thread: a.name, sessionId: null }));
      return { thread: a.name, sessionId: null, cwd: a.cwd };
    },

    'thread.handoff': async (args) => {
      const key = resolveKey(args);
      const res = await threads.handoffThreadContext(key, {
        ...(args?.mode !== undefined ? { mode: args.mode } : {}),
        ...(args?.reason !== undefined ? { reason: args.reason } : {}),
        ...(args?.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        ...(args?.type !== undefined ? { type: args.type } : {}),
        ...(args?.cli !== undefined ? { cli: args.cli } : {}),
        ...(args?.role !== undefined ? { role: args.role } : {}),
        ...(args?.model !== undefined ? { model: args.model } : {}),
        ...(args?.effort !== undefined ? { effort: args.effort } : {}),
        ...(args?.provider !== undefined ? { provider: args.provider } : {}),
        ...(args?.native ? { native: true } : {}),
      });
      if (res.recovered) {
        publish(allocEvent('agent.recovered', { agent: key, thread: key }));
      }
      publish(allocEvent('threads.changed', { workspaceId: res.workspaceId, thread: key, sessionId: null }));
      return res;
    },

    'thread.diff': async (args) => {
      const key = resolveKey(args);
      return threads.diffThreadWorktree(key, {
        ...(args?.maxDiffChars !== undefined ? { maxDiffChars: args.maxDiffChars } : {}),
        ...(args?.includePatch !== undefined ? { includePatch: Boolean(args.includePatch) } : {}),
      });
    },

    'thread.absorb': async (args) => {
      const key = resolveKey(args);
      const res = await threads.absorbThreadWorktree(key);
      const found = threads.findThreadByKey(key);
      publish(allocEvent('threads.changed', { workspaceId: found?.ws?.id ?? null, thread: key }));
      return res;
    },

    'thread.discard': async (args) => {
      const key = resolveKey(args);
      const res = await threads.discardThreadWorktree(key, { force: Boolean(args?.force) });
      const found = threads.findThreadByKey(key);
      publish(allocEvent('threads.changed', { workspaceId: found?.ws?.id ?? null, thread: key }));
      return res;
    },

    'thread.isolation': (args = {}) => {
      const isWrite =
        Boolean(args.set) ||
        Boolean(args.reset) ||
        args.symlinkDirs !== undefined ||
        args.setup !== undefined ||
        args.cleanup !== undefined ||
        args.hookTimeoutSec !== undefined ||
        args.cooldownHours !== undefined ||
        args.ttlDays !== undefined;
      return isWrite ? threads.setWorkspaceIsolationConfig(args) : threads.getWorkspaceIsolationConfig({ cwd: args.cwd });
    },

    'thread.orphans': (args = {}) => threads.inspectOrphanWorktrees({ prune: Boolean(args?.prune) }),

    'thread.transcript': (args) => {
      const a = getAgent(resolveKey(args));
      const sid = a.sessionId || a.preferSession;
      if (!sid) {
        if (args.sessionId) {
          throw new Error(`threads are 1:1 with sessions; thread "${a.name}" has no active session`);
        }
        return { entries: [], total: 0, hasMore: false, recorded: false };
      }
      if (args.sessionId && args.sessionId !== sid) {
        throw new Error(`threads are 1:1 with sessions; cannot read foreign session "${args.sessionId}" on thread "${a.name}"`);
      }
      return readTranscript(a.name, sid, { afterSeq: args.afterSeq, limit: args.limit, tail: args.tail });
    },

    'thread.cancel': (args) => {
      const cancelByJobId = (jid) => {
        const job = lookupJobOwner(jid);
        if (!job) throw new Error(`unknown job "${jid}"`);
        assertManagedJobScope(args, job.threadKey, 'thread.cancel', jid);
        if (job.state === 'finished' || !job.agent) {
          return { cancelled: false, jobId: jid, reasonCode: 'not_running', reason: '该任务已结束或不在运行/排队中' };
        }
        return job.agent.cancel(jid);
      };
      if (args?.target && !args?.thread && !args?.jobId) {
        const raw = String(args.target).trim();
        if (lookupJobOwner(raw)) return cancelByJobId(raw);
        const key = threads.resolveThreadTarget({
          thread: raw,
          cwd: args?.cwd,
          allowCrossWorkspaceHint: !isManagedCaller(args),
        }).key;
        return getAgent(key).cancel();
      }
      if (!args?.thread && args?.jobId) {
        return cancelByJobId(String(args.jobId).trim());
      }
      const key = resolveKey(args);
      return getAgent(key).cancel(args.jobId);
    },

    'thread.queue': (args) => {
      const a = getAgent(resolveKey(args));
      return { thread: a.name, running: a.run?.jobId ?? null, waiting: a.waitingJobs() };
    },

    'thread.queue.clear': (args) => {
      const a = getAgent(resolveKey(args));
      const removed = a.clearQueue();
      if (removed?.cleared > 0) publish(allocEvent('queue.changed', { thread: a.name, agent: a.name, waiting: a.waitingJobs() }));
      return { thread: a.name, removed };
    },

    'thread.promote': (args) => {
      const a = getAgent(resolveKey(args));
      const ok = a.promote(args.jobId);
      if (ok?.promoted) publish(allocEvent('queue.changed', { thread: a.name, agent: a.name, waiting: a.waitingJobs() }));
      return { thread: a.name, jobId: args.jobId, moved: Boolean(ok?.promoted), detail: ok, waiting: a.waitingJobs() };
    },
  };
}
