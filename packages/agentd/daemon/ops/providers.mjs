import { pool } from '../../core/pool/index.mjs';
import { discoverProviderModels, getProvider, listProviders, providerClis, providerSupport, removeProvider, saveProvider, testProviderAll } from '../../core/providers/index.mjs';
import * as threads from '../../core/threads/index.mjs';
import { allocEvent, publish } from '../events.mjs';

function usedBy(id, type, scopedWorkspaceId = null) {
  const prefix = scopedWorkspaceId ? `${scopedWorkspaceId}~` : null;
  return [...pool.values()]
    .filter(
      (a) =>
        (typeof a.spec.provider === 'function' ? a.spec.provider() : a.spec.provider)?.id === id &&
        (!type || a.type === type) &&
        (!prefix || a.name.startsWith(prefix)),
    )
    .map((a) => a.name);
}

const testing = new Map();

export function providerOps(_ctx) {
  return {
    'provider.list': (args = {}) => {
      const scopedWorkspaceId = args?._scopedWorkspaceId ?? null;
      return {
        providers: listProviders().map((p) => ({ ...p, support: providerSupport(p), usedBy: usedBy(p.id, null, scopedWorkspaceId) })),
        clis: providerClis(),
      };
    },

    'provider.discover': (spec) => discoverProviderModels(spec),

    'provider.save': async (spec) => {
      const before = spec?.id ? listProviders().find((p) => p.id === spec.id) : null;
      let droppedTypes = [];
      if (before) {
        const nextTypes = Array.isArray(spec.types) ? spec.types.map(String) : before.types;
        const nextEndpoints = spec.endpoints ?? {};
        const nextSupport = new Map(
          providerSupport({ endpoints: nextEndpoints, types: nextTypes }).map((s) => [s.type, s.supported && s.enabled]),
        );
        droppedTypes = before.types.filter((t) => !nextSupport.get(t));
        const busyDropped = droppedTypes
          .flatMap((t) => usedBy(spec.id, t))
          .filter((key) => {
            const a = pool.get(key);
            return a && (a.inUse || (a.waitingJobs?.().length ?? 0) > 0);
          });
        if (busyDropped.length) {
          throw new Error(
            `provider "${spec.id}" is currently running or queued on: ${busyDropped.join(', ')}; wait for those tasks to finish or stop them first`,
          );
        }
      }
      const saved = saveProvider(spec);
      const { detached } = droppedTypes.length
        ? await threads.detachThreadsForProvider(spec.id, { types: droppedTypes, reason: 'provider_unsupported' })
        : { detached: [] };
      for (const d of detached) {
        publish(allocEvent('threads.changed', { workspaceId: d.workspaceId, thread: d.key }));
      }
      return detached.length ? { ...saved, detachedThreads: detached.map((d) => d.key) } : saved;
    },

    'provider.remove': async ({ id }) => {
      getProvider(id);
      const { detached } = await threads.detachThreadsForProvider(id, { reason: 'provider_removed' });
      const removed = removeProvider(id);
      for (const d of detached) {
        publish(allocEvent('threads.changed', { workspaceId: d.workspaceId, thread: d.key }));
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
