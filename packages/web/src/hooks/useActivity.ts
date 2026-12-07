import { useEffect, useState } from 'react';
import { useThreadsQuery } from '@/hooks/queries';
import { useUi } from '@/store';

export function useActivity(key: string | undefined) {
  const stored = useUi((s) => (key ? s.activity[key] : undefined));
  const { data } = useThreadsQuery();
  const row = key ? data?.threads.find((t) => t.key === key)?.activity : null;
  const startedAt = stored?.startedAt ?? row?.startedAt;
  const quietSince = row?.quietSince ?? null;
  const [, tick] = useState(0);
  const on = startedAt != null;
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [on]);
  if (startedAt == null) return null;
  const upstreamRetry = stored?.upstreamRetry !== undefined ? stored.upstreamRetry : (row?.upstreamRetry ?? null);
  return {
    elapsedMs: Math.max(0, Date.now() - startedAt),
    quietMs: quietSince != null ? Math.max(0, Date.now() - quietSince) : 0,
    upstreamRetry,
  };
}
