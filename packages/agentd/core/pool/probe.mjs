import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { GLOBAL_DIR, projectPath } from '../base/index.mjs';
import { AGENTS, defaultModelFor, effortOf } from '../env/index.mjs';
import { cleanInstanceProvider } from '../providers/index.mjs';
import { buildInstance } from './instances.mjs';
import { unmarkEphemeral } from './support/index.mjs';

const PROBE_DIR = join(GLOBAL_DIR, 'probe');
const modelCache = new Map();
const modelInflight = new Map();
const effortCache = new Map();
const effortInflight = new Map();
let probeSeq = 0;

function cleanupProbeArtifacts(type, probeId) {
  for (const dir of [
    join(PROBE_DIR, `${type}-sessions`, probeId),
    projectPath(probeId, 'provider-config', probeId),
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
    const tmp = buildInstance({ id: `probe-${type}-${++probeSeq}`, type, cwd: PROBE_DIR, ephemeral: true });
    try {
      const d = await tmp.describeModels();
      const opt = d.configOptions.find((o) => o.id === 'model');
      const endpoint = endpointOf();
      const out = {
        type,
        current: opt?.currentValue ?? null,
        default: defaultModelFor(type),
        models: (opt?.options ?? []).map((o) => ({ value: o.value, name: o.name ?? o.value })),
        effort: effortOf(d.configOptions),
        ...(endpoint ? { endpoint } : {}),
      };
      // Never cache empty lists so transient startup hiccups recover on next probe.
      if (out.models.length > 0) modelCache.set(type, out);
      return out;
    } finally {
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
    const tmp = buildInstance({ id: `probe-${type}-e-${++probeSeq}`, type, cwd: PROBE_DIR, provider: choice, ephemeral: true });
    try {
      // Some CLIs only reveal reasoning options after switching the session onto a reasoning-capable model.
      if (model) await tmp.setConfigOption('model', model);
      const out = effortOf((await tmp.describeModels()).configOptions);
      if (out?.options?.length > 0) effortCache.set(key, out);
      return out;
    } finally {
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
