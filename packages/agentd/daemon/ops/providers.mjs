import { pool, providerChoiceOf } from '../../core/pool/index.mjs';
import { discoverProviderModels, getProvider, listProviders, providerClis, providerSupport, removeProvider, saveProvider, testProviderAll } from '../../core/providers/index.mjs';
import * as threads from '../../core/threads/index.mjs';
import { allocEvent, publish } from '../events.mjs';

function usedBy(id, type, scopedWorkspaceId = null, scopedThreadKey = null) {
  const prefix = scopedWorkspaceId ? `${scopedWorkspaceId}~` : null;
  return [...pool.values()]
    .filter(
      (a) =>
        providerChoiceOf(a.spec)?.id === id &&
        (!type || a.type === type) &&
        (!prefix || a.name.startsWith(prefix)) &&
        (!scopedThreadKey || a.name === scopedThreadKey),
    )
    .map((a) => a.name);
}

const testing = new Map();

function normalizeEndpoints(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const proto of ['anthropic', 'openai']) {
    const url = String(raw[proto] ?? '').trim().replace(/\/+$/, '');
    if (url) out[proto] = url;
  }
  return out;
}

function validateSaveBeforeDetach(spec, before) {
  const explicitKey = String(spec.apiKey ?? '').trim();
  if (explicitKey.startsWith('!')) throw new Error('an API key must not start with "!"');
  const eps = normalizeEndpoints(spec.endpoints);
  for (const [proto, raw] of Object.entries(eps)) {
    let u;
    try {
      u = new URL(raw);
    } catch {
      throw new Error(`${proto} endpoint is not a URL: ${raw.slice(0, 80)}`);
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`${proto} endpoint must start with http:// or https://`);
  }
  if (!Object.keys(eps).length) throw new Error('give at least one endpoint (anthropic or openai)');
  if (!explicitKey) {
    const allowedOrigins = new Set(
      Object.values(before.endpoints ?? {})
        .map((u) => {
          try {
            return new URL(u).origin;
          } catch {
            return null;
          }
        })
        .filter(Boolean),
    );
    for (const [proto, url] of Object.entries(eps)) {
      const nextOrigin = new URL(url).origin;
      if (!allowedOrigins.has(nextOrigin)) {
        throw new Error(
          `cannot send stored API key to a different ${proto} endpoint origin "${nextOrigin}" (save); provide the API key explicitly or remove and recreate the provider`,
        );
      }
    }
  }
  const modelsRaw = spec.models ?? [];
  const modelsList = [...new Set((Array.isArray(modelsRaw) ? modelsRaw : String(modelsRaw).split(/[,\s]+/)).map((m) => String(m).trim()).filter(Boolean))];
  if (!modelsList.length) throw new Error('give at least one model id');
  const known = providerClis().map((c) => c.type);
  const allowed = spec.types === undefined ? before.types : [...new Set(Array.isArray(spec.types) ? spec.types.map(String) : [])];
  const bad = allowed.find((t) => !known.includes(t));
  if (bad) throw new Error(`"${bad}" cannot take a provider; choose from: ${known.join(', ')}`);
}

export function providerOps(_ctx) {
  return {
    'provider.list': (args = {}) => {
      const scopedWorkspaceId = args?._scopedWorkspaceId ?? null;
      const scopedThreadKey = args?._scopedThreadKey ?? null;
      return {
        providers: listProviders().map((p) => ({
          ...p,
          support: providerSupport(p),
          usedBy: usedBy(p.id, null, scopedWorkspaceId, scopedThreadKey),
        })),
        clis: providerClis(),
      };
    },

    'provider.discover': (spec) => discoverProviderModels(spec),

    'provider.save': async (spec) => {
      const before = spec?.id ? listProviders().find((p) => p.id === spec.id) : null;
      let droppedTypes = [];
      let configChanged = false;
      let detached = [];
      if (before) {
        const nextTypes = spec.types === undefined ? before.types : Array.isArray(spec.types) ? spec.types.map(String) : [];
        const nextEndpoints = normalizeEndpoints(spec.endpoints);
        const nextSupport = new Map(
          providerSupport({ endpoints: nextEndpoints, types: nextTypes }).map((s) => [s.type, s.supported && s.enabled]),
        );
        droppedTypes = before.types.filter((t) => !nextSupport.get(t));
        configChanged =
          Boolean(String(spec.apiKey ?? '').trim()) ||
          JSON.stringify(normalizeEndpoints(before.endpoints)) !== JSON.stringify(nextEndpoints) ||
          JSON.stringify(before.contexts ?? {}) !== JSON.stringify(spec.contexts ?? before.contexts ?? {}) ||
          JSON.stringify(before.maxOutputs ?? {}) !== JSON.stringify(spec.maxOutputs ?? before.maxOutputs ?? {});
        if (droppedTypes.length) {
          validateSaveBeforeDetach(spec, before);
          const busyDropped = droppedTypes
            .flatMap((t) => usedBy(spec.id, t))
            .filter((key) => Boolean(pool.get(key)?.inUse));
          if (busyDropped.length) {
            throw new Error(
              `provider "${spec.id}" is currently running or queued on: ${busyDropped.join(', ')}; wait for those tasks to finish or stop them first`,
            );
          }
          ({ detached } = await threads.detachThreadsForProvider(spec.id, { types: droppedTypes, reason: 'provider_unsupported' }));
        }
      }
      let saved;
      try {
        saved = saveProvider(spec);
      } finally {
        for (const d of detached) {
          publish(allocEvent('threads.changed', { workspaceId: d.workspaceId, thread: d.key }));
        }
      }
      if (before && configChanged) {
        const idleBound = [...pool.values()].filter(
          (a) => providerChoiceOf(a.spec)?.id === spec.id && a.child && !a.inUse && (a.waitingJobs?.().length ?? 0) === 0,
        );
        await Promise.all(idleBound.map((a) => a.shutdown({ clearQueue: false }).catch(() => {})));
      }
      return detached.length ? { ...saved, detachedThreads: detached.map((d) => d.key) } : saved;
    },

    'provider.remove': async ({ id }) => {
      getProvider(id);
      const { detached } = await threads.detachThreadsForProvider(id, { reason: 'provider_removed' });
      let removed;
      try {
        removed = removeProvider(id);
      } finally {
        for (const d of detached) {
          publish(allocEvent('threads.changed', { workspaceId: d.workspaceId, thread: d.key }));
        }
      }
      return { ...removed, detachedThreads: detached.map((d) => d.key) };
    },

    'provider.test': async ({ id, model, types }) => {
      getProvider(id);
      const key = `${id}|${model ?? ''}|${(types ?? []).join()}`;
      if (!testing.has(key)) {
        const run = testProviderAll(id, { model, types }).finally(() => testing.delete(key));
        testing.set(key, run);
      }
      return testing.get(key);
    },
  };
}
