import * as RD from '@radix-ui/react-dialog';
import * as RT from '@radix-ui/react-tooltip';
import { BarChart3, CheckCircle2, Clock, Layers, RefreshCw, Wrench, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button, Empty, IconButton, MiddleTruncate, RetryNotice, Spinner } from '@/components/ui/primitives';
import { Select } from '@/components/ui/select';
import { useStats, useThreadsQuery } from '@/hooks/queries';
import { buildDailyTrendChart, clock, compactNumber, formatPercent, oneLine, took } from '@/lib/format';
import type { ReceiptStatsItem, StatsBucket } from '@/lib/types';
import { cn } from '@/lib/utils';
import { useUi } from '@/store';

const DAY_OPTIONS: { label: string; value: number | null }[] = [
  { label: '近 24 小时', value: 1 },
  { label: '近 7 天', value: 7 },
  { label: '近 30 天', value: 30 },
  { label: '全部', value: null },
];

type TabId = 'overview' | 'receipts';

function formatTaskBreakdown(summary: StatsBucket): string {
  const parts = [`成功 ${summary.done}`, `失败/超时 ${summary.failed + summary.timeout}`];
  if (summary.cancelled > 0) parts.push(`取消 ${summary.cancelled}`);
  if (summary.interrupted > 0) parts.push(`中断 ${summary.interrupted}`);
  return parts.join(' · ');
}

function formatSuccessRateSub(summary: StatsBucket): string {
  const completed = summary.done + summary.failed + summary.timeout;
  return completed > 0 ? `成功 ${summary.done} / 完成 ${completed}` : `成功 ${summary.done} / 总计 ${summary.total}`;
}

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
      <div className="truncate text-[11.5px] text-muted tabular-nums" title={sub}>
        {sub}
      </div>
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
  const dailyTrend = data?.daily.length ? buildDailyTrendChart(data.daily) : null;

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
          <RD.Description className="sr-only">按工作区和时间范围汇总任务回执、成功率、工具调用与耗时统计</RD.Description>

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
                    sub={formatTaskBreakdown(summary)}
                    icon={<Layers className="size-3.5" />}
                  />
                  <KpiCard
                    label="任务成功率"
                    value={formatPercent(summary.successRate)}
                    sub={formatSuccessRateSub(summary)}
                    icon={<CheckCircle2 className="size-3.5" />}
                  />
                  <KpiCard
                    label="单次平均耗时"
                    value={summary.avgDurationMs ? took(summary.avgDurationMs) : '—'}
                    sub={`P50 ${summary.p50DurationMs ? took(summary.p50DurationMs) : '—'} · P95 ${summary.p95DurationMs ? took(summary.p95DurationMs) : '—'}`}
                    icon={<Clock className="size-3.5" />}
                  />
                  <KpiCard
                    label="工具调用与累计耗时"
                    value={compactNumber(summary.toolCalls)}
                    sub={`累计耗时 ${summary.totalDurationMs ? took(summary.totalDurationMs) : '—'}`}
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
                    {dailyTrend ? (
                      <section className="card overflow-hidden">
                        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-line bg-side px-3.5 py-2">
                          <div className="flex items-center gap-2 text-[12.5px] font-medium text-ink">
                            <span>按日趋势</span>
                            <span className="text-[11px] font-normal text-muted tabular-nums">
                              近 {dailyTrend.bars.length} 个活跃日
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted">
                            <span className="inline-flex items-center gap-1.5">
                              <span className="size-2.5 rounded-[1px] border border-accent bg-accent/85" aria-hidden="true" />
                              <span>成功</span>
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                              <span className="size-2.5 rounded-[1px] border border-danger bg-danger" aria-hidden="true" />
                              <span>失败/超时</span>
                            </span>
                            {dailyTrend.hasOther ? (
                              <span className="inline-flex items-center gap-1.5">
                                <span className="size-2.5 rounded-[1px] border border-warn-line bg-warn/75" aria-hidden="true" />
                                <span>取消/中断</span>
                              </span>
                            ) : null}
                            <span className="text-line-2" aria-hidden="true">
                              |
                            </span>
                            <span>柱高代表当日任务数</span>
                          </div>
                        </div>

                        <div className="p-3">
                          <div className="rounded-md border border-line-2/80 bg-graph-paper px-3 py-2.5">
                            <div className="flex items-start">
                              <div className="shrink-0 pt-5 select-none" aria-hidden="true">
                                <div className="relative h-36 w-10">
                                  {dailyTrend.scale.ticks.map((tick, idx) => {
                                    const pct =
                                      dailyTrend.scale.ticks.length > 1
                                        ? (idx / (dailyTrend.scale.ticks.length - 1)) * 100
                                        : 0;
                                    const isBase = idx === dailyTrend.scale.ticks.length - 1;
                                    return (
                                      <div
                                        key={`${tick}-${idx}`}
                                        className="absolute inset-x-0"
                                        style={isBase ? { bottom: 0 } : { top: `${pct}%` }}
                                      >
                                        <span className="absolute top-0 right-2.5 -translate-y-1/2 font-mono text-[10px] leading-none text-muted tabular-nums">
                                          {compactNumber(tick)}
                                        </span>
                                        <span
                                          className={cn(
                                            'absolute right-0 block w-1.5 border-line-2',
                                            isBase ? 'bottom-0 border-b' : 'top-0 border-t',
                                          )}
                                        />
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>

                              <div className="min-w-0 flex-1 overflow-x-auto overflow-y-hidden pt-5">
                                <div style={{ minWidth: `${dailyTrend.bars.length * 42}px` }}>
                                  <div className="relative h-36 border-b border-l border-line-2">
                                    <div className="pointer-events-none absolute inset-0" aria-hidden="true">
                                      {dailyTrend.scale.ticks.slice(0, -1).map((tick, idx) => {
                                        const pct =
                                          dailyTrend.scale.ticks.length > 1
                                            ? (idx / (dailyTrend.scale.ticks.length - 1)) * 100
                                            : 0;
                                        return (
                                          <div
                                            key={`${tick}-${idx}`}
                                            className="absolute inset-x-0 border-t border-dashed border-line-2/65"
                                            style={{ top: `${pct}%` }}
                                          />
                                        );
                                      })}
                                    </div>

                                    <RT.Provider delayDuration={100} skipDelayDuration={200}>
                                      <div
                                        className="relative z-10 grid h-full items-end gap-1.5 px-2"
                                        style={{
                                          gridTemplateColumns: `repeat(${dailyTrend.bars.length}, minmax(2.25rem, 1fr))`,
                                        }}
                                      >
                                        {dailyTrend.bars.map((bar) => (
                                          <RT.Root key={bar.date}>
                                            <RT.Trigger
                                              type="button"
                                              aria-label={bar.tooltip}
                                              className="group relative flex h-full w-full cursor-default flex-col items-center justify-end rounded-t-[2px] border-0 bg-transparent p-0 transition-colors hover:bg-accent-soft/35 focus-visible:bg-accent-soft/45 focus-visible:outline-none"
                                            >
                                              <span
                                                className="relative flex w-full max-w-7 flex-col justify-end overflow-visible"
                                                style={{
                                                  height: `${bar.heightPct}%`,
                                                  minHeight: bar.total > 0 ? '3px' : undefined,
                                                }}
                                              >
                                                <span className="pointer-events-none absolute bottom-full left-1/2 mb-1 -translate-x-1/2 font-mono text-[10.5px] leading-none font-medium whitespace-nowrap text-ink-2 tabular-nums transition-colors group-hover:text-ink">
                                                  {bar.total}
                                                </span>
                                                {bar.total > 0 ? (
                                                  <span className="flex h-full w-full flex-col overflow-hidden rounded-t-[1px]">
                                                    {bar.done > 0 ? (
                                                      <span
                                                        className="block w-full basis-0 border-x border-t border-accent bg-accent/85 transition-colors group-hover:bg-accent"
                                                        style={{ flexGrow: bar.done }}
                                                      />
                                                    ) : null}
                                                    {bar.other > 0 ? (
                                                      <span
                                                        className={cn(
                                                          'block w-full basis-0 border-x border-warn-line bg-warn/75 transition-colors group-hover:bg-warn/90',
                                                          bar.done === 0 && 'border-t',
                                                        )}
                                                        style={{ flexGrow: bar.other }}
                                                      />
                                                    ) : null}
                                                    {bar.failed > 0 ? (
                                                      <span
                                                        className={cn(
                                                          'block w-full min-h-[2px] basis-0 border-x border-danger bg-danger transition-colors group-hover:bg-danger/90',
                                                          bar.done === 0 && bar.other === 0 && 'border-t',
                                                        )}
                                                        style={{ flexGrow: bar.failed }}
                                                      />
                                                    ) : null}
                                                  </span>
                                                ) : null}
                                              </span>
                                            </RT.Trigger>
                                            <RT.Portal>
                                              <RT.Content
                                                side="top"
                                                sideOffset={6}
                                                collisionPadding={10}
                                                className="surface z-[70] min-w-44 px-3 py-2 text-[11.5px] text-ink"
                                              >
                                                <div className="mb-1.5 flex items-center justify-between gap-3 border-b border-line pb-1">
                                                  <span className="font-mono font-medium text-ink">{bar.date}</span>
                                                  <span className="font-medium text-ink tabular-nums">共 {bar.total} 次</span>
                                                </div>
                                                <div className="grid gap-1 tabular-nums">
                                                  <div className="flex items-center justify-between gap-4">
                                                    <span className="inline-flex items-center gap-1.5 text-muted">
                                                      <span className="size-2 rounded-[1px] bg-accent" aria-hidden="true" />
                                                      成功
                                                    </span>
                                                    <span className="font-medium text-ink">{bar.done} 次</span>
                                                  </div>
                                                  <div className="flex items-center justify-between gap-4">
                                                    <span className="inline-flex items-center gap-1.5 text-muted">
                                                      <span className="size-2 rounded-[1px] bg-danger" aria-hidden="true" />
                                                      失败/超时
                                                    </span>
                                                    <span className={cn('font-medium', bar.failed > 0 ? 'text-danger' : 'text-ink-2')}>
                                                      {bar.failed} 次
                                                    </span>
                                                  </div>
                                                  {bar.other > 0 ? (
                                                    <div className="flex items-center justify-between gap-4">
                                                      <span className="inline-flex items-center gap-1.5 text-muted">
                                                        <span className="size-2 rounded-[1px] bg-warn/80" aria-hidden="true" />
                                                        取消/中断
                                                      </span>
                                                      <span className="font-medium text-warn">{bar.other} 次</span>
                                                    </div>
                                                  ) : null}
                                                  <div className="mt-0.5 flex items-center justify-between gap-4 border-t border-line pt-1">
                                                    <span className="text-muted">当日总耗时</span>
                                                    <span className="font-medium text-ink">{bar.durationText}</span>
                                                  </div>
                                                </div>
                                              </RT.Content>
                                            </RT.Portal>
                                          </RT.Root>
                                        ))}
                                      </div>
                                    </RT.Provider>
                                  </div>

                                  <div
                                    className="grid gap-1.5 px-2"
                                    style={{
                                      gridTemplateColumns: `repeat(${dailyTrend.bars.length}, minmax(2.25rem, 1fr))`,
                                    }}
                                  >
                                    {dailyTrend.bars.map((bar) => (
                                      <div key={bar.date} className="flex flex-col items-center">
                                        <span className="mb-1 block h-1 w-px bg-line-2" aria-hidden="true" />
                                        <span className="font-mono text-[10px] leading-none whitespace-nowrap text-muted tabular-nums">
                                          {bar.shortDate}
                                        </span>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              </div>
                            </div>
                          </div>
                        </div>
                      </section>
                    ) : null}

                    <div className="grid grid-cols-2 items-start gap-3 max-[760px]:grid-cols-1">
                      <section className="card overflow-hidden">
                        <div className="flex items-center justify-between gap-2 border-b border-line bg-side px-3.5 py-2">
                          <span className="text-[12.5px] font-medium text-ink">按 CLI 分布</span>
                          <span className="text-[11px] text-muted tabular-nums">共 {data.byCli.length} 款</span>
                        </div>
                        <div className="grid grid-cols-[minmax(0,1fr)_3.5rem_3.75rem_5.25rem] items-center gap-x-1.5 border-b border-line bg-bg/65 px-3.5 py-1.5 text-[11px] font-medium text-muted">
                          <span>工具</span>
                          <span className="text-right">次数</span>
                          <span className="text-right">成功率</span>
                          <span className="text-right">单次均耗</span>
                        </div>
                        <div className="divide-y divide-line">
                          {data.byCli.map((row) => {
                            const pct = Math.max(4, Math.round((row.total / maxCliTotal) * 100));
                            return (
                              <div key={row.cli} className="grid gap-1.5 px-3.5 py-2.5 text-[12px]">
                                <div className="grid grid-cols-[minmax(0,1fr)_3.5rem_3.75rem_5.25rem] items-center gap-x-1.5">
                                  <div className="min-w-0">
                                    <span className="cli-chip inline-block rounded px-1.5 py-0.5 text-[11px] font-medium" data-cli={row.cli}>
                                      {row.cli}
                                    </span>
                                  </div>
                                  <span className="whitespace-nowrap text-right font-medium text-ink tabular-nums">
                                    {row.total} 次
                                  </span>
                                  <span className="whitespace-nowrap text-right text-ink-2 tabular-nums">
                                    {formatPercent(row.successRate)}
                                  </span>
                                  <span className="whitespace-nowrap text-right text-ink-2 tabular-nums">
                                    {row.avgDurationMs ? took(row.avgDurationMs) : '—'}
                                  </span>
                                </div>
                                <div className="h-1.5 overflow-hidden rounded-[1px] bg-code">
                                  <div className="h-full bg-accent/80" style={{ width: `${pct}%` }} />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </section>

                      <section className="card overflow-hidden">
                        <div className="flex items-center justify-between gap-2 border-b border-line bg-side px-3.5 py-2">
                          <span className="text-[12.5px] font-medium text-ink">按模型分布</span>
                          <span className="text-[11px] text-muted tabular-nums">共 {data.byModel.length} 项</span>
                        </div>
                        <div className="flex items-center justify-between gap-2 border-b border-line bg-bg/65 px-3.5 py-1.5 text-[11px] font-medium text-muted">
                          <span>模型 / CLI · 成功率</span>
                          <span>次数 · 单次均耗</span>
                        </div>
                        <div className="divide-y divide-line">
                          {data.byModel.map((row) => (
                            <div key={`${row.model}:${row.cli}`} className="flex items-center justify-between gap-3 px-3.5 py-2 text-[12px]">
                              <div className="min-w-0 flex-1">
                                <div className="truncate font-mono text-[12px] font-medium text-ink" title={row.model}>
                                  {row.model}
                                </div>
                                <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted tabular-nums">
                                  <span className="cli-chip rounded px-1 py-px text-[10px] leading-tight font-medium" data-cli={row.cli}>
                                    {row.cli}
                                  </span>
                                  <span aria-hidden="true">·</span>
                                  <span>成功率 {formatPercent(row.successRate)}</span>
                                </div>
                              </div>
                              <div className="shrink-0 whitespace-nowrap text-right text-[12px] tabular-nums">
                                <span className="font-medium text-ink">{row.total} 次</span>
                                <span className="mx-1 text-muted">·</span>
                                <span className="text-muted">均耗 </span>
                                <span className="text-ink-2">{row.avgDurationMs ? took(row.avgDurationMs) : '—'}</span>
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
