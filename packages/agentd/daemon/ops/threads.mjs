import { AGENTS, cliAvailability } from '../../core/env/index.mjs';
import { aliveCount, findJobOwner, getAgent, maxProcesses, probeThread } from '../../core/pool/index.mjs';
import { appendAudit, readTranscript } from '../../core/records/index.mjs';
import * as threads from '../../core/threads/index.mjs';
import { allocEvent, publish } from '../events.mjs';

function resolveKey(args) {
  const direct = args?.thread;
  if (direct) return direct;
  if (args?.cwd && args?.topic) {
    const found = threads.findThread({ cwd: args.cwd, topic: args.topic });
    if (found) return found.key;
    const isManaged = Boolean(args?._scopedWorkspaceId || args?.callerAgent || args?.caller === 'managed');
    if (!isManaged) {
      const elsewhere = threads.findThreadsByTopicAcrossWorkspaces(args.topic);
      if (elsewhere.length === 1) {
        throw new Error(
          `unknown thread "${args.topic}" in "${args.cwd}"（其他工作区存在同名会话，请补加 -C "${elsewhere[0].ws.root}" 或使用完整 key: ${elsewhere[0].key}）`,
        );
      }
      if (elsewhere.length > 1) {
        throw new Error(
          `unknown thread "${args.topic}" in "${args.cwd}"（其他工作区存在 ${elsewhere.length} 个同名会话，请补加 -C <工作区目录> 或使用完整 key，例如: ${elsewhere[0].key}）`,
        );
      }
    }
    throw new Error(`unknown thread "${args.topic}" in "${args.cwd}"`);
  }
  throw new Error('thread key (or cwd + topic) is required');
}

function resolveRemoveKey(args) {
  if (args?.thread) return args.thread;
  if (args?.jobId) {
    const jid = String(args.jobId);
    const owner = findJobOwner(jid);
    if (owner) return owner.name;
    const stripped = jid.replace(/-[0-9a-z]+-[0-9a-z]{4}$/, '');
    if (stripped !== jid && threads.findThreadByKey(stripped)) return stripped;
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
      const isManaged = Boolean(args?.callerAgent) || args?.caller === 'managed';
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
      const res = await threads.removeThread(key);
      publish(allocEvent('threads.changed', { thread: key, removed: true }));
      return res;
    },

    'thread.start': async (args) => {
      const a = getAgent(resolveKey(args));
      threads.assertThreadConfigured(a.name);
      const prep = await threads.prepareThreadExecution(a.name);
      await a.serialized(() => a.ensureReady(prep.isolated ? prep.cwd : undefined));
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
      if (a.inUse || a.waitingJobs().length > 0) {
        throw new Error(`cannot reset context while thread "${a.name}" is busy; stop the current task or wait for it to finish`);
      }
      const found = threads.findThreadByKey(a.name);
      if (found && (found.th?.isolation?.mode === 'worktree' || !a.child)) {
        const resetRes = await threads.resetThreadContextLazy(a.name);
        publish(allocEvent('threads.changed', { workspaceId: resetRes.workspaceId ?? a.project, thread: a.name, sessionId: null }));
        return { thread: a.name, sessionId: null, cwd: resetRes.cwd };
      }
      const sessionId = await a.newSession(args.cwd);
      publish(allocEvent('threads.changed', { workspaceId: found?.ws?.id ?? a.project, thread: a.name, sessionId }));
      return { thread: a.name, sessionId, cwd: a.cwd };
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
      if (!args?.thread && args?.jobId) {
        const jid = String(args.jobId);
        const owner = findJobOwner(jid);
        if (!owner) {
          const stripped = jid.replace(/-[0-9a-z]{8,9}-[0-9a-z]{1,4}$/, '');
          const ownerThread = stripped !== jid && !threads.findThreadByKey(jid) ? threads.findThreadByKey(stripped) : null;
          if (ownerThread) {
            if (args?.callerAgent || args?.caller === 'managed') {
              const callerWs = args?.callerAgent ? threads.findThreadByKey(args.callerAgent)?.ws : null;
              if (!callerWs || callerWs.id !== ownerThread.ws.id) {
                const actor = args?.callerAgent ? `agent:${args.callerAgent}` : 'managed';
                const detail = `managed child agent "${actor}" cannot cancel job outside its workspace`;
                appendAudit({ actor, project: callerWs?.id ?? null, op: 'thread.cancel', target: jid, status: 'denied', detail });
                throw new Error(detail);
              }
            }
            return { cancelled: false, jobId: jid, reason: 'not running: it is over, or unknown' };
          }
          throw new Error(`unknown job "${jid}"`);
        }
        if (args?.callerAgent || args?.caller === 'managed') {
          const callerWs = args?.callerAgent ? threads.findThreadByKey(args.callerAgent)?.ws : null;
          const ownerWs = threads.findThreadByKey(owner.name)?.ws;
          if (!callerWs || !ownerWs || callerWs.id !== ownerWs.id) {
            const actor = args?.callerAgent ? `agent:${args.callerAgent}` : 'managed';
            const detail = `managed child agent "${actor}" cannot cancel job outside its workspace`;
            appendAudit({ actor, project: callerWs?.id ?? null, op: 'thread.cancel', target: jid, status: 'denied', detail });
            throw new Error(detail);
          }
        }
        return owner.cancel(jid);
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
