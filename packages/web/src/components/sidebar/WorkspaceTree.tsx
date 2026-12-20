import { ChevronDown, ChevronRight, ChevronUp, Folder, Search, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Button, Dot, Empty, MiddleTruncate, type DotState } from '@/components/ui/primitives';
import { Logo } from '@/components/ui/logo';
import { useThreadsQuery } from '@/hooks/queries';
import {
  formatModelWithEffort,
  shortAgo,
  threadDisplayName,
  threadEffort,
  threadHasCustomTitle,
  threadIdLabel,
} from '@/lib/format';
import {
  filterWorkspaceGroups,
  isFinishedEphemeral,
  resolveWorkspaceExpandedMap,
  type WorkspaceFilterMode,
} from '@/lib/sidebar-tree';
import { ISOLATION_TONE_CLASSES, formatIsolationBadge } from '@/lib/worktree-ui';
import type { ThreadItem } from '@/lib/types';
import { cn } from '@/lib/utils';
import { useUi } from '@/store';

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
  const sideWidth = useUi((s) => s.widths.side);
  const wsExpanded = useUi((s) => s.wsExpanded);
  const setWsExpanded = useUi((s) => s.setWsExpanded);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<WorkspaceFilterMode>('all');
  const [showFinishedEphemeral, setShowFinishedEphemeral] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const workspaces = data?.workspaces;
  const threads = data?.threads;
  const totalThreads = threads?.length ?? 0;
  const activeCount = (threads ?? []).filter((t) => t.busy || t.waiting > 0).length;
  const hasQuery = Boolean(query.trim());
  const forceExpandAll = hasQuery || filter !== 'all';
  const foldableEphemeralCount = useMemo(
    () => (threads ?? []).filter((t) => isFinishedEphemeral(t) && t.key !== sel).length,
    [threads, sel],
  );
  const foldedEphemeralCount = filter === 'all' && !hasQuery && !showFinishedEphemeral ? foldableEphemeralCount : 0;

  const filtered = useMemo(
    () =>
      filterWorkspaceGroups(workspaces ?? [], query, filter, {
        hideFinishedEphemeral: !showFinishedEphemeral,
        selectedKey: sel,
      }),
    [workspaces, query, filter, showFinishedEphemeral, sel],
  );

  const expandedMap = useMemo(
    () =>
      resolveWorkspaceExpandedMap(filtered, {
        saved: wsExpanded,
        selectedKey: sel,
        forceExpandAll,
      }),
    [filtered, wsExpanded, sel, forceExpandAll],
  );

  const toggleWs = (id: string, currentlyExpanded: boolean) => {
    if (forceExpandAll) return;
    setWsExpanded(id, !currentlyExpanded);
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="border-b border-line px-3 pt-3 pb-2.5">
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="grid size-7 shrink-0 place-items-center rounded-md border border-line-2 bg-raised shadow-card">
              <Logo state={conn} className="size-[18px]" />
            </span>
            <span className="whitespace-nowrap text-[14px] font-semibold tracking-tight text-ink">Harness Bus</span>
          </div>
          <span
            className="shrink-0 whitespace-nowrap rounded-full border border-line-2/90 bg-raised px-2 py-0.5 text-[11px] text-muted tabular-nums"
            title={foldedEphemeralCount > 0 ? `共 ${totalThreads} 个会话（已折叠 ${foldedEphemeralCount} 个已结束临时会话）` : undefined}
          >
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
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                e.preventDefault();
                setQuery('');
              }
            }}
            aria-label="搜索目录、会话、渠道或 CLI"
            placeholder="搜索目录、会话、渠道或 CLI…"
            className={cn('field h-7.5 w-full pl-7.5 text-[12px] text-ink', query ? 'pr-7' : 'pr-2')}
          />
          {query ? (
            <button
              type="button"
              aria-label="清空搜索"
              title="清空搜索（Esc）"
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted hover:bg-hover hover:text-ink"
            >
              <X className="size-3.5" />
            </button>
          ) : null}
        </div>
        <div className="mt-2 grid grid-cols-2 gap-1" role="tablist" aria-label="会话筛选">
          {(
            [
              ['all', '全部', totalThreads],
              ['active', '运行中', activeCount],
            ] as const
          ).map(([id, label, count]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={filter === id}
              title={id === 'all' && foldedEphemeralCount > 0 ? `共 ${totalThreads} 个会话（已折叠 ${foldedEphemeralCount} 个已结束临时会话）` : undefined}
              onClick={() => setFilter(id)}
              className={cn(
                'flex items-center justify-center gap-1 rounded px-2 py-1 text-[11px] whitespace-nowrap',
                filter === id ? 'nav-active font-medium' : 'nav-item text-muted',
              )}
            >
              <span>{label}</span>
              {count > 0 ? <span className="tabular-nums opacity-85">{count}</span> : null}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-2 py-2">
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
            ) : !hasQuery && filter === 'active' ? (
              <div>当前没有运行或排队中的会话</div>
            ) : !hasQuery && filter === 'all' && foldedEphemeralCount > 0 ? (
              <div className="grid gap-2">
                <div className="font-medium text-ink-2">当前无命名或活跃会话</div>
                <div>已默认折叠 {foldedEphemeralCount} 个已结束的一次性临时会话。</div>
                <div>
                  <Button size="sm" onClick={() => setShowFinishedEphemeral(true)}>
                    展开查看（{foldedEphemeralCount}）
                  </Button>
                </div>
              </div>
            ) : (
              <div>未匹配到相关目录或会话</div>
            )}
          </div>
        ) : (
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
            {filtered.map((ws) => {
              const isCollapsed = !expandedMap[ws.id];
              const wsActive = ws.threads.filter((t) => t.busy || t.waiting > 0).length;
              return (
                <section key={ws.id} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-0.5">
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    disabled={forceExpandAll}
                    onClick={() => toggleWs(ws.id, !isCollapsed)}
                    title={ws.root}
                    className={cn(
                      'group flex w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[12px] font-medium text-ink-2',
                      forceExpandAll ? 'cursor-default' : 'hover:bg-hover hover:text-ink',
                    )}
                  >
                    {isCollapsed ? (
                      <ChevronRight className="size-3.5 shrink-0 text-muted" />
                    ) : (
                      <ChevronDown className="size-3.5 shrink-0 text-muted" />
                    )}
                    <Folder className="size-3.5 shrink-0 text-muted" />
                    <MiddleTruncate text={ws.label} title={ws.root} maxTailUnits={sideWidth < 235 ? 6 : 9} className="flex-1" />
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
                    <ul className="m-0 grid min-w-0 grid-cols-[minmax(0,1fr)] list-none gap-0.5 pl-3">
                      {ws.threads.map((t) => {
                        const selected = t.key === sel;
                        const displayName = threadDisplayName(t);
                        const idLabel = threadIdLabel(t);
                        const hasCustomTitle = threadHasCustomTitle(t);
                        const titleHint = hasCustomTitle ? `${displayName} (${idLabel})` : displayName;
                        const modelShort = t.provider?.model || t.model || t.preferModel || '';
                        const effort = threadEffort(t);
                        const modelDisplay = formatModelWithEffort(modelShort, effort);
                        const isoBadge = formatIsolationBadge(t.isolation);
                        const hasRowBadges = Boolean(isoBadge || t.providerDetached || t.ephemeral);
                        const titleTailUnits = sideWidth < 235 || (sideWidth < 265 && hasRowBadges) ? 6 : 11;
                        return (
                          <li key={t.key} className="min-w-0">
                            <button
                              type="button"
                              onClick={() => select(t.key)}
                              title={modelDisplay ? `${titleHint} (${t.type} · ${modelDisplay})` : `${titleHint} (${t.type})`}
                              className={cn(
                                'group flex w-full min-w-0 flex-col gap-0.5 overflow-hidden px-2 py-1.5 text-left',
                                selected ? 'nav-active' : 'nav-item',
                              )}
                            >
                              <div className="flex w-full min-w-0 items-center gap-1.5">
                                <Dot state={dotStateOf(t)} />
                                <MiddleTruncate
                                  text={displayName}
                                  title={titleHint}
                                  minUnits={10}
                                  maxTailUnits={titleTailUnits}
                                  className={cn('min-w-0 flex-1 text-[12.5px]', selected && 'font-medium text-ink')}
                                />
                                {isoBadge ? (
                                  <span
                                    title={isoBadge.title}
                                    className={cn(
                                      'shrink-0 whitespace-nowrap rounded border px-1 text-[10px] leading-snug',
                                      ISOLATION_TONE_CLASSES[isoBadge.tone],
                                    )}
                                  >
                                    {isoBadge.shortLabel}
                                  </span>
                                ) : null}
                                {t.providerDetached ? (
                                  <span className="shrink-0 whitespace-nowrap rounded border border-warn-line bg-warn-bg px-1 text-[10px] text-warn">
                                    需重选
                                  </span>
                                ) : null}
                                {t.ephemeral ? (
                                  <span className="shrink-0 whitespace-nowrap rounded border border-line-2/90 bg-bg/80 px-1 text-[10px] text-muted">临时</span>
                                ) : null}
                                <span className="shrink-0 whitespace-nowrap text-[10.5px] tabular-nums text-muted">
                                  {shortAgo(t.lastActiveAt, t.busy, now)}
                                </span>
                              </div>
                              {hasCustomTitle ? (
                                <div className="flex w-full min-w-0 items-center pl-2.5 text-[10.5px] leading-tight text-muted/85">
                                  <MiddleTruncate
                                    text={idLabel}
                                    title={`程序标识: ${idLabel}`}
                                    minUnits={10}
                                    maxTailUnits={8}
                                    className="font-mono"
                                  />
                                </div>
                              ) : null}
                              <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 pl-2.5 text-[11px] text-muted">
                                <span className="inline-flex min-w-0 items-center gap-1">
                                  <span className="shrink-0 font-mono text-ink-2">{t.type}</span>
                                  {t.role ? <span className="max-w-[76px] truncate">· {t.role}</span> : null}
                                </span>
                                {modelDisplay || t.waiting > 0 ? (
                                  <span className="inline-flex min-w-0 max-w-full shrink-0 items-center gap-0.5">
                                    {modelShort ? (
                                      <MiddleTruncate
                                        text={modelShort}
                                        title={modelDisplay}
                                        minUnits={10}
                                        maxTailUnits={8}
                                        className="opacity-90"
                                      />
                                    ) : null}
                                    {effort ? (
                                      <span
                                        className="shrink-0 whitespace-nowrap font-mono text-[10.5px] text-ink-2 opacity-85"
                                        title={`思考强度: ${effort}`}
                                      >
                                        ({effort})
                                      </span>
                                    ) : null}
                                    {t.waiting > 0 ? <span className="ml-0.5 shrink-0 whitespace-nowrap text-accent">+{t.waiting}排队</span> : null}
                                  </span>
                                ) : null}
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
            {filter === 'all' && !hasQuery && foldableEphemeralCount > 0 ? (
              <div className="border-t border-line/80 pt-2">
                <button
                  type="button"
                  onClick={() => setShowFinishedEphemeral((v) => !v)}
                  className="nav-item flex w-full items-center justify-center gap-1.5 px-2 py-1.5 text-center text-[11px] leading-snug text-muted hover:text-ink"
                >
                  {showFinishedEphemeral ? (
                    <>
                      <ChevronUp className="size-3 shrink-0" />
                      <span>收起已结束临时会话（{foldableEphemeralCount}）</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown className="size-3 shrink-0" />
                      <span>已折叠 {foldableEphemeralCount} 个已结束临时会话 · 展开查看</span>
                    </>
                  )}
                </button>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
