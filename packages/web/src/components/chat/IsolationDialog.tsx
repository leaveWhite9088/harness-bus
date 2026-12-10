import * as RD from '@radix-ui/react-dialog';
import { AlertTriangle, GitBranch, RefreshCw, X } from 'lucide-react';
import { Button, Empty, IconButton, RetryNotice, Spinner } from '@/components/ui/primitives';
import { useThreadDiff } from '@/hooks/queries';
import { formatIsolationBadge, type IsolationTone } from '@/lib/format';
import type { ThreadItem } from '@/lib/types';
import { cn } from '@/lib/utils';

const TONE_CLASSES: Record<IsolationTone, string> = {
  accent: 'border-accent-line bg-accent-soft text-accent',
  warn: 'border-warn-line bg-warn-bg text-warn',
  danger: 'border-bad-line bg-bad-bg text-danger',
  muted: 'border-line-2/90 bg-bg/80 text-muted',
};

function fileStatusClass(status: string) {
  if (status === 'A') return 'border-ok-line bg-ok-bg text-ok';
  if (status === 'D') return 'border-bad-line bg-bad-bg text-danger';
  if (status === 'R') return 'border-accent-line bg-accent-soft text-accent';
  return 'border-warn-line bg-warn-bg text-warn';
}

export function IsolationDialog({
  thread,
  open,
  onOpenChange,
  acting,
  onAbsorb,
  onDiscard,
}: {
  thread: ThreadItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  acting: 'absorb' | 'discard' | null;
  onAbsorb: () => Promise<boolean>;
  onDiscard: () => Promise<boolean>;
}) {
  const { data, isPending, isFetching, isError, error, refetch } = useThreadDiff(thread.key, open);
  const badge = formatIsolationBadge(thread.isolation);
  const busyOrQueued = Boolean(thread.busy || thread.waiting > 0);
  const conflicts = thread.isolation?.conflicts ?? [];

  const handleAbsorb = async () => {
    const tornDown = await onAbsorb();
    if (tornDown) onOpenChange(false);
  };

  const handleDiscard = async () => {
    const done = await onDiscard();
    if (done) onOpenChange(false);
  };

  return (
    <RD.Root open={open} onOpenChange={onOpenChange}>
      <RD.Portal>
        <RD.Overlay className="fixed inset-0 z-50 bg-backdrop" />
        <RD.Content className="surface fixed top-1/2 left-1/2 z-50 flex max-h-[86vh] w-[min(760px,95vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden">
          <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-3.5">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <GitBranch className="size-4 shrink-0 text-accent" />
                <RD.Title className="m-0 truncate text-[15px] font-semibold text-ink">
                  隔离工作树净改动 · {thread.topic || thread.id}
                </RD.Title>
                {badge ? (
                  <span className={cn('inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[11px] leading-none font-medium', TONE_CLASSES[badge.tone])}>
                    {badge.label}
                  </span>
                ) : null}
                {badge?.portText ? (
                  <span className="shrink-0 rounded border border-line-2/80 bg-bg px-1.5 py-0.5 font-mono text-[11px] leading-none text-muted tabular-nums">
                    {badge.portText}
                  </span>
                ) : null}
              </div>
              <RD.Description className="mt-1 mb-0 truncate font-mono text-[11.5px] text-muted" title={thread.isolation?.slotPath}>
                {thread.isolation?.slotPath || thread.cwd}
              </RD.Description>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <IconButton label="刷新净改动" disabled={isFetching} onClick={() => void refetch()}>
                {isFetching ? <Spinner /> : <RefreshCw />}
              </IconButton>
              <RD.Close asChild>
                <IconButton label="关闭">
                  <X />
                </IconButton>
              </RD.Close>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            {isPending ? (
              <div className="flex items-center justify-center gap-2 py-10 text-[13px] text-muted">
                <Spinner />
                <span>正在计算隔离房间相对起点快照的净改动…</span>
              </div>
            ) : isError ? (
              <RetryNotice message={(error as Error)?.message || '读取净改动失败'} onRetry={() => void refetch()} />
            ) : !data?.active ? (
              <Empty>当前隔离房间已拆除；下次向该会话发消息时会自动按主目录最新代码在原路径重铺。</Empty>
            ) : (
              <div className="grid gap-3.5">
                {conflicts.length > 0 ? (
                  <div className="flex items-start gap-2 rounded-lg border border-bad-line bg-bad-bg px-3.5 py-2.5 text-[12.5px] text-danger">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                    <div className="min-w-0">
                      <div className="font-medium">收编时存在冲突（已交回主目录处理）</div>
                      <div className="mt-0.5 font-mono text-[11.5px] wrap-anywhere">{conflicts.join(', ')}</div>
                    </div>
                  </div>
                ) : null}

                {data.dependencyNotice ? (
                  <div className="notice-warn px-3.5 py-2.5 text-[12.5px] leading-relaxed">{data.dependencyNotice}</div>
                ) : null}

                {data.linkedDirs && data.linkedDirs.length > 0 ? (
                  <div className="text-[12px] text-muted">
                    共享只读快捷链接（已自动排除出净改动）：<span className="font-mono text-ink-2">{data.linkedDirs.join(', ')}</span>
                  </div>
                ) : null}

                {!data.hasChanges ? (
                  <Empty>当前隔离房间相对起点快照无净改动。</Empty>
                ) : (
                  <>
                    <div className="card overflow-hidden">
                      <div className="flex items-center justify-between border-b border-line px-3.5 py-2 text-[12px] text-muted">
                        <span className="font-medium text-ink-2">变更文件（{data.changedFiles}）</span>
                        <span className="font-mono tabular-nums">
                          <span className="text-ok">+{data.addedLines}</span> / <span className="text-danger">-{data.deletedLines}</span>
                        </span>
                      </div>
                      <ul className="m-0 max-h-44 list-none divide-y divide-line/70 overflow-y-auto p-0">
                        {data.files.map((f) => (
                          <li key={`${f.status}:${f.oldPath ?? ''}:${f.path}`} className="flex items-center gap-2 px-3.5 py-1.5 text-[12px]">
                            <span
                              className={cn(
                                'grid size-5 shrink-0 place-items-center rounded border font-mono text-[10.5px] font-semibold',
                                fileStatusClass(f.status),
                              )}
                            >
                              {f.status}
                            </span>
                            <span className="min-w-0 flex-1 truncate font-mono text-ink" title={f.oldPath ? `${f.oldPath} -> ${f.path}` : f.path}>
                              {f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                            </span>
                            <span className="shrink-0 font-mono text-[11.5px] text-muted tabular-nums">
                              {f.binary ? '二进制' : `+${f.added ?? 0} / -${f.deleted ?? 0}`}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    {data.patch ? (
                      <div className="grid gap-1.5">
                        <div className="flex items-center justify-between text-[12px] text-muted">
                          <span className="font-medium text-ink-2">差异预览</span>
                          {data.patchTruncated ? <span>差异较长，已截断展示</span> : null}
                        </div>
                        <pre className="tint-block max-h-[38vh]">{data.patch}</pre>
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-bg/80 px-5 py-3">
            <span className="text-[12px] text-muted">
              {busyOrQueued ? '会话正在运行或排队中，结束后方可收编或放弃' : '收编会以三方融合无痕回流至主目录当前分支并自动拆房'}
            </span>
            <div className="flex items-center gap-2">
              {data?.active ? (
                <>
                  <Button size="sm" disabled={busyOrQueued || acting !== null} onClick={() => void handleDiscard()}>
                    {acting === 'discard' ? <Spinner /> : null}
                    放弃并拆房
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busyOrQueued || acting !== null || !data.hasChanges}
                    onClick={() => void handleAbsorb()}
                  >
                    {acting === 'absorb' ? <Spinner /> : null}
                    收编回主目录
                  </Button>
                </>
              ) : null}
              <RD.Close asChild>
                <Button size="sm">关闭</Button>
              </RD.Close>
            </div>
          </div>
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}
