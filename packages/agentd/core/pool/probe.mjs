import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { GLOBAL_DIR } from '../base/index.mjs';
import { AGENTS, defaultModelFor, effortOf } from '../env/index.mjs';
import { cleanInstanceProvider } from '../providers/index.mjs';
import { buildInstance } from './instances.mjs';
import { unmarkEphemeral } from './support/index.mjs';

const PROBE_DIR = join(GLOBAL_DIR, 'probe');
const modelCache = new Map();
const modelInflight = new Map();
const effortCache = new Map();
const effortInflight = new Map();
const activeProbes = new Set();
let probeSeq = 0;

export const activeProbeCount = () => activeProbes.size;

export async function shutdownProbes() {
  await Promise.all([...activeProbes].map((p) => p.shutdown({ clearQueue: true }).catch(() => {})));
  activeProbes.clear();
}

function cleanupProbeArtifacts(type, probeId) {
  for (const dir of [
    join(PROBE_DIR, `${type}-sessions`, probeId),
    join(PROBE_DIR, 'provider-config', probeId),
  ]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
    }
  }
}

export async function probeModels(type, { refresh = false } = {}) {
  if (!AGENTS[type]) throw new Error(`unknown type "${type}"; available: ${Object.keys(AGENTS).join(', ')}`);
  const endpointOf = () => AGENTS[type]?.driver?.endpointInfo?.() ?? null;
  if (modelCache.has(type) && !refresh) {
    const endpoint = endpointOf();
    return { ...modelCache.get(type), ...(endpoint ? { endpoint } : {}) };
  }
  if (!refresh && modelInflight.has(type)) return modelInflight.get(type);

  const run = (async () => {
    mkdirSync(PROBE_DIR, { recursive: true });
    const tmp = buildInstance({ id: `probe-${type}-${++probeSeq}`, type, cwd: PROBE_DIR, ephemeral: true, probe: true });
    activeProbes.add(tmp);
    try {
      const d = await tmp.describeModels();
      const opt = d.configOptions.find((o) => o.id === 'model');
      const endpoint = endpointOf();
      const out = {
        type,
        current: opt?.currentValue ?? null,
        default: defaultModelFor(type),
        models: (opt?.options ?? []).map((o) => ({
          value: o.value,
          name: o.name ?? o.value,
          ...(o.description ? { description: o.description } : {}),
        })),
        effort: effortOf(d.configOptions),
        ...(endpoint ? { endpoint } : {}),
      };
      // Never cache empty lists so transient startup hiccups recover on next probe.
      if (out.models.length > 0) modelCache.set(type, out);
      return out;
    } finally {
      activeProbes.delete(tmp);
      await tmp.shutdown().catch(() => {});
      unmarkEphemeral(tmp.name);
      cleanupProbeArtifacts(type, tmp.name);
    }
  })();

  if (!refresh) {
    modelInflight.set(type, run);
    run
      .finally(() => {
        if (modelInflight.get(type) === run) modelInflight.delete(type);
      })
      .catch(() => {});
  }
  return run;
}

export async function probeEffort(type, model, { refresh = false, provider = null } = {}) {
  if (!AGENTS[type]) throw new Error(`unknown type "${type}"; available: ${Object.keys(AGENTS).join(', ')}`);
  const choice = provider ? cleanInstanceProvider(provider, type) : null;
  const key = `${type}|${model ?? ''}|${choice ? `${choice.id}/${choice.model}` : ''}`;
  if (effortCache.has(key) && !refresh) return effortCache.get(key);
  if (!refresh && effortInflight.has(key)) return effortInflight.get(key);

  const run = (async () => {
    mkdirSync(PROBE_DIR, { recursive: true });
    const tmp = buildInstance({ id: `probe-${type}-e-${++probeSeq}`, type, cwd: PROBE_DIR, model: model || null, provider: choice, ephemeral: true, probe: true });
    activeProbes.add(tmp);
    try {
      // Some CLIs only reveal reasoning options after explicitly applying the model on the probe session.
      const out = effortOf((await tmp.describeModels({ forceModel: Boolean(model) })).configOptions);
      if (out?.options?.length > 0) effortCache.set(key, out);
      return out;
    } finally {
      activeProbes.delete(tmp);
      await tmp.shutdown().catch(() => {});
      unmarkEphemeral(tmp.name);
      cleanupProbeArtifacts(type, tmp.name);
    }
  })();

  if (!refresh) {
    effortInflight.set(key, run);
    run
      .finally(() => {
        if (effortInflight.get(key) === run) effortInflight.delete(key);
      })
      .catch(() => {});
  }
  return run;
}

export async function probeThread(agent, { timeoutMs = 45_000 } = {}) {
  if (agent.inUse) throw new Error(`${agent.name} is busy; wait for it to finish before probing`);
  mkdirSync(PROBE_DIR, { recursive: true });
  const prov = typeof agent.spec.provider === 'function' ? agent.spec.provider() : (agent.spec.provider ?? null);
  const tmp = buildInstance({
    id: `probe-${agent.type}-t-${++probeSeq}`,
    type: agent.type,
    cwd: agent.spec.defaultCwd || agent.cwd || PROBE_DIR,
    model: agent.preferModel,
    effort: agent.preferEffort,
    provider: prov,
    ephemeral: true,
    probe: true,
  });
  activeProbes.add(tmp);
  const t0 = Date.now();
  try {
    const res = await tmp.startPrompt('【连通性预检】请勿调用任何工具、请勿读写任何文件，直接仅回复 OK 两个字母即可。', { timeoutMs }).done;
    return {
      ok: true,
      agent: agent.name,
      type: agent.type,
      ms: Date.now() - t0,
      model: res.metrics?.modelName ?? res.metrics?.model ?? tmp.currentModel(),
      reply: String(res.text ?? '').trim().slice(0, 80),
    };
  } catch (err) {
    return {
      ok: false,
      agent: agent.name,
      type: agent.type,
      ms: Date.now() - t0,
      model: tmp.currentModel(),
      error: err?.message ?? String(err),
    };
  } finally {
    activeProbes.delete(tmp);
    await tmp.shutdown({ clearQueue: true }).catch(() => {});
    unmarkEphemeral(tmp.name);
    cleanupProbeArtifacts(agent.type, tmp.name);
  }
}
