import { AGENTS, cliAvailability } from '../../core/env/index.mjs';
import { aliveCount, getAgent, maxProcesses, pool } from '../../core/pool/index.mjs';
import { appendAudit, readTranscript } from '../../core/records/index.mjs';
import * as threads from '../../core/threads/index.mjs';
import { allocEvent, publish } from '../events.mjs';

const keyArg = (args) => args?.thread ?? args?.agent;

function resolveKey(args) {
  const direct = keyArg(args);
  if (direct) return direct;
  if (args?.cwd && args?.topic) {
    const found = threads.findThread({ cwd: args.cwd, topic: args.topic });
    if (found) return found.key;
  }
  throw new Error('thread key (or cwd + topic) is required');
}

export function threadOps(ctx) {
  return {
    'thread.list': ({ cwd, onlyBusy } = {}) => {
      const workspaces = threads.listWorkspaces({ cwd });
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
      const res = await threads.resolveThread({ ...args, allowMutateExisting: !isManaged });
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
      const key = resolveKey(args);
      const res = await threads.removeThread(key);
      publish(allocEvent('threads.changed', { thread: key, removed: true }));
      return res;
    },

    'thread.start': async (args) => {
      const a = getAgent(resolveKey(args));
      await a.serialized(() => a.ensureReady());
      return a.status();
    },

    'thread.probe': (args) => getAgent(resolveKey(args)).probe({ timeoutMs: args?.timeoutMs ?? 45_000 }),

    'thread.recover': (args) => {
      const a = getAgent(resolveKey(args));
      a.recover();
      publish(allocEvent('agent.recovered', { agent: a.name, thread: a.name }));
      return a.status();
    },

    'thread.renameSession': (args) => getAgent(resolveKey(args)).renameSession(args.sessionId, args.label),

    'thread.sessions': async (args) => getAgent(resolveKey(args)).listSessions(),

    'thread.use': async (args) => {
      const a = getAgent(resolveKey(args));
      if (a.inUse || a.waitingJobs().length > 0) {
        throw new Error(`cannot switch session while thread "${a.name}" is busy; stop the current task or wait for it to finish`);
      }
      return a.useSession(args.sessionId, args.cwd);
    },

    'thread.new': async (args) => {
      const a = getAgent(resolveKey(args));
      if (a.inUse || a.waitingJobs().length > 0) {
        throw new Error(`cannot reset/start a new session while thread "${a.name}" is busy; stop the current task or wait for it to finish`);
      }
      const sessionId = await a.newSession(args.cwd);
      if (args.label) a.renameSession(sessionId, args.label);
      const found = threads.findThreadByKey(a.name);
      publish(allocEvent('threads.changed', { workspaceId: found?.ws?.id ?? a.project, thread: a.name, sessionId }));
      return { thread: a.name, sessionId, cwd: a.cwd, label: args.label ?? null };
    },

    'thread.deleteSession': (args) => getAgent(resolveKey(args)).deleteSession(args.sessionId),

    'thread.models': async (args) => getAgent(resolveKey(args)).describeModels(args.sessionId),

    'thread.setModel': async (args) => {
      const a = getAgent(resolveKey(args));
      if (a.inUse || a.waitingJobs().length > 0) {
        throw new Error(`cannot change model option while thread "${a.name}" is busy; stop the current task or wait for it to finish`);
      }
      return a.setConfigOption(args.configId || 'model', args.value, args.sessionId);
    },

    'thread.transcript': (args) => {
      const a = getAgent(resolveKey(args));
      const sid = args.sessionId || a.sessionId || a.preferSession;
      if (!sid) throw new Error(`${a.name} has no active session; pass sessionId`);
      return readTranscript(a.name, sid, { afterSeq: args.afterSeq, limit: args.limit, tail: args.tail });
    },

    'thread.cancel': (args) => {
      if (!keyArg(args) && args?.jobId) {
        const jid = String(args.jobId);
        const owner = [...pool.values()].find(
          (a) => a.run?.jobId === jid || a.waitingJobs().some((w) => w.jobId === jid) || a.jobs.has(jid),
        );
        if (!owner) throw new Error(`unknown job "${jid}"`);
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
