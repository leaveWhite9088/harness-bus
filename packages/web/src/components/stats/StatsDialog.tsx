import * as RD from '@radix-ui/react-dialog';
import { BarChart3, Clock, Layers, RefreshCw, Wrench, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button, Empty, IconButton, MiddleTruncate, RetryNotice, Spinner } from '@/components/ui/primitives';
import { Select } from '@/components/ui/select';
import { useStats, useThreadsQuery } from '@/hooks/queries';
import { clock, compactNumber, formatPercent, oneLine, took } from '@/lib/format';
import type { ReceiptStatsItem } from '@/lib/types';
import { cn } from '@/lib/utils';
import { useUi } from '@/store';

const DAY_OPTIONS: { label: string; value: number | null }[] = [
  { label: '近 24 小时', value: 1 },
  { label: '近 7 天', value: 7 },
  { label: '近 30 天', value: 30 },
  { label: '全部', value: null },
];

type TabId = 'overview' | 'receipts';

function KpiCard({
  label,
  value,
  sub,
  icon,
}: {
  label: string;
  value: string;
  sub: string;
  icon: ReactNode;
}) {
  return (
    <div className="card flex flex-col gap-1 px-3.5 py-2.5">
      <div className="flex items-center justify-between text-[11.5px] text-muted">
        <span>{label}</span>
        <span className="text-muted/80">{icon}</span>
      </div>
      <div className="text-[18px] font-semibold tracking-tight text-ink tabular-nums">{value}</div>
      <div className="truncate text-[11.5px] text-muted tabular-nums">{sub}</div>
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const style =
    status === 'done'
      ? 'border-ok-line bg-ok-bg text-ok'
      : status === 'cancelled'
        ? 'border-warn-line bg-warn-bg text-warn'
        : 'border-bad-line bg-bad-bg text-danger';
  const text =
    status === 'done'
      ? '成功'
      : status === 'failed'
        ? '失败'
        : status === 'timeout'
          ? '超时'
          : status === 'cancelled'
            ? '已取消'
            : status === 'interrupted'
              ? '已中断'
              : status;
  return <span className={cn('inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[11px] leading-none font-medium', style)}>{text}</span>;
}

export function StatsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [days, setDays] = useState<number | null>(7);
  const [workspace, setWorkspace] = useState('');
  const [tab, setTab] = useState<TabId>('overview');
  const { data: threadsData } = useThreadsQuery();
  const selectThread = useUi((s) => s.select);
  const { data, isPending, isFetching, isError, error, refetch } = useStats({ days, workspace, limit: 40 }, open);

  const existingThreads = new Set((threadsData?.threads ?? []).map((t) => t.key));
  const wsOptions = [
    { value: '', label: '全部工作区' },
    ...(threadsData?.workspaces ?? []).map((w) => ({ value: w.id, label: w.label })),
  ];
  if (workspace && !wsOptions.some((o) => o.value === workspace)) {
    wsOptions.push({ value: workspace, label: workspace });
  }

  const jumpToReceipt = (item: ReceiptStatsItem) => {
    if (!existingThreads.has(item.agent)) return;
    selectThread(item.agent);
    onOpenChange(false);
  };

  const summary = data?.summary;
  const maxCliTotal = Math.max(1, ...(data?.byCli ?? []).map((r) => r.total));
  const maxDayTotal = Math.max(1, ...(data?.daily ?? []).map((d) => d.total));

  return (
    <RD.Root open={open} onOpenChange={onOpenChange}>
      <RD.Portal>
        <RD.Overlay className="fixed inset-0 z-50 bg-backdrop" />
        <RD.Content className="fixed top-1/2 left-1/2 z-50 flex h-[min(760px,92vh)] w-[min(980px,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden surface p-0">
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-side px-5 py-3">
            <div className="flex items-center gap-2">
              <BarChart3 className="size-4 text-accent" />
              <RD.Title className="m-0 text-[15px] font-semibold text-ink">运行统计与回执</RD.Title>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-0.5 rounded-md border border-line bg-raised p-0.5" role="group" aria-label="统计时间范围">
                {DAY_OPTIONS.map((opt) => (
                  <button
                    key={String(opt.value)}
                    type="button"
                    onClick={() => setDays(opt.value)}
                    className={cn(
                      'rounded px-2 py-1 text-[11.5px] transition-colors',
                      days === opt.value ? 'bg-accent-soft font-medium text-ink' : 'text-muted hover:text-ink',
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <div className="w-44">
                <Select value={workspace} onChange={setWorkspace} options={wsOptions} />
              </div>
              <IconButton label="刷新统计" disabled={isFetching} onClick={() => void refetch()}>
                <RefreshCw className={cn('size-3.5', isFetching && 'animate-spin')} />
              </IconButton>
              <RD.Close className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover hover:text-ink" aria-label="关闭">
                <X className="size-4" />
              </RD.Close>
            </div>
          </header>
          <RD.Description className="sr-only">按工作区和时间范围汇总任务回执、耗时与 Token 消耗</RD.Description>

          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            {isPending ? (
              <div className="flex items-center justify-center gap-2 py-16 text-[13px] text-muted">
                <Spinner />
                <span>正在汇总运行回执…</span>
              </div>
            ) : isError ? (
              <RetryNotice message={(error as Error).message} onRetry={() => void refetch()} />
            ) : !summary || summary.total === 0 ? (
              <Empty>当前筛选范围内暂无任务回执记录。</Empty>
            ) : (
              <div className="grid gap-4">
                <div className="grid grid-cols-4 gap-2.5 max-[760px]:grid-cols-2">
                  <KpiCard
                    label="任务总数"
                    value={String(summary.total)}
                    sub={`成功 ${summary.done} · 失败 ${summary.failed + summary.timeout} · 成功率 ${formatPercent(summary.successRate)}`}
                    icon={<Layers className="size-3.5" />}
                  />
                  <KpiCard
                    label="累计 Token"
                    value={summary.tokens.measuredRuns ? compactNumber(summary.tokens.total) : '—'}
                    sub={
                      summary.tokens.measuredRuns
                        ? `输入 ${compactNumber(summary.tokens.input)} · 输出 ${compactNumber(summary.tokens.output)}${summary.tokens.cached ? ` · 缓存 ${compactNumber(summary.tokens.cached)}` : ''}`
                        : '上游暂未上报 Token'
                    }
                    icon={<BarChart3 className="size-3.5" />}
                  />
                  <KpiCard
                    label="平均 / P95 耗时"
                    value={summary.avgDurationMs ? took(summary.avgDurationMs) : '—'}
                    sub={`P50 ${summary.p50DurationMs ? took(summary.p50DurationMs) : '—'} · P95 ${summary.p95DurationMs ? took(summary.p95DurationMs) : '—'}`}
                    icon={<Clock className="size-3.5" />}
                  />
                  <KpiCard
                    label="工具调用与计费覆盖"
                    value={compactNumber(summary.toolCalls)}
                    sub={`累计耗时 ${summary.totalDurationMs ? took(summary.totalDurationMs) : '—'} · Token 上报 ${summary.tokens.measuredRuns ?? 0}/${summary.total}`}
                    icon={<Wrench className="size-3.5" />}
                  />
                </div>

                <div className="flex items-center justify-between border-b border-line pb-2">
                  <div className="flex items-center gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      className={cn(tab === 'overview' ? 'nav-active font-medium' : 'nav-item')}
                      onClick={() => setTab('overview')}
                    >
                      统计分布
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className={cn(tab === 'receipts' ? 'nav-active font-medium' : 'nav-item')}
                      onClick={() => setTab('receipts')}
                    >
                      最近回执 ({data.recent.length})
                    </Button>
                  </div>
                  <span className="text-[11.5px] text-muted tabular-nums">
                    工作区 {data.byWorkspace.length} 个 · CLI {data.byCli.length} 款
                  </span>
                </div>

                {tab === 'overview' ? (
                  <div className="grid gap-4">
                    {data.daily.length > 1 ? (
                      <section className="card px-3.5 py-3">
                        <div className="mb-2 flex items-center justify-between text-[12px] font-medium text-ink">
                          <span>按日趋势（近 {data.daily.length} 个活跃日）</span>
                          <span className="text-[11px] font-normal text-muted">柱高代表当日任务数</span>
                        </div>
                        <div className="grid h-24 items-end gap-1.5" style={{ gridTemplateColumns: `repeat(${data.daily.length}, minmax(0, 1fr))` }}>
                          {data.daily.map((d) => {
                            const h = Math.max(8, Math.round((d.total / maxDayTotal) * 100));
                            const failRatio = d.total > 0 ? Math.round((d.failed / d.total) * 100) : 0;
                            return (
                              <div
                                key={d.date}
                                className="flex h-full flex-col items-center justify-end gap-1"
                                title={`${d.date}: ${d.total} 次（成功 ${d.done} / 失败 ${d.failed}），Token ${compactNumber(d.tokens)}`}
                              >
                                <span className="text-[10px] text-muted tabular-nums">{d.total}</span>
                                <div className="flex min-h-0 w-full flex-1 items-end justify-center">
                                  <div className="flex w-full max-w-7 flex-col justify-end overflow-hidden rounded-sm bg-accent/80" style={{ height: `${h}%` }}>
                                    {failRatio > 0 ? <div className="w-full bg-danger" style={{ height: `${failRatio}%` }} /> : null}
                                  </div>
                                </div>
                                <span className="text-[10px] text-muted tabular-nums">{d.date.slice(5)}</span>
                              </div>
                            );
                          })}
                        </div>
                      </section>
                    ) : null}

                    <div className="grid grid-cols-2 gap-3 max-[760px]:grid-cols-1">
                      <section className="card overflow-hidden">
                        <div className="border-b border-line bg-side px-3.5 py-2 text-[12.5px] font-medium text-ink">按 CLI 分布</div>
                        <div className="divide-y divide-line">
                          {data.byCli.map((row) => {
                            const pct = Math.max(4, Math.round((row.total / maxCliTotal) * 100));
                            return (
                              <div key={row.cli} className="grid gap-1.5 px-3.5 py-2.5 text-[12px]">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="cli-chip rounded px-1.5 py-0.5 text-[11px] font-medium" data-cli={row.cli}>
                                    {row.cli}
                                  </span>
                                  <div className="flex items-center gap-3 text-ink-2 tabular-nums">
                                    <span>{row.total} 次</span>
                                    <span>{formatPercent(row.successRate)}</span>
                                    <span>{row.avgDurationMs ? took(row.avgDurationMs) : '—'}</span>
                                    <span className="text-muted">{row.tokens.total ? `${compactNumber(row.tokens.total)} tok` : '—'}</span>
                                  </div>
                                </div>
                                <div className="h-1.5 overflow-hidden rounded-full bg-code">
                                  <div className="h-full rounded-full bg-accent/75" style={{ width: `${pct}%` }} />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </section>

                      <section className="card overflow-hidden">
                        <div className="border-b border-line bg-side px-3.5 py-2 text-[12.5px] font-medium text-ink">按模型分布</div>
                        <div className="max-h-72 divide-y divide-line overflow-y-auto">
                          {data.byModel.map((row) => (
                            <div key={`${row.model}:${row.cli}`} className="flex items-center justify-between gap-2 px-3.5 py-2 text-[12px]">
                              <div className="min-w-0">
                                <div className="truncate font-mono text-[12px] text-ink" title={row.model}>
                                  {row.model}
                                </div>
                                <div className="text-[11px] text-muted">
                                  {row.cli} · 成功率 {formatPercent(row.successRate)}
                                </div>
                              </div>
                              <div className="shrink-0 text-right tabular-nums">
                                <div className="text-ink-2">
                                  {row.total} 次 · {row.avgDurationMs ? took(row.avgDurationMs) : '—'}
                                </div>
                                <div className="text-[11px] text-muted">
                                  {row.tokens.total ? `${compactNumber(row.tokens.total)} tok` : '无 Token 上报'}
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                      </section>
                    </div>
                  </div>
                ) : (
                  <section className="card overflow-hidden">
                    <div className="divide-y divide-line">
                      {data.recent.map((item, idx) => {
                        const clickable = existingThreads.has(item.agent);
                        const tsText = item.ts ? clock(Date.parse(item.ts)) : '-';
                        const body = (
                          <>
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <StatusBadge status={item.status} />
                                <span className="cli-chip rounded px-1.5 py-0.5 text-[10.5px] font-medium" data-cli={item.cli}>
                                  {item.cli}
                                </span>
                                <span className="inline-flex min-w-0 max-w-full items-center gap-1 font-medium text-ink">
                                  <span className="shrink-0">{item.workspaceLabel} /</span>
                                  <MiddleTruncate text={item.topic} className="max-w-[240px]" />
                                </span>
                                {item.model ? <span className="font-mono text-[11px] text-muted">{item.model}</span> : null}
                              </div>
                              {item.prompt ? (
                                <p className="m-0 mt-1 truncate text-[12px] text-ink-2">{oneLine(item.prompt, 120)}</p>
                              ) : null}
                            </div>
                            <div className="shrink-0 text-right text-[11.5px] text-muted tabular-nums">
                              <div className="text-ink-2">
                                {item.durationMs != null ? took(item.durationMs) : '—'}
                                {item.tokens?.total ? ` · ${compactNumber(item.tokens.total)} tok` : ''}
                              </div>
                              <div>
                                {tsText}
                                {item.toolCalls > 0 ? ` · ${item.toolCalls} 工具` : ''}
                              </div>
                            </div>
                          </>
                        );
                        const rowKey = `${item.jobId ?? item.ts ?? idx}-${idx}`;
                        return clickable ? (
                          <button
                            key={rowKey}
                            type="button"
                            className="flex w-full cursor-pointer items-start justify-between gap-3 px-3.5 py-2.5 text-left text-[12.5px] transition-colors hover:bg-hover/60"
                            onClick={() => jumpToReceipt(item)}
                          >
                            {body}
                          </button>
                        ) : (
                          <div key={rowKey} className="flex items-start justify-between gap-3 px-3.5 py-2.5 text-[12.5px]">
                            {body}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}
              </div>
            )}
          </div>
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}
