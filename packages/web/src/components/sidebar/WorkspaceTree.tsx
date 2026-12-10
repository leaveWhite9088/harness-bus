import { ChevronDown, ChevronRight, Folder, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Button, Dot, Empty, type DotState } from '@/components/ui/primitives';
import { Logo } from '@/components/ui/logo';
import { useThreadsQuery } from '@/hooks/queries';
import { formatIsolationBadge, shortAgo, type IsolationTone } from '@/lib/format';
import type { ThreadItem } from '@/lib/types';
import { cn } from '@/lib/utils';
import { useUi } from '@/store';

const ISO_TONE_CLASSES: Record<IsolationTone, string> = {
  accent: 'border-accent-line bg-accent-soft text-accent',
  warn: 'border-warn-line bg-warn-bg text-warn',
  danger: 'border-bad-line bg-bad-bg text-danger',
  muted: 'border-line-2/90 bg-bg/80 text-muted',
};

function dotStateOf(t: ThreadItem): DotState {
  if (t.busy) return 'busy';
  if (t.unstable || t.lastError) return 'off';
  if (t.alive) return 'on';
  return 'idle';
}

export function WorkspaceTree() {
  const { data, isPending, isError, error, refetch } = useThreadsQuery();
  const sel = useUi((s) => s.sel);
  const select = useUi((s) => s.select);
  const conn = useUi((s) => s.conn);
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());

  const workspaces = data?.workspaces;
  const totalThreads = data?.threads.length ?? 0;
  const activeCount = (data?.threads ?? []).filter((t) => t.busy || t.waiting > 0).length;

  const filtered = useMemo(() => {
    const list = workspaces ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list
      .map((ws) => {
        const wsHit = ws.label.toLowerCase().includes(q) || ws.root.toLowerCase().includes(q);
        const threads = wsHit
          ? ws.threads
          : ws.threads.filter((t) => {
              const isoBadge = formatIsolationBadge(t.isolation);
              return [t.topic, t.id, t.type, t.role, t.model, t.preferModel, t.provider?.model, isoBadge?.label, t.isolation?.mode].some((v) =>
                String(v ?? '').toLowerCase().includes(q),
              );
            });
        return { ...ws, threads };
      })
      .filter((ws) => ws.threads.length > 0);
  }, [workspaces, query]);

  const toggleWs = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-line px-3 pt-3 pb-2.5">
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="grid size-7 shrink-0 place-items-center rounded-md border border-line-2 bg-raised shadow-card">
              <Logo state={conn} className="size-[18px]" />
            </span>
            <span className="truncate text-[14px] font-semibold tracking-tight text-ink">Harness Bus</span>
          </div>
          <span className="shrink-0 rounded-full border border-line-2/90 bg-raised px-2 py-0.5 text-[11px] text-muted tabular-nums">
            {activeCount > 0 ? `${activeCount} 运行中 · ` : ''}
            {totalThreads} 会话
          </span>
        </div>
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索目录、会话或 CLI…"
            className="field h-7.5 w-full pr-2 pl-7.5 text-[12px] text-ink"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {isPending ? (
          <Empty>连接中…</Empty>
        ) : isError && !data ? (
          <div className="grid gap-2 px-2.5 py-6 text-[12px] leading-relaxed text-muted">
            <div className="font-medium text-danger">加载会话失败</div>
            <div className="wrap-anywhere">{(error as Error)?.message || '无法连接到本地守护进程'}</div>
            <div>
              <Button size="sm" onClick={() => void refetch()}>
                重试
              </Button>
            </div>
          </div>
        ) : filtered.length === 0 ? (
          <div className="px-2.5 py-6 text-[12px] leading-relaxed text-muted">
            {totalThreads === 0 ? (
              <>
                <div className="mb-1 font-medium text-ink-2">暂无活跃会话</div>
                <div>
                  在任意原生客户端通过 <code className="font-mono">hbus run</code> 或 <code className="font-mono">hbus fanout</code> 派活后，各目录会话会自动展开在此处。
                </div>
              </>
            ) : (
              <div>未匹配到相关目录或会话</div>
            )}
          </div>
        ) : (
          <div className="grid gap-3">
            {filtered.map((ws) => {
              const isCollapsed = !query.trim() && collapsed.has(ws.id);
              const wsActive = ws.threads.filter((t) => t.busy || t.waiting > 0).length;
              return (
                <section key={ws.id} className="grid gap-0.5">
                  <button
                    type="button"
                    onClick={() => toggleWs(ws.id)}
                    title={ws.root}
                    className="group flex items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[12px] font-medium text-ink-2 hover:bg-hover hover:text-ink"
                  >
                    {isCollapsed ? (
                      <ChevronRight className="size-3.5 shrink-0 text-muted" />
                    ) : (
                      <ChevronDown className="size-3.5 shrink-0 text-muted" />
                    )}
                    <Folder className="size-3.5 shrink-0 text-muted" />
                    <span className="min-w-0 flex-1 truncate">{ws.label}</span>
                    {wsActive > 0 ? (
                      <span
                        className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[10.5px] font-medium text-accent tabular-nums"
                        title={`${wsActive} 个运行/排队中，共 ${ws.threads.length} 个会话`}
                      >
                        {wsActive}/{ws.threads.length}
                      </span>
                    ) : (
                      <span className="shrink-0 text-[11px] text-muted tabular-nums" title={`共 ${ws.threads.length} 个会话`}>
                        {ws.threads.length}
                      </span>
                    )}
                  </button>

                  {!isCollapsed ? (
                    <ul className="m-0 grid list-none gap-0.5 pl-3">
                      {ws.threads.map((t) => {
                        const selected = t.key === sel;
                        const label = t.topic || t.id;
                        const modelShort = t.provider?.model || t.model || t.preferModel || '';
                        const isoBadge = formatIsolationBadge(t.isolation);
                        return (
                          <li key={t.key}>
                            <button
                              type="button"
                              onClick={() => select(t.key)}
                              title={modelShort ? `${label} (${t.type} · ${modelShort})` : `${label} (${t.type})`}
                              className={cn(
                                'group flex w-full flex-col gap-0.5 px-2 py-1.5 text-left',
                                selected ? 'nav-active' : 'nav-item',
                              )}
                            >
                              <div className="flex items-center gap-1.5">
                                <Dot state={dotStateOf(t)} />
                                <span
                                  title={label}
                                  className={cn('min-w-0 flex-1 truncate text-[12.5px]', selected && 'font-medium text-ink')}
                                >
                                  {label}
                                </span>
                                {isoBadge ? (
                                  <span
                                    title={isoBadge.title}
                                    className={cn(
                                      'shrink-0 rounded border px-1 text-[10px] leading-snug',
                                      ISO_TONE_CLASSES[isoBadge.tone],
                                    )}
                                  >
                                    {isoBadge.shortLabel}
                                  </span>
                                ) : null}
                                {t.providerDetached ? (
                                  <span className="shrink-0 rounded border border-warn-line bg-warn-bg px-1 text-[10px] text-warn">
                                    需重选
                                  </span>
                                ) : null}
                                {t.ephemeral ? (
                                  <span className="shrink-0 rounded border border-line-2/90 bg-bg/80 px-1 text-[10px] text-muted">临时</span>
                                ) : null}
                                <span className="shrink-0 text-[10.5px] text-muted">{shortAgo(t.lastActiveAt, t.busy)}</span>
                              </div>
                              <div className="flex items-center gap-1.5 pl-3.5 text-[11px] text-muted">
                                <span className="font-mono text-ink-2">{t.type}</span>
                                {t.role ? <span className="truncate">· {t.role}</span> : null}
                                {modelShort ? (
                                  <span title={modelShort} className="ml-auto max-w-[110px] truncate opacity-80">
                                    {modelShort}
                                  </span>
                                ) : null}
                                {t.waiting > 0 ? <span className="shrink-0 text-accent">+{t.waiting}排队</span> : null}
                              </div>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
