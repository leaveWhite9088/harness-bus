import { mkdirSync, rmSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { GLOBAL_DIR } from '../base/index.mjs';
import { AGENTS, defaultModelFor, effortOf, getCustomTool } from '../env/index.mjs';
import { cleanInstanceProvider } from '../providers/index.mjs';
import { buildInstance } from './instances.mjs';
import { providerChoiceOf } from './registry.mjs';
import { effectiveModelOf, unmarkEphemeral } from './support/index.mjs';

const PROBE_DIR = join(GLOBAL_DIR, 'probe');
const modelCache = new Map();
const modelInflight = new Map();
const effortCache = new Map();
const effortInflight = new Map();
const activeProbes = new Set();
let probeSeq = 0;

export const activeProbeCount = () => activeProbes.size;

export async function shutdownProbes() {
  await Promise.all([...activeProbes].map((p) => p.shutdown({ clearQueue: true, dispose: true }).catch(() => {})));
  activeProbes.clear();
}

function cleanupProbeArtifacts(type, probeId) {
  for (const dir of [join(PROBE_DIR, `${type}-sessions`, probeId), join(PROBE_DIR, 'provider-config', probeId)]) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

async function withProbeInstance(opts, fn, { clearQueue = false } = {}) {
  mkdirSync(PROBE_DIR, { recursive: true });
  const tmp = buildInstance({ ...opts, ephemeral: true, probe: true });
  activeProbes.add(tmp);
  try {
    return await fn(tmp);
  } finally {
    activeProbes.delete(tmp);
    await tmp.shutdown({ clearQueue: Boolean(clearQueue), dispose: true }).catch(() => {});
    unmarkEphemeral(tmp.name);
    cleanupProbeArtifacts(opts.type, tmp.name);
  }
}

function runMemoized(inflight, key, refresh, fn) {
  if (!refresh && inflight.has(key)) return inflight.get(key);
  const run = fn();
  if (!refresh) {
    inflight.set(key, run);
    run.finally(() => { if (inflight.get(key) === run) inflight.delete(key); }).catch(() => {});
  }
  return run;
}

const requireDriverType = (type) => {
  if (!AGENTS[type]) throw new Error(`unknown type "${type}"; available: ${Object.keys(AGENTS).join(', ')}`);
};

export async function probeModels(type, { refresh = false } = {}) {
  requireDriverType(type);
  const endpointOf = () => AGENTS[type]?.driver?.endpointInfo?.() ?? null;
  if (modelCache.has(type) && !refresh) {
    const endpoint = endpointOf();
    return { ...modelCache.get(type), ...(endpoint ? { endpoint } : {}) };
  }
  return runMemoized(modelInflight, type, refresh, () =>
    withProbeInstance({ id: `probe-${type}-${++probeSeq}`, type, cwd: PROBE_DIR }, async (tmp) => {
      const d = await tmp.describeModels();
      const opt = d.configOptions.find((o) => o.id === 'model');
      const endpoint = endpointOf();
      const out = {
        type,
        current: opt?.currentValue ?? null,
        default: defaultModelFor(type),
        models: (opt?.options ?? []).map((o) => ({ value: o.value, name: o.name ?? o.value, ...(o.description ? { description: o.description } : {}) })),
        effort: effortOf(d.configOptions),
        ...(endpoint ? { endpoint } : {}),
      };
      // Never cache empty lists so transient startup hiccups recover on next probe.
      if (out.models.length > 0) modelCache.set(type, out);
      return out;
    }),
  );
}

export async function probeEffort(type, model, { refresh = false, provider = null } = {}) {
  requireDriverType(type);
  const choice = provider ? cleanInstanceProvider(provider, type) : null;
  const key = `${type}|${model ?? ''}|${choice ? `${choice.id}/${choice.model}` : ''}`;
  if (effortCache.has(key) && !refresh) return effortCache.get(key);
  return runMemoized(effortInflight, key, refresh, () =>
    withProbeInstance({ id: `probe-${type}-e-${++probeSeq}`, type, cwd: PROBE_DIR, model: model || null, provider: choice }, async (tmp) => {
      // Some CLIs only reveal reasoning options after explicitly applying the model on the probe session.
      const out = effortOf((await tmp.describeModels({ forceModel: Boolean(model) })).configOptions);
      if (out?.options?.length > 0) effortCache.set(key, out);
      return out;
    }),
  );
}

export async function probeThread(agent, { timeoutMs = 45_000 } = {}) {
  if (agent.inUse) throw new Error(`${agent.name} is busy; wait for it to finish before probing`);
  const t0 = Date.now();
  return withProbeInstance(
    {
      id: `probe-${agent.type}-t-${++probeSeq}`,
      type: agent.type,
      cwd: existsSync(agent.spec.defaultCwd || '') ? agent.spec.defaultCwd : existsSync(agent.cwd || '') ? agent.cwd : PROBE_DIR,
      model: agent.preferModel,
      effort: agent.preferEffort,
      provider: providerChoiceOf(agent.spec),
    },
    async (tmp) => {
      try {
        const res = await tmp.startPrompt('【连通性预检】请勿调用任何工具、请勿读写任何文件，直接仅回复 OK 两个字母即可。', { timeoutMs }).done;
        return {
          ok: true,
          agent: agent.name,
          type: agent.type,
          ms: Date.now() - t0,
          model: effectiveModelOf(tmp, { metrics: res.metrics, preferModelName: true }),
          reply: String(res.text ?? '').trim().slice(0, 80),
        };
      } catch (err) {
        return { ok: false, agent: agent.name, type: agent.type, ms: Date.now() - t0, model: effectiveModelOf(tmp), error: err?.message ?? String(err) };
      }
    },
    { clearQueue: true },
  );
}

export async function probeCustomTool(id, { timeoutMs = 20_000 } = {}) {
  const tool = getCustomTool(id, { masked: true });
  if (!tool) throw new Error(`未找到自定义工具 "${id}"`);
  const budget = Math.max(2_000, Math.min(Number(timeoutMs) || 20_000, 120_000));
  const t0 = Date.now();
  return withProbeInstance(
    { id: `probe-tool-${tool.id}-${++probeSeq}`, type: tool.id, cwd: PROBE_DIR },
    async (tmp) => {
      let timer = null;
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          tmp.shutdown({ clearQueue: true, dispose: true }).catch(() => {});
          reject(new Error(`自定义工具 "${tool.id}" ACP 握手超时（>${Math.round(budget / 1000)}s）`));
        }, budget);
      });
      try {
        await Promise.race([tmp.ensureReady(PROBE_DIR), timeoutPromise]);
        const described = await Promise.race([tmp.describeModels(), timeoutPromise]);
        const modelOpt = described.configOptions.find((o) => o.id === 'model');
        return {
          ok: true,
          id: tool.id,
          name: tool.name,
          command: tool.command,
          resolvedCommand: tool.resolvedCommand,
          permission: tool.permission,
          worktree: tool.worktree,
          ms: Date.now() - t0,
          agentInfo: tmp.agentInfo ?? null,
          capabilities: tmp.capabilities ?? null,
          currentModel: modelOpt?.currentValue ?? null,
          models: (modelOpt?.options ?? []).map((o) => ({ value: o.value, name: o.name ?? o.value })),
          effort: effortOf(described.configOptions),
        };
      } catch (err) {
        return {
          ok: false,
          id: tool.id,
          name: tool.name,
          command: tool.command,
          resolvedCommand: tool.resolvedCommand,
          ms: Date.now() - t0,
          error: err?.message ?? String(err),
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    { clearQueue: true },
  );
}
