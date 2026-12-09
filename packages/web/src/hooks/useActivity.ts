import { useThreadsQuery } from '@/hooks/queries';
import { useClock } from '@/hooks/useClock';
import { useUi } from '@/store';

export function useActivity(key: string | undefined) {
  const stored = useUi((s) => (key ? s.activity[key] : undefined));
  const { data } = useThreadsQuery();
  const row = key ? data?.threads.find((t) => t.key === key)?.activity : null;
  const startedAt = stored?.startedAt ?? row?.startedAt;
  const quietSince = row?.quietSince ?? null;
  const on = startedAt != null;
  const now = useClock(on);
  if (startedAt == null) return null;
  const upstreamRetry = stored?.upstreamRetry !== undefined ? stored.upstreamRetry : (row?.upstreamRetry ?? null);
  return {
    elapsedMs: Math.max(0, now - startedAt),
    quietMs: quietSince != null ? Math.max(0, now - quietSince) : 0,
    upstreamRetry,
  };
}
