import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { toast } from '@/components/ui/toast';
import { api, enc } from '@/lib/api';
import type { ModelCatalog, Provider, ProviderCli, RoleTemplate, StatsReport, ThreadDiffResponse, ThreadItem, ThreadsResponse } from '@/lib/types';
import { useUi } from '@/store';

export const useThreadsQuery = () =>
  useQuery({
    queryKey: ['threads'],
    queryFn: () => api<ThreadsResponse>('GET', '/api/threads'),
  });

export function useSelectedThread(): { thread: ThreadItem | undefined; sel: string } {
  const { data } = useThreadsQuery();
  const sel = useUi((s) => s.sel);
  const select = useUi((s) => s.select);
  const found = data?.threads.find((t) => t.key === sel);

  useEffect(() => {
    if (!data) return;
    if (!found) {
      const fallback = data.threads[0]?.key ?? '';
      if (sel !== fallback) select(fallback);
    }
  }, [data, found, sel, select]);

  return { thread: found, sel: found?.key ?? sel };
}

export const useCliTypes = () => {
  const { data } = useThreadsQuery();
  return data?.types ?? [];
};

export const useCatalog = (type: string | undefined) =>
  useQuery({
    queryKey: ['models', type],
    queryFn: async () => {
      const res = await api<ModelCatalog>('GET', `/api/models?type=${enc(type ?? '')}`);
      if (res.models.length > 0) return res;
      return api<ModelCatalog>('GET', `/api/models?type=${enc(type ?? '')}&refresh=1`);
    },
    enabled: Boolean(type),
    staleTime: (query) => ((query.state.data?.models?.length ?? 0) > 0 ? Infinity : 0),
    retry: 2,
    retryDelay: 15_000,
  });

export function useRefreshCatalog(type: string | undefined) {
  const qc = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback(async () => {
    if (!type || refreshing) return;
    setRefreshing(true);
    try {
      const fresh = await api<ModelCatalog>('GET', `/api/models?type=${enc(type)}&refresh=1`);
      qc.setQueryData(['models', type], fresh);
      qc.removeQueries({ queryKey: ['effort', type] });
      toast(fresh.models.length ? `已刷新模型列表（${fresh.models.length} 个）` : '未探测到可用模型');
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setRefreshing(false);
    }
  }, [qc, refreshing, type]);
  return { refresh, refreshing };
}

export const useProviders = (enabled = true) =>
  useQuery({
    queryKey: ['providers'],
    queryFn: () => api<{ providers: Provider[]; clis: ProviderCli[] }>('GET', '/api/providers'),
    enabled,
  });

export function useProviderName() {
  const list = useProviders().data?.providers ?? [];
  return (id: string) => list.find((p) => p.id === id)?.name ?? id;
}

export const useRoles = (cwd?: string, enabled = true) =>
  useQuery({
    queryKey: ['roles', cwd ?? ''],
    queryFn: async () => (await api<{ roles: RoleTemplate[] }>('GET', `/api/roles${cwd ? `?cwd=${enc(cwd)}` : ''}`)).roles,
    enabled,
  });

export const useModelEffort = (type: string | undefined, model: string, provider = '', providerModel = '', enabled = true) =>
  useQuery({
    queryKey: ['effort', type, model, provider, providerModel],
    queryFn: () =>
      api<ModelCatalog['effort']>(
        'GET',
        `/api/effort?type=${enc(type ?? '')}&model=${enc(model)}${provider ? `&provider=${enc(provider)}&providerModel=${enc(providerModel)}` : ''}`,
      ),
    enabled: enabled && Boolean(type) && (Boolean(model) || Boolean(provider)),
    staleTime: (query) => ((query.state.data?.options?.length ?? 0) > 0 ? Infinity : 0),
    retry: 1,
  });

export function useStats(params: { days?: number | null; workspace?: string; limit?: number }, enabled = true) {
  const sp = new URLSearchParams();
  if (params.days && params.days > 0) sp.set('days', String(params.days));
  if (params.workspace) sp.set('workspace', params.workspace);
  if (params.limit && params.limit > 0) sp.set('limit', String(params.limit));
  const qs = sp.toString();
  return useQuery({
    queryKey: ['stats', params.days ?? 'all', params.workspace ?? '', params.limit ?? 30],
    queryFn: () => api<StatsReport>('GET', `/api/stats${qs ? `?${qs}` : ''}`),
    enabled,
  });
}

export const useThreadDiff = (key: string | undefined, baseCommit: string | null | undefined, enabled = false) =>
  useQuery({
    queryKey: ['thread-diff', key ?? '', baseCommit ?? ''],
    queryFn: () => api<ThreadDiffResponse>('GET', `/api/threads/${enc(key ?? '')}/diff?maxDiffChars=32000`),
    enabled: enabled && Boolean(key),
    gcTime: 0,
    retry: false,
  });
