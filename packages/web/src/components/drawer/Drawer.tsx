import { SlidersHorizontal, X } from 'lucide-react';
import { useEffect } from 'react';
import { Button, MiddleTruncate } from '@/components/ui/primitives';
import { Resizer } from '@/components/ui/resizer';
import { useSelectedThread } from '@/hooks/queries';
import { threadDisplayName, threadHasCustomTitle, threadIdLabel } from '@/lib/format';
import { WIDTH_LIMITS, useUi } from '@/store';
import { ExecutorSettings } from './ExecutorSettings';

export function Drawer() {
  const open = useUi((s) => s.drawer);
  const setDrawer = useUi((s) => s.setDrawer);
  const width = useUi((s) => s.widths.settings);
  const setWidth = useUi((s) => s.setWidth);
  const { thread } = useSelectedThread();

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="listbox"]')) return;
      setDrawer(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setDrawer]);

  if (!open || !thread) return null;
  const displayName = threadDisplayName(thread);
  const idLabel = threadIdLabel(thread);
  const titleHint = threadHasCustomTitle(thread) ? `${displayName} · 程序标识 ${idLabel}` : displayName;
  return (
    <>
      <div
        aria-hidden
        onClick={() => setDrawer(false)}
        className="hidden max-[900px]:fixed max-[900px]:inset-0 max-[900px]:z-10 max-[900px]:block max-[900px]:bg-backdrop-soft"
      />
      <aside
        aria-label="会话设置"
        style={{ width }}
        className="surface relative m-2 ml-0 flex min-h-0 min-w-0 max-w-[calc(100vw-240px)] flex-col overflow-hidden max-[900px]:fixed max-[900px]:inset-y-0 max-[900px]:right-0 max-[900px]:z-20 max-[900px]:ml-2 max-[900px]:max-w-[92vw]"
      >
        <Resizer
          edge="left"
          label="调整设置栏宽度"
          value={width}
          min={WIDTH_LIMITS.settings[0]}
          max={WIDTH_LIMITS.settings[1]}
          onChange={(v) => setWidth('settings', v)}
          onReset={() => setWidth('settings', null)}
        />
        <div className="flex min-h-[52px] items-center justify-between gap-2 py-2.5 pr-3.5 pl-5">
          <h2 className="m-0 flex min-w-0 flex-1 items-center gap-2 text-[15px] font-semibold">
            <SlidersHorizontal className="size-4 shrink-0 text-muted" />
            <MiddleTruncate text={displayName} title={titleHint} className="flex-1" />
          </h2>
          <Button size="icon" variant="ghost" className="shrink-0" aria-label="关闭设置" onClick={() => setDrawer(false)}>
            <X className="size-4" />
          </Button>
        </div>
        <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] content-start gap-5 overflow-x-hidden overflow-y-auto px-5 pt-1 pb-6">
          <ExecutorSettings key={thread.key} t={thread} />
        </div>
      </aside>
    </>
  );
}
