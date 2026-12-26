import { CONFIG, ENDPOINT_FILE, PIPE_NAME, PORT, PROTOCOL, isMainModule, loadConfig, migrateLegacyProjectsDir, readAgentdVersion } from '../core/base/index.mjs';
import { initCustomTools } from '../core/env/index.mjs';
import { activeDeviceLoginCount, activeProbeCount, pool, seedContexts, shutdownDeviceLogins, shutdownProbes } from '../core/pool/index.mjs';
import { initRecords, pruneAllRunLogs, readReceipts, recordInterruptedJobs } from '../core/records/index.mjs';
import * as threads from '../core/threads/index.mjs';
import { allocEvent, onEvent, publish, publishEphemeral, publishLive } from './events.mjs';
import { scopeArgs } from './guard.mjs';
import { startLifecycle } from './lifecycle.mjs';
import { buildOps } from './ops/index.mjs';
import { startServer } from './server.mjs';

const log = (...a) => process.stderr.write(`[agentd] ${a.join(' ')}\n`);

export function boot() {
  const cfg = loadConfig();
  const idleMs = Number(process.env.AGENTD_IDLE_MIN || 30) * 60_000;
  const idleInstanceMs = Number(process.env.AGENTD_INSTANCE_IDLE_MIN || cfg?.limits?.idleMinutes || CONFIG?.limits?.idleMinutes || 15) * 60_000;
  const startedAt = new Date().toISOString();
  const version = readAgentdVersion();
  const isTcp = typeof PORT === 'number' && Number.isFinite(PORT) && PORT >= 0;

  let ownsEndpoint = false;
  let lifecycle;
  let setDrainingRef = null;
  const ops = buildOps({
    protocol: PROTOCOL,
    version,
    startedAt,
    idleInstanceMs,
    shutdown: (code) => lifecycle.shutdown(code),
    setDraining: (v) => setDrainingRef?.(v),
  });

  const { stats, server, setDraining } = startServer({
    ops,
    scopeArgs,
    pipe: PIPE_NAME,
    port: PORT,
    endpointFile: ENDPOINT_FILE,
    info: { protocol: PROTOCOL, version, startedAt },
    onListening: (endpoint) => {
      ownsEndpoint = true;
      const mig = migrateLegacyProjectsDir();
      if (mig.migrated) log(`migrated ${mig.migrated} legacy projects/ workspace folder(s) into workspaces/`);
      const pruned = pruneAllRunLogs();
      if (pruned) log(`removed ${pruned} run logs older than 14 days`);

      initCustomTools();
      initRecords();
      threads.setThreadHooks({
        onProgress: (agent, jobId, payload) => {
          stats.lastActivity = Date.now();
          publishEphemeral(jobId, { thread: agent.name, agent: agent.name, ...payload });
        },
        onRunStart: (agent, info) => {
          stats.lastActivity = Date.now();
          publishLive('job.running', { thread: agent.name, agent: agent.name, ...info });
        },
        onExit: (agent, info) => publishLive('agent.exit', { thread: agent.name, agent: agent.name, ...info }),
        onForcedStop: (agent, info) => publishLive('agent.forced-stop', { thread: agent.name, agent: agent.name, ...info }),
        onCompact: (agent, info) => publishLive('agent.compacted', { thread: agent.name, agent: agent.name, ...info }),
        onThreadsChanged: (info) => publish(allocEvent('threads.changed', info)),
      });
      onEvent((ev) => {
        if (ev.event === 'job.started' || ev.event === 'job.done') stats.lastActivity = Date.now();
      });
      threads.initThreads();

      const lostJobs = recordInterruptedJobs();
      seedContexts(readReceipts(500));
      for (const j of lostJobs) publish(allocEvent('job.interrupted', { ...j }));
      if (lostJobs.length) log(`interrupted by the last shutdown: ${lostJobs.map((j) => `${j.agent}/${j.jobId}`).join(', ')}`);
      log(`listening on ${endpoint} (pid ${process.pid})`);
      log(`threads: ${[...pool.keys()].join(', ') || '(none yet: created on demand)'}`);
    },
    log,
  });
  setDrainingRef = setDraining;

  lifecycle = startLifecycle({
    endpointFile: ENDPOINT_FILE,
    socketPath: isTcp ? null : PIPE_NAME,
    server,
    setDraining,
    ownsEndpoint: () => ownsEndpoint,
    pool,
    activeProbeCount: () => activeProbeCount() + activeDeviceLoginCount(),
    shutdownProbes: () => Promise.all([shutdownProbes(), shutdownDeviceLogins()]),
    sweepIdle: threads.sweepIdle,
    stats,
    idleMs,
    idleInstanceMs,
    log,
  });
  return { stats, lifecycle };
}

if (isMainModule(import.meta.url)) boot();
