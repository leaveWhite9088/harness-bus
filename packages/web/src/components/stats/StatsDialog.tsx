import * as RD from '@radix-ui/react-dialog';
import * as RT from '@radix-ui/react-tooltip';
import { BarChart3, CheckCircle2, Clock, Layers, RefreshCw, Wrench, X } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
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

function formatTaskBreakdown(summary: StatsBucket, compact = false): string {
  const failLabel = compact && (summary.cancelled > 0 || summary.interrupted > 0) ? '失败' : '失败/超时';
  const parts = [`成功 ${summary.done}`, `${failLabel} ${summary.failed + summary.timeout}`];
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
  subTitle,
  icon,
}: {
  label: string;
  value: string;
  sub: string;
  subTitle?: string;
  icon: ReactNode;
}) {
  return (
    <div className="card flex flex-col gap-1 px-3.5 py-2.5">
      <div className="flex items-center justify-between text-[11.5px] text-muted">
        <span>{label}</span>
        <span className="text-muted/80">{icon}</span>
      </div>
      <div className="text-[18px] font-semibold tracking-tight text-ink tabular-nums">{value}</div>
      <div className="truncate text-[11.5px] text-muted tabular-nums" title={subTitle ?? sub}>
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
  const trendGradId = useId();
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
  const knownClis = (data?.byCli ?? []).filter((r) => r.cli !== 'unknown');
  const realCliCount = knownClis.length;
  const maxCliTotal = Math.max(1, ...knownClis.map((r) => r.total));
  const dailyTrend = data?.daily.length ? buildDailyTrendChart(data.daily) : null;

  return (
    <RD.Root open={open} onOpenChange={onOpenChange}>
      <RD.Portal>
        <RD.Overlay className="fixed inset-0 z-50 bg-backdrop" />
        <RD.Content className="fixed top-1/2 left-1/2 z-50 flex h-[min(780px,92vh)] w-[min(980px,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden surface p-0">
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
                    sub={formatTaskBreakdown(summary, true)}
                    subTitle={formatTaskBreakdown(summary, false)}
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
                    工作区 {data.byWorkspace.length} 个 · CLI {realCliCount} 款
                  </span>
                </div>

                {tab === 'overview' ? (
                  <div className="grid gap-3.5">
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
                              <span className="inline-block h-[2px] w-3 rounded-full bg-accent" aria-hidden="true" />
                              <span>总任务</span>
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                              <span className="inline-block h-[2px] w-3 rounded-full bg-ok" aria-hidden="true" />
                              <span>成功</span>
                            </span>
                            {dailyTrend.hasFailed ? (
                              <span className="inline-flex items-center gap-1.5">
                                <span className="inline-block h-2.5 w-[2px] rounded-full bg-danger/70" aria-hidden="true" />
                                <span>失败/超时差值</span>
                              </span>
                            ) : dailyTrend.hasOther ? (
                              <span className="inline-flex items-center gap-1.5">
                                <span className="inline-block h-2.5 w-[2px] rounded-full bg-warn/70" aria-hidden="true" />
                                <span>取消/中断差值</span>
                              </span>
                            ) : null}
                          </div>
                        </div>

                        <div className="px-4 pt-3 pb-2.5">
                          {(() => {
                            const n = dailyTrend.bars.length;
                            const labelStep = n > 14 ? Math.ceil(n / 10) : 1;
                            const showDirectLabels = n <= 14;
                            const peakTotal = Math.max(...dailyTrend.bars.map((b) => b.total));
                            return (
                              <div className="flex items-start gap-1.5">
                                <div className="w-7 shrink-0 pt-5 select-none" aria-hidden="true">
                                  <div className="relative h-[112px]">
                                    {dailyTrend.scale.ticks.map((tick, idx) => {
                                      const pct =
                                        dailyTrend.scale.ticks.length > 1
                                          ? (idx / (dailyTrend.scale.ticks.length - 1)) * 100
                                          : 0;
                                      return (
                                        <span
                                          key={`${tick}-${idx}`}
                                          className="absolute right-1 -translate-y-1/2 font-mono text-[10.5px] leading-none text-muted tabular-nums"
                                          style={{ top: `${pct}%` }}
                                        >
                                          {compactNumber(tick)}
                                        </span>
                                      );
                                    })}
                                  </div>
                                </div>

                                <div className="min-w-0 flex-1 pt-5">
                                  <div className="relative h-[112px] border-b border-line-2/85">
                                    <div className="pointer-events-none absolute inset-0" aria-hidden="true">
                                      {dailyTrend.scale.ticks.slice(0, -1).map((tick, idx) => {
                                        const pct =
                                          dailyTrend.scale.ticks.length > 1
                                            ? (idx / (dailyTrend.scale.ticks.length - 1)) * 100
                                            : 0;
                                        return (
                                          <div
                                            key={`${tick}-${idx}`}
                                            className="absolute inset-x-0 border-t border-dashed border-line"
                                            style={{ top: `${pct}%` }}
                                          />
                                        );
                                      })}
                                    </div>

                                    <svg
                                      viewBox="0 0 100 100"
                                      preserveAspectRatio="none"
                                      className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
                                      aria-hidden="true"
                                    >
                                      <defs>
                                        <linearGradient id={trendGradId} x1="0" y1="0" x2="0" y2="1">
                                          <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.16" />
                                          <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.01" />
                                        </linearGradient>
                                      </defs>
                                      {n >= 2 ? (
                                        <>
                                          <path d={dailyTrend.totalAreaPath} fill={`url(#${trendGradId})`} />
                                          <path
                                            d={dailyTrend.doneLinePath}
                                            fill="none"
                                            stroke="var(--ok)"
                                            strokeWidth="1.65"
                                            strokeLinecap="round"
                                            strokeLinejoin="round"
                                            vectorEffect="non-scaling-stroke"
                                            opacity="0.88"
                                          />
                                          <path
                                            d={dailyTrend.totalLinePath}
                                            fill="none"
                                            stroke="var(--accent)"
                                            strokeWidth="2.1"
                                            strokeLinecap="round"
                                            strokeLinejoin="round"
                                            vectorEffect="non-scaling-stroke"
                                          />
                                        </>
                                      ) : n === 1 ? (
                                        <line
                                          x1="50"
                                          y1={dailyTrend.bars[0].totalYPct}
                                          x2="50"
                                          y2="100"
                                          stroke="var(--accent)"
                                          strokeOpacity="0.35"
                                          strokeWidth="1.5"
                                          strokeDasharray="3 3"
                                          vectorEffect="non-scaling-stroke"
                                        />
                                      ) : null}
                                    </svg>

                                    <RT.Provider delayDuration={80} skipDelayDuration={180}>
                                      <div
                                        className="relative z-10 grid h-full"
                                        style={{ gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` }}
                                      >
                                        {dailyTrend.bars.map((bar) => {
                                          const hasDrop = bar.done < bar.total;
                                          const showLabel = showDirectLabels || bar.total === peakTotal;
                                          return (
                                            <RT.Root key={bar.date}>
                                              <RT.Trigger
                                                type="button"
                                                aria-label={bar.tooltip}
                                                className="group relative h-full w-full cursor-default border-0 bg-transparent p-0 focus-visible:outline-none"
                                              >
                                                <span
                                                  className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-accent/25 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                                                  aria-hidden="true"
                                                />
                                                {hasDrop ? (
                                                  <span
                                                    className={cn(
                                                      'pointer-events-none absolute left-1/2 w-[2px] -translate-x-1/2 rounded-full transition-opacity',
                                                      bar.failed > 0
                                                        ? 'bg-danger/45 group-hover:bg-danger/75'
                                                        : 'bg-warn/45 group-hover:bg-warn/75',
                                                    )}
                                                    style={{
                                                      top: `${bar.totalYPct}%`,
                                                      bottom: `${bar.doneHeightPct}%`,
                                                    }}
                                                    aria-hidden="true"
                                                  />
                                                ) : null}
                                                {hasDrop ? (
                                                  <span
                                                    className="pointer-events-none absolute left-1/2 size-[7px] -translate-x-1/2 -translate-y-1/2 rounded-full border-[1.5px] border-ok bg-raised transition-transform group-hover:scale-125"
                                                    style={{ top: `${bar.doneYPct}%` }}
                                                    aria-hidden="true"
                                                  />
                                                ) : null}
                                                <span
                                                  className={cn(
                                                    'pointer-events-none absolute left-1/2 size-[9px] -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-accent bg-raised transition-all group-hover:scale-125 group-hover:bg-accent group-focus-visible:scale-125 group-focus-visible:bg-accent',
                                                    bar.total === 0 && 'opacity-60',
                                                  )}
                                                  style={{ top: `${bar.totalYPct}%` }}
                                                  aria-hidden="true"
                                                />
                                                <span
                                                  className={cn(
                                                    'pointer-events-none absolute left-1/2 -translate-x-1/2 font-mono text-[10.5px] leading-none font-medium whitespace-nowrap text-ink-2 tabular-nums transition-opacity group-hover:text-ink',
                                                    showLabel ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100',
                                                  )}
                                                  style={{ bottom: `calc(${bar.heightPct}% + 9px)` }}
                                                >
                                                  {bar.total}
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
                                                        <span className="size-2 rounded-full bg-ok" aria-hidden="true" />
                                                        成功
                                                      </span>
                                                      <span className="font-medium text-ink">{bar.done} 次</span>
                                                    </div>
                                                    <div className="flex items-center justify-between gap-4">
                                                      <span className="inline-flex items-center gap-1.5 text-muted">
                                                        <span className="size-2 rounded-full bg-danger" aria-hidden="true" />
                                                        失败/超时
                                                      </span>
                                                      <span className={cn('font-medium', bar.failed > 0 ? 'text-danger' : 'text-ink-2')}>
                                                        {bar.failed} 次
                                                      </span>
                                                    </div>
                                                    {bar.other > 0 ? (
                                                      <div className="flex items-center justify-between gap-4">
                                                        <span className="inline-flex items-center gap-1.5 text-muted">
                                                          <span className="size-2 rounded-full bg-warn/80" aria-hidden="true" />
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
                                          );
                                        })}
                                      </div>
                                    </RT.Provider>
                                  </div>

                                  <div
                                    className="mt-1.5 grid"
                                    style={{ gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` }}
                                  >
                                    {dailyTrend.bars.map((bar, idx) => {
                                      const visible = idx === 0 || idx === n - 1 || idx % labelStep === 0;
                                      return (
                                        <div key={bar.date} className="flex flex-col items-center">
                                          <span
                                            className={cn(
                                              'font-mono text-[10.5px] leading-none whitespace-nowrap text-muted tabular-nums',
                                              !visible && 'invisible',
                                            )}
                                          >
                                            {bar.shortDate}
                                          </span>
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>
                              </div>
                            );
                          })()}
                        </div>
                      </section>
                    ) : null}

                    <div className="grid grid-cols-2 items-stretch gap-3 max-[760px]:grid-cols-1">
                      <section className="card flex max-h-[268px] flex-col overflow-hidden">
                        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-side px-3.5 py-2">
                          <span className="text-[12.5px] font-medium text-ink">按 CLI 分布</span>
                          <span className="text-[11px] text-muted tabular-nums">共 {realCliCount} 款</span>
                        </div>
                        <div className="grid shrink-0 grid-cols-[minmax(0,1fr)_3.5rem_3.75rem_5.25rem] items-center gap-x-1.5 border-b border-line bg-bg/65 px-3.5 py-1.5 text-[11px] font-medium text-muted">
                          <span>工具</span>
                          <span className="text-right">次数</span>
                          <span className="text-right">成功率</span>
                          <span className="text-right">单次均耗</span>
                        </div>
                        <div className="min-h-0 flex-1 divide-y divide-line overflow-y-auto">
                          {data.byCli.map((row) => {
                            const isLegacyUnknown = row.cli === 'unknown';
                            const pct = Math.max(4, Math.round((row.total / maxCliTotal) * 100));
                            return (
                              <div
                                key={row.cli}
                                className={cn('grid gap-1.5 px-3.5 py-2.5 text-[12px]', isLegacyUnknown && 'bg-bg/45')}
                              >
                                <div className="grid grid-cols-[minmax(0,1fr)_3.5rem_3.75rem_5.25rem] items-center gap-x-1.5">
                                  <div className="min-w-0">
                                    {isLegacyUnknown ? (
                                      <span
                                        className="inline-block rounded border border-line-2/80 bg-code px-1.5 py-0.5 text-[11px] font-medium text-muted"
                                        title="早期版本回执未记录工具类型，且对应会话已自动回收"
                                      >
                                        历史未记录
                                      </span>
                                    ) : (
                                      <span className="cli-chip inline-block rounded px-1.5 py-0.5 text-[11px] font-medium" data-cli={row.cli}>
                                        {row.cli}
                                      </span>
                                    )}
                                  </div>
                                  <span className={cn('whitespace-nowrap text-right font-medium tabular-nums', isLegacyUnknown ? 'text-muted' : 'text-ink')}>
                                    {row.total} 次
                                  </span>
                                  <span className="whitespace-nowrap text-right text-ink-2 tabular-nums">
                                    {formatPercent(row.successRate)}
                                  </span>
                                  <span className="whitespace-nowrap text-right text-ink-2 tabular-nums">
                                    {row.avgDurationMs ? took(row.avgDurationMs) : '—'}
                                  </span>
                                </div>
                                {!isLegacyUnknown ? (
                                  <div className="h-1.5 overflow-hidden rounded-[1px] bg-code">
                                    <div className="h-full bg-accent/80" style={{ width: `${pct}%` }} />
                                  </div>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      </section>

                      <section className="card flex max-h-[268px] flex-col overflow-hidden">
                        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-side px-3.5 py-2">
                          <span className="text-[12.5px] font-medium text-ink">按模型分布</span>
                          <span className="text-[11px] text-muted tabular-nums">共 {data.byModel.length} 项</span>
                        </div>
                        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-bg/65 px-3.5 py-1.5 text-[11px] font-medium text-muted">
                          <span>模型 / CLI · 成功率</span>
                          <span>次数 · 单次均耗</span>
                        </div>
                        <div className="min-h-0 flex-1 divide-y divide-line overflow-y-auto">
                          {data.byModel.map((row) => {
                            const isLegacyCli = row.cli === 'unknown';
                            const isUnrecordedModel = row.model === '(未记录)';
                            return (
                              <div key={`${row.model}:${row.cli}`} className="flex items-center justify-between gap-3 px-3.5 py-2 text-[12px]">
                                <div className="min-w-0 flex-1">
                                  <div
                                    className={cn(
                                      'truncate text-[12px]',
                                      isUnrecordedModel ? 'text-muted' : 'font-mono font-medium text-ink',
                                    )}
                                    title={isUnrecordedModel ? '任务在确定模型前被中断' : row.model}
                                  >
                                    {isUnrecordedModel ? '未记录模型' : row.model}
                                  </div>
                                  <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted tabular-nums">
                                    {isLegacyCli ? (
                                      <span
                                        className="rounded border border-line-2/80 bg-code px-1 py-px text-[10px] leading-tight text-muted"
                                        title="早期版本回执未记录工具类型"
                                      >
                                        历史未记录
                                      </span>
                                    ) : (
                                      <span className="cli-chip rounded px-1 py-px text-[10px] leading-tight font-medium" data-cli={row.cli}>
                                        {row.cli}
                                      </span>
                                    )}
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
                            );
                          })}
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
                                {item.cli === 'unknown' ? (
                                  <span className="rounded border border-line-2/80 bg-code px-1.5 py-0.5 text-[10.5px] text-muted">
                                    历史未记录
                                  </span>
                                ) : (
                                  <span className="cli-chip rounded px-1.5 py-0.5 text-[10.5px] font-medium" data-cli={item.cli}>
                                    {item.cli}
                                  </span>
                                )}
                                <span className="inline-flex min-w-0 max-w-full items-center gap-1 font-medium text-ink">
                                  <span className="shrink-0">{item.workspaceLabel} /</span>
                                  <MiddleTruncate
                                    text={item.title?.trim() || item.topic}
                                    title={item.title?.trim() && item.title.trim() !== item.topic ? `${item.title.trim()} (${item.topic})` : item.topic}
                                    className="max-w-[220px]"
                                  />
                                  {item.title?.trim() && item.title.trim() !== item.topic ? (
                                    <span className="max-w-[120px] truncate font-mono text-[10.5px] font-normal text-muted" title={`程序标识: ${item.topic}`}>
                                      {item.topic}
                                    </span>
                                  ) : null}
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
