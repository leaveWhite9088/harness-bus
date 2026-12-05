import { join } from 'node:path';
import { GLOBAL_DIR, instanceIdOf, projectPath } from '../base/index.mjs';
import { AGENTS } from '../env/index.mjs';
import { AcpClient } from './acp/index.mjs';
import { assertProcessLimit, ensureProcessSlot, pool, withStartLock } from './registry.mjs';
import { canCompact, contextOf, markEphemeral, saved, savedAll } from './support/index.mjs';

export function buildInstance({ id, type, cwd, project = null, shortId = id, role = null, model = null, effort = null, sessionId = null, onSession = null, systemPrompt = null, mcpServers = [], provider = null, ephemeral = false }) {
  const base = AGENTS[type];
  if (!base) throw new Error(`unknown type "${type}"; available: ${Object.keys(AGENTS).join(', ')}`);
  if (!cwd || typeof cwd !== 'string') throw new Error('an instance needs a directory (cwd)');
  if (ephemeral) markEphemeral(id);
  const env = base.driver.instanceEnv
    ? base.driver.instanceEnv({
        id,
        sessionsDir: ephemeral
          ? join(GLOBAL_DIR, 'probe', `${type}-sessions`, id)
          : projectPath(id, `${type}-sessions`, instanceIdOf(id)),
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
    mcpServers,
    provider,
    project,
    shortId,
    role,
    label: `${base.label} (${shortId})`,
    defaultCwd: cwd,
    env,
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
          const oldestOpen = a.openTools.size ? (a.run.toolTrace ?? []).find((t) => !t.endedAt) : null;
          return {
            jobId: a.run.jobId,
            startedAt: a.run.startedAt,
            elapsedMs: now - a.run.startedAt,
            idleMs: Math.max(0, now - (a.run.lastSignalAt ?? a.run.startedAt)),
            phase: a.openTools.size ? 'tool' : (a.tracker.lastKind ?? 'starting'),
            tool: a.run.lastTool ?? null,
            lastToolInput: a.run.lastToolInput ?? null,
            toolCalls: a.run.toolCalls ?? 0,
            openTools: a.openTools.size,
            openToolMs: oldestOpen?.startedAt ? Math.max(0, now - oldestOpen.startedAt) : a.quietMs,
            openToolSummary: oldestOpen
              ? `${oldestOpen.title || oldestOpen.kind || oldestOpen.id}${oldestOpen.input ? `: ${String(oldestOpen.input).slice(0, 80)}` : ''}`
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
    provider: typeof a.spec.provider === 'function' ? a.spec.provider() : (a.spec.provider ?? null),
    sessionLabel: a.sessionId || a.preferSession ? (saved(a.name, a.sessionId ?? a.preferSession)?.label ?? null) : null,
    sessionNames: Object.entries(savedAll(a.name))
      .filter(([, m]) => m.label && !m.hidden)
      .sort(([, x], [, y]) => String(y.updatedAt ?? '').localeCompare(String(x.updatedAt ?? '')))
      .slice(0, 40)
      .map(([id, m]) => ({ label: m.label, active: id === a.sessionId })),
    model: a.child ? a.currentModel() : null,
  }));
}
