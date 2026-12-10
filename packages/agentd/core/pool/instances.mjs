import { join } from 'node:path';
import { GLOBAL_DIR, instanceIdOf, workspacePath } from '../base/index.mjs';
import { AGENTS } from '../env/index.mjs';
import { AcpClient } from './acp/index.mjs';
import { assertProcessLimit, ensureProcessSlot, pool, providerChoiceOf, withStartLock } from './registry.mjs';
import { canCompact, contextOf, markEphemeral, saved } from './support/index.mjs';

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
          const openRecs = a.openTools.size ? (a.run.toolTrace ?? []).filter((t) => !t.endedAt) : [];
          const activeOpen = openRecs.at(-1) ?? null;
          return {
            jobId: a.run.jobId,
            startedAt: a.run.startedAt,
            elapsedMs: now - a.run.startedAt,
            idleMs: Math.max(0, now - (a.run.lastSignalAt ?? a.run.startedAt)),
            phase: a.run.upstreamRetry ? 'reconnecting' : a.openTools.size ? 'tool' : (a.tracker.lastKind ?? 'starting'),
            upstreamRetry: a.run.upstreamRetry ?? null,
            tool: a.run.lastTool ?? null,
            lastToolInput: a.run.lastToolInput ?? null,
            toolCalls: a.run.toolCalls ?? 0,
            openTools: a.openTools.size,
            openToolMs: activeOpen?.startedAt ? Math.max(0, now - activeOpen.startedAt) : a.quietMs,
            openToolSummary: activeOpen
              ? `${activeOpen.title || activeOpen.kind || activeOpen.id}${activeOpen.input ? `: ${String(activeOpen.input).slice(0, 80)}` : ''}`
              : null,
            quietSince: a.openTools.size ? now - a.quietMs : null,
            thinking: a.run.thoughtChars,
            chars: a.run.text.length,
          };
        })()
      : null,
    waiting: a.waitingJobs().length,
    waitingJobs: a.waitingJobs(),
    unstable: a.unstable,
    lastError: a.child ? null : (a.lastError ?? null),
    context: contextOf(a),
    canCompact: canCompact(a.type),
    compactions: saved(a.name, a.sessionId ?? a.preferSession)?.compactions ?? 0,
    sessionId: a.sessionId,
    provider: providerChoiceOf(a.spec),
    model: a.child ? a.currentModel() : null,
    effort: a.child ? a.currentEffort() : null,
  }));
}
