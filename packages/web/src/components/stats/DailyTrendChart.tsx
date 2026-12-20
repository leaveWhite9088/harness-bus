import * as RT from '@radix-ui/react-tooltip';
import { useId } from 'react';
import { shouldShowDailyLabel, type DailyTrendChart as DailyTrendChartData } from '@/lib/chart';
import { compactNumber } from '@/lib/format';
import { cn } from '@/lib/utils';

export function DailyTrendChart({ dailyTrend }: { dailyTrend: DailyTrendChartData }) {
  const trendGradId = useId();
  const n = dailyTrend.bars.length;
  const showDirectLabels = n <= 14;
  const peakTotal = Math.max(0, ...dailyTrend.bars.map((b) => b.total));

  return (
    <section className="card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-line bg-side px-3.5 py-2">
        <div className="flex items-center gap-2 text-[12.5px] font-medium text-ink">
          <span>按日趋势</span>
          <span className="text-[11px] font-normal text-muted tabular-nums">
            近 {n} 个活跃日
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
          ) : null}
          {dailyTrend.hasOther ? (
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-[2px] rounded-full bg-warn/70" aria-hidden="true" />
              <span>取消/中断差值</span>
            </span>
          ) : null}
        </div>
      </div>

      <div className="px-4 pt-3 pb-2.5">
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
                const visible = shouldShowDailyLabel(idx, n);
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
      </div>
    </section>
  );
}
