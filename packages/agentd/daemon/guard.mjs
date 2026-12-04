import { pool } from '../core/pool/index.mjs';
import { appendAudit } from '../core/records/index.mjs';
import * as threads from '../core/threads/index.mjs';

export const THREAD_ARG_OPS = new Set([
  'thread.get',
  'thread.update',
  'thread.remove',
  'thread.start',
  'thread.probe',
  'thread.sessions',
  'thread.use',
  'thread.new',
  'thread.deleteSession',
  'thread.models',
  'thread.setModel',
  'thread.transcript',
  'thread.queue',
  'thread.queue.clear',
  'thread.promote',
  'thread.cancel',
  'run',
  'tail',
]);

// Fail-closed allowlist for managed child agents (`callerAgent` present via HARNESS_BUS_MANAGED_AGENT).
// Child executors cannot touch provider secrets, delete/mutate threads, edit roles, inspect audits, or shut down the daemon.
export const MANAGED_AGENT_ALLOWED = new Set([
  'hello',
  'subscribe',
  'unsubscribe',
  'thread.list',
  'thread.get',
  'thread.resolve',
  'thread.transcript',
  'thread.queue',
  'thread.cancel',
  'run',
  'fanout',
  'tail',
  'wait',
  'role.list',
  'role.get',
  'provider.list',
  'cli.models',
  'cli.effort',
  'health',
  'receipts',
]);

const WORKSPACE_SCOPED_OPS = new Set([
  'thread.list',
  'thread.get',
  'thread.resolve',
  'thread.transcript',
  'thread.queue',
  'thread.cancel',
  'run',
  'fanout',
  'tail',
  'wait',
  'receipts',
  'subscribe',
  'health',
]);

function deny(actor, project, op, target, detail) {
  appendAudit({ actor, project: project ?? null, op, target: target ?? null, status: 'denied', detail });
  throw new Error(detail);
}

function resolveCallerWorkspace(callerAgent) {
  if (!callerAgent) return null;
  const found = threads.findThreadByKey(callerAgent);
  if (found) return found.ws;
  const sepAt = callerAgent.indexOf(threads.SEP);
  if (sepAt > 0) return threads.getWorkspace(callerAgent.slice(0, sepAt));
  return null;
}

function workspaceIdFromKey(key) {
  if (!key) return null;
  const str = String(key);
  const found = threads.findThreadByKey(str);
  if (found) return found.ws.id;
  const sepAt = str.indexOf(threads.SEP);
  return sepAt > 0 ? str.slice(0, sepAt) : null;
}

function findJobOwnerInPool(jobId) {
  const jid = String(jobId);
  return (
    [...pool.values()].find(
      (a) => a.run?.jobId === jid || a.jobs.has(jid) || a.waitingJobs().some((w) => w.jobId === jid),
    ) ?? null
  );
}

function checkManagedCaller(op, args) {
  const callerAgent = args?.callerAgent ? String(args.callerAgent).trim() : '';
  const isManaged = Boolean(callerAgent) || args?.caller === 'managed';
  if (!isManaged) return { isManaged: false, actor: args?.caller ?? 'user', callerWs: null, overrides: {} };

  const actor = callerAgent ? `agent:${callerAgent}` : 'managed';
  if (!MANAGED_AGENT_ALLOWED.has(op)) {
    deny(actor, null, op, args?.thread ?? args?.agent ?? args?.id ?? null, `managed child agent "${actor}" is not allowed to call "${op}"`);
  }

  const callerWs = resolveCallerWorkspace(callerAgent);
  const overrides = {};

  const requireCallerWs = (target) => {
    if (!callerWs) {
      deny(actor, null, op, target ?? null, `managed child agent "${actor}" has no registered workspace scope for "${op}"`);
    }
    return callerWs;
  };

  const checkDirInsideCaller = (rawPath, label) => {
    if (!rawPath) return null;
    const ws = requireCallerWs(String(rawPath));
    try {
      return threads.resolveInside(ws.root, rawPath);
    } catch (err) {
      deny(actor, ws.id, op, String(rawPath), err?.message ?? String(err));
    }
  };

  const checkCwdAndDir = (cwdVal, dirVal, labelPrefix = '') => {
    const safeCwd = cwdVal ? checkDirInsideCaller(cwdVal, `${labelPrefix}cwd`) : null;
    if (dirVal) {
      const ws = requireCallerWs(String(dirVal));
      const base = safeCwd || ws.root;
      try {
        const joined = threads.resolveInside(base, dirVal);
        threads.resolveInside(ws.root, joined);
      } catch (err) {
        deny(actor, ws.id, op, String(dirVal), err?.message ?? String(err));
      }
    }
  };

  const checkThreadBelongsToCaller = (targetKey) => {
    if (!targetKey) return;
    const ws = requireCallerWs(String(targetKey));
    const targetWsId = workspaceIdFromKey(targetKey);
    if (!targetWsId || targetWsId !== ws.id) {
      deny(actor, ws.id, op, String(targetKey), `managed child agent "${actor}" cannot access thread outside its workspace`);
    }
  };

  const checkJobBelongsToCaller = (jobId, { strict = false } = {}) => {
    const ws = requireCallerWs(jobId ? String(jobId) : null);
    const jid = String(jobId ?? '').trim();
    if (!jid || jid === '*') {
      deny(actor, ws.id, op, jid || '*', `managed child agent "${actor}" cannot access wildcard or empty job scope`);
    }
    const owner = findJobOwnerInPool(jid);
    if (owner) {
      const ownerWsId = workspaceIdFromKey(owner.name);
      if (!ownerWsId || ownerWsId !== ws.id) {
        deny(actor, ws.id, op, jid, `managed child agent "${actor}" cannot access job outside its workspace`);
      }
      return;
    }
    const sepAt = jid.indexOf(threads.SEP);
    if (sepAt > 0) {
      const prefixWs = jid.slice(0, sepAt);
      if (prefixWs !== ws.id) {
        deny(actor, ws.id, op, jid, `managed child agent "${actor}" cannot access job outside its workspace`);
      }
      return;
    }
    if (strict) {
      deny(actor, ws.id, op, jid, `managed child agent "${actor}" cannot subscribe to unowned job "${jid}"`);
    }
  };

  if (op === 'hello') {
    overrides._scopedWorkspaceId = callerWs?.id ?? '__none__';
    return { isManaged: true, actor, callerWs, overrides };
  }

  if (op === 'role.list' || op === 'role.get') {
    if (args?.cwd) checkDirInsideCaller(args.cwd, 'cwd');
    return { isManaged: true, actor, callerWs, overrides };
  }

  if (!WORKSPACE_SCOPED_OPS.has(op)) {
    return { isManaged: true, actor, callerWs, overrides };
  }

  const ws = requireCallerWs(args?.thread ?? args?.agent ?? args?.jobId ?? args?.workspace ?? args?.cwd ?? null);
  overrides._scopedWorkspaceId = ws.id;

  if (op === 'thread.list') {
    if (args?.cwd) {
      overrides.cwd = checkDirInsideCaller(args.cwd, 'cwd');
    } else {
      overrides.cwd = ws.root;
    }
    return { isManaged: true, actor, callerWs: ws, overrides };
  }

  if (op === 'receipts') {
    if (args?.workspace && String(args.workspace) !== ws.id) {
      deny(actor, ws.id, op, String(args.workspace), `managed child agent "${actor}" cannot inspect receipts outside its workspace`);
    }
    overrides.workspace = ws.id;
    return { isManaged: true, actor, callerWs: ws, overrides };
  }

  if (op === 'health') {
    return { isManaged: true, actor, callerWs: ws, overrides };
  }

  if (op === 'subscribe') {
    checkJobBelongsToCaller(args?.jobId, { strict: true });
    return { isManaged: true, actor, callerWs: ws, overrides };
  }

  if (op === 'wait') {
    if (Array.isArray(args?.jobIds)) {
      for (const jid of args.jobIds) checkJobBelongsToCaller(jid);
    }
    return { isManaged: true, actor, callerWs: ws, overrides };
  }

  const targetKey = args?.thread ?? args?.agent ?? null;
  if (targetKey) {
    checkThreadBelongsToCaller(targetKey);
    if (op === 'run' && args?.model) {
      const existing = threads.findThreadByKey(targetKey);
      if (existing && String(args.model) !== String(existing.th?.model ?? '')) {
        deny(actor, ws.id, op, String(targetKey), `managed child agent "${actor}" is not allowed to mutate model on existing thread "${targetKey}"`);
      }
    }
  }
  if (args?.jobId) {
    checkJobBelongsToCaller(args.jobId);
  }
  checkCwdAndDir(args?.cwd, args?.dir);

  if (op === 'fanout' && Array.isArray(args?.targets)) {
    for (const item of args.targets) {
      if (!item || typeof item !== 'object') continue;
      if (item.thread ?? item.agent) checkThreadBelongsToCaller(item.thread ?? item.agent);
      checkCwdAndDir(item.cwd, item.dir, 'fanout target ');
    }
  }

  return { isManaged: true, actor, callerWs: ws, overrides };
}

export function scopeArgs(op, args) {
  const cleanArgs = args && typeof args === 'object' ? { ...args } : {};
  delete cleanArgs._scopedWorkspaceId;

  const { actor, overrides } = checkManagedCaller(op, cleanArgs);
  const nextArgs = Object.keys(overrides).length ? { ...cleanArgs, ...overrides } : cleanArgs;

  const threadKey = nextArgs?.thread ?? nextArgs?.agent ?? null;
  if (!threadKey || !THREAD_ARG_OPS.has(op)) return nextArgs;

  const found = threads.findThreadByKey(threadKey);
  if (found && nextArgs?.cwd) {
    try {
      const safeCwd = threads.resolveInside(found.ws.root, nextArgs.cwd);
      return { ...nextArgs, cwd: safeCwd };
    } catch (err) {
      deny(actor, found.ws.id, op, String(nextArgs.cwd), err?.message ?? String(err));
    }
  }
  return nextArgs;
}
