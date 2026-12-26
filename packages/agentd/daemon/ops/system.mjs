import {
  AGENTS,
  cliAvailability,
  currentInstall,
  enrichAuthError,
  getCustomTool,
  listCustomTools,
  removeCustomTool,
  saveCustomTool,
} from '../../core/env/index.mjs';
import {
  activeDeviceLoginCount,
  activeProbeCount,
  cancelDeviceLogin,
  getAgent,
  getDeviceLoginStatus,
  pool,
  probeCustomTool,
  probeEffort,
  probeModels,
  startDeviceLogin,
  waitDeviceLogin,
} from '../../core/pool/index.mjs';
import { getRole, listRoles, removeRole, saveRole } from '../../core/prompts/index.mjs';
import { channelsForCli } from '../../core/providers/index.mjs';
import { computeMetrics, computeStats, readAudits, readDaemonLog, readReceipts } from '../../core/records/index.mjs';
import * as threads from '../../core/threads/index.mjs';
import { EPOCH, RING_MAX, eventsSince, subscribe, unsubscribe } from '../events.mjs';

const clampLimit = (v, fallback, max) => Math.max(1, Math.min(Math.floor(Number(v)) || fallback, max));

function resolvedPackages(driver) {
  const install = currentInstall();
  return Object.fromEntries(driver.packages.map(({ name }) => [name, install.dir(name)]));
}

export function systemOps(ctx) {
  return {
    hello: ({ verifyCli, _scopedWorkspaceId, _scopedThreadKey = null } = {}) => ({
      protocol: ctx.protocol,
      version: ctx.version ?? null,
      epoch: EPOCH,
      pid: process.pid,
      startedAt: ctx.startedAt,
      threads: _scopedThreadKey
        ? [...pool.keys()].filter((k) => k === _scopedThreadKey)
        : _scopedWorkspaceId
          ? [...pool.keys()].filter((k) => k.startsWith(`${_scopedWorkspaceId}~`))
          : [...pool.keys()],
      types: Object.keys(AGENTS),
      clis: cliAvailability(),
      ...(!_scopedWorkspaceId && Object.hasOwn(AGENTS, verifyCli) ? {
        resolvedPackages: resolvedPackages(AGENTS[verifyCli].driver),
      } : {}),
    }),

    // Which credential/config-dir variables this daemon's own environment carries, by name only:
    // a dispatch runs with the daemon's environment, not with the environment of the terminal that asked for it.
    'cli.auth': () => ({
      pid: process.pid,
      startedAt: ctx.startedAt,
      clis: Object.values(AGENTS)
        .filter((a) => !a.custom)
        .map((a) => ({
          type: a.type,
          envKeys: (a.driver?.auth?.envKeys ?? []).filter((k) => Boolean(process.env[k])),
          dirEnvKeys: (a.driver?.auth?.dir?.env ?? []).filter((k) => Boolean(process.env[k])),
        })),
    }),

    'auth.login.start': ({ cli, region, provider, method, timeoutSec } = {}) =>
      startDeviceLogin({ cli, region, provider, method, timeoutSec }),

    'auth.login.status': ({ cli } = {}) => getDeviceLoginStatus({ cli }),

    'auth.login.wait': ({ cli, timeoutMs } = {}) => waitDeviceLogin({ cli, timeoutMs }),

    'auth.login.cancel': ({ cli } = {}) => cancelDeviceLogin({ cli }),

    'events.since': ({ afterId, limit } = {}) => eventsSince(afterId, clampLimit(limit, 500, RING_MAX)),

    receipts: ({ limit, workspace, _scopedThreadKey = null } = {}) => ({
      receipts: readReceipts(clampLimit(limit, 50, 500), workspace ?? null, _scopedThreadKey ?? null),
    }),

    stats: ({ days, workspace, cwd, limit, _scopedWorkspaceId, _scopedThreadKey = null } = {}) => {
      const allWs = threads.listWorkspaces();
      const workspacesById = new Map();
      const threadsByKey = new Map();
      for (const ws of allWs) {
        workspacesById.set(ws.id, { id: ws.id, label: ws.label, root: ws.root });
        for (const th of ws.threads) threadsByKey.set(th.key, th);
      }
      let targetWs = _scopedWorkspaceId || (workspace ? String(workspace) : null);
      if (!targetWs && cwd) {
        const matched = threads.listWorkspaces({ cwd });
        targetWs = matched[0]?.id ?? '__none__';
      }
      return computeStats({ days, workspace: targetWs, agent: _scopedThreadKey ?? null, limit, threadsByKey, workspacesById });
    },

    audits: ({ limit, workspace } = {}) => ({ audits: readAudits(clampLimit(limit, 50, 500), workspace ?? null) }),

    metrics: ({ windowSec } = {}) =>
      computeMetrics({
        windowSec,
        queues: [...pool.values()].map((a) => ({ agent: a.name, inflight: a.inflight ?? 0, waiting: a.waitingJobs?.().length ?? 0 })),
      }),

    health: ({ _scopedWorkspaceId, _scopedThreadKey = null } = {}) => ({
      threads: (_scopedThreadKey
        ? [...pool.keys()].filter((k) => k === _scopedThreadKey)
        : _scopedWorkspaceId
          ? [...pool.keys()].filter((k) => k.startsWith(`${_scopedWorkspaceId}~`))
          : [...pool.keys()]
      ).map((name) => getAgent(name).status()),
    }),

    logs: ({ lines = 80 } = {}) => readDaemonLog(lines),

    'cli.models': ({ type, refresh = false }) =>
      probeModels(type, { refresh }).catch((err) => {
        throw enrichAuthError(type, err, { channels: channelsForCli(type) });
      }),

    'cli.effort': ({ type, model, refresh = false, provider } = {}) =>
      probeEffort(type, model, { refresh, provider }).catch((err) => {
        const providerId = typeof provider === 'string' ? provider.trim() : provider?.id ? String(provider.id).trim() : null;
        throw enrichAuthError(type, err, providerId ? { providerId } : { channels: channelsForCli(type) });
      }),

    'role.list': ({ cwd = null } = {}) => ({ roles: listRoles({ cwd }) }),

    'role.get': ({ id, cwd = null }) => {
      const role = getRole(id, { cwd });
      if (!role) throw new Error(`unknown role "${id}"`);
      return role;
    },

    'role.save': (spec) => saveRole(spec),

    'role.remove': ({ id }) => removeRole(id),

    'tool.list': () => ({ tools: listCustomTools({ masked: true }) }),

    'tool.save': async (spec = {}) => {
      const id = String(spec?.id ?? '').trim().toLowerCase();
      const matching = id ? [...pool.values()].filter((a) => a.type === id) : [];
      const busy = matching.filter((a) => a.inUse || a.inflight > 0 || a.waitingJobs().length > 0).map((a) => a.name);
      if (busy.length) {
        throw new Error(`自定义工具 "${id}" 有正在运行或排队的任务（${busy.join(', ')}），请等待完成或取消后再修改`);
      }
      const tool = saveCustomTool(spec);
      if (matching.length) {
        await Promise.all(matching.map((a) => a.shutdown({ clearQueue: false }).catch(() => {})));
      }
      return { tool };
    },

    'tool.remove': async ({ id } = {}) => {
      const key = String(id ?? '').trim().toLowerCase();
      if (!key || !getCustomTool(key, { masked: true })) throw new Error(`未找到自定义工具 "${id ?? ''}"`);
      const matching = [...pool.values()].filter((a) => a.type === key);
      const busy = matching.filter((a) => a.inUse || a.inflight > 0 || a.waitingJobs().length > 0).map((a) => a.name);
      if (busy.length) {
        throw new Error(`自定义工具 "${key}" 有正在运行或排队的任务（${busy.join(', ')}），请等待完成或取消后再删除`);
      }
      if (matching.length) {
        await Promise.all(matching.map((a) => a.shutdown({ clearQueue: false }).catch(() => {})));
      }
      return removeCustomTool(key);
    },

    'tool.test': ({ id, timeoutMs } = {}) => probeCustomTool(id, { timeoutMs }),

    subscribe: ({ jobId }, sock) => {
      if (jobId) subscribe(sock, jobId);
      return { subscribed: jobId ?? null };
    },

    unsubscribe: ({ jobId }, sock) => {
      if (jobId) unsubscribe(sock, jobId);
      return { subscribed: null };
    },

    'daemon.shutdown': () => {
      const busy = [...pool.values()].filter((a) => a.inUse || a.inflight > 0).map((a) => a.name);
      if (busy.length) throw new Error(`not stopping: still working on ${busy.join(', ')}`);
      if (activeDeviceLoginCount() > 0) throw new Error('not stopping: device login in progress');
      if (activeProbeCount() > 0) throw new Error('not stopping: probe in progress');
      ctx.setDraining?.(true);
      setTimeout(() => void ctx.shutdown(0), 200);
      return { stopping: true, pid: process.pid };
    },
  };
}
