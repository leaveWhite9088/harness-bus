import { pool } from '../../core/pool/index.mjs';
import { discoverProviderModels, getProvider, listProviders, providerClis, providerSupport, removeProvider, saveProvider, testProviderAll } from '../../core/providers/index.mjs';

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
      const before = Array.isArray(spec.types) ? listProviders().find((p) => p.id === spec.id) : null;
      for (const type of before?.types.filter((t) => !spec.types.includes(t)) ?? []) {
        const using = usedBy(spec.id, type);
        if (using.length) throw new Error(`${type} cannot be taken off: still used by ${using.join(', ')}; update those threads first`);
      }
      return saveProvider(spec);
    },

    'provider.remove': ({ id }) => {
      const using = usedBy(id);
      if (using.length) throw new Error(`still used by: ${using.join(', ')}; update those threads first`);
      return removeProvider(id);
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
