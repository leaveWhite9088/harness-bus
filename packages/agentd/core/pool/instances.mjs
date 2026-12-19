import { join } from 'node:path';
import { GLOBAL_DIR, instanceIdOf, workspacePath } from '../base/index.mjs';
import { AGENTS, formatAuthHint } from '../env/index.mjs';
import { channelsForCli } from '../providers/index.mjs';
import { AcpClient } from './acp/index.mjs';
import { assertProcessLimit, ensureProcessSlot, pool, providerChoiceOf, withStartLock } from './registry.mjs';
import { canCompact, contextOf, effectiveEffortOf, effectiveModelOf, markEphemeral, saved } from './support/index.mjs';

export function buildInstance({ id, type, cwd, project = null, shortId = id, role = null, model = null, effort = null, sessionId = null, onSession = null, systemPrompt = null, provider = null, extraEnv = null, ephemeral = false, probe = false }) {
  const base = AGENTS[type];
  if (!base) throw new Error(`unknown type "${type}"; available: ${Object.keys(AGENTS).join(', ')}`);
  if (!cwd || typeof cwd !== 'string') throw new Error('an instance needs a directory (cwd)');
  if (probe) markEphemeral(id);
  const env = base.driver.instanceEnv
    ? base.driver.instanceEnv({
        id,
        sessionsDir: probe
          ? join(GLOBAL_DIR, 'probe', `${type}-sessions`, id)
          : workspacePath(id, `${type}-sessions`, instanceIdOf(id)),
      })
    : {};
  const spec = {
    ...base,
    type,
    model,
    effort,
    sessionId,
    onSession,
    systemPrompt,
    provider,
    ephemeral: Boolean(ephemeral),
    probe: Boolean(probe),
    project,
    shortId,
    role,
    label: `${base.label} (${shortId})`,
    defaultCwd: cwd,
    env,
    extraEnv,
  };
  return new AcpClient(id, spec, { assertProcessLimit, ensureProcessSlot, withStartLock });
}

function startErrorOf(a) {
  const message = a.sessions.startError;
  if (!message) return null;
  const providerId = providerChoiceOf(a.spec)?.id ?? null;
  const hint = formatAuthHint(a.type, message, providerId ? { providerId } : { channels: channelsForCli(a.type) });
  return hint ? `${message}\n${hint}` : message;
}

export function listInstances() {
  return [...pool.values()].map((a) => ({
    id: a.name,
    project: a.project,
    shortId: a.shortId,
    role: a.role,
    preferModel: a.preferModel,
    preferEffort: a.preferEffort,
    preferSession: a.preferSession,
    lastActive: a.lastActive,
    type: a.type,
    label: a.spec.label,
    cwd: a.spec.defaultCwd ?? null,
    alive: Boolean(a.child),
    busy: a.busy,
    activity: a.run
      ? (() => {
          const now = Date.now();
          const openInfo = a.tracker.openToolMetrics(now);
          return {
            jobId: a.run.jobId,
            startedAt: a.run.startedAt,
            elapsedMs: now - a.run.startedAt,
            idleMs: Math.max(0, now - (a.run.lastSignalAt ?? a.run.startedAt)),
            phase: a.run.upstreamRetry ? 'reconnecting' : openInfo.count ? 'tool' : (a.tracker.lastKind ?? 'starting'),
            upstreamRetry: a.run.upstreamRetry ?? null,
            tool: a.run.lastTool ?? null,
            lastToolInput: a.run.lastToolInput ?? null,
            toolCalls: a.run.toolCalls ?? 0,
            openTools: openInfo.count,
            openToolMs: openInfo.openToolMs,
            openToolSummary: openInfo.openToolSummary,
            quietSince: openInfo.count ? now - a.quietMs : null,
            thinking: a.run.thoughtChars,
            chars: a.run.text.length,
          };
        })()
      : null,
    waiting: a.waitingJobs().length,
    waitingJobs: a.waitingJobs(),
    unstable: a.unstable,
    lastError: startErrorOf(a) ?? (a.child ? null : (a.lastError ?? null)),
    context: contextOf(a),
    canCompact: canCompact(a.type),
    compactions: saved(a.name, a.sessionId ?? a.preferSession)?.compactions ?? 0,
    sessionId: a.sessionId,
    provider: providerChoiceOf(a.spec),
    model: a.child ? effectiveModelOf(a) : null,
    effort: a.child ? effectiveEffortOf(a) : null,
  }));
}
