import { BarChart3, Moon, Settings, Sun } from 'lucide-react';
import { useState } from 'react';
import { SettingsDialog } from '@/components/settings/SettingsDialog';
import { StatsDialog } from '@/components/stats/StatsDialog';
import { Dot, IconButton } from '@/components/ui/primitives';
import { Resizer } from '@/components/ui/resizer';
import { useThreadsQuery } from '@/hooks/queries';
import { WIDTH_LIMITS, useUi } from '@/store';
import { WorkspaceTree } from './WorkspaceTree';

function StatusBar() {
  const conn = useUi((s) => s.conn);
  const { data } = useThreadsQuery();
  const l = data?.limits;
  return (
    <div className="flex min-w-0 items-center gap-1 text-[11px] whitespace-nowrap text-muted">
      <Dot state={conn === 'on' ? 'on' : conn === 'off' ? 'off' : 'busy'} className="size-1.5" />
      <span>{conn === 'on' ? '已连接' : conn === 'off' ? '未连接' : '连接中'}</span>
      {l ? (
        <>
          <span className="size-0.5 shrink-0 rounded-full bg-muted" aria-hidden />
          <span className="shrink-0 tabular-nums">
            进程 {l.alive}/{l.maxProcesses}
          </span>
        </>
      ) : null}
    </div>
  );
}

export function Sidebar() {
  const [settings, setSettings] = useState(false);
  const [settingsMounted, setSettingsMounted] = useState(false);
  const [statsOpen, setStatsOpen] = useState(false);
  const [statsMounted, setStatsMounted] = useState(false);
  const resolvedTheme = useUi((s) => s.resolvedTheme);
  const toggleTheme = useUi((s) => s.toggleTheme);
  const width = useUi((s) => s.widths.side);
  const setWidth = useUi((s) => s.setWidth);

  const openSettings = () => {
    setSettingsMounted(true);
    setSettings(true);
  };

  const openStats = () => {
    setStatsMounted(true);
    setStatsOpen(true);
  };

  return (
    <aside className="relative flex min-h-0 min-w-0 flex-col overflow-hidden border-r border-line bg-side max-[620px]:max-h-[34dvh] max-[620px]:border-r-0 max-[620px]:border-b">
      <Resizer
        edge="right"
        label="调整左侧栏宽度"
        value={width}
        min={WIDTH_LIMITS.side[0]}
        max={WIDTH_LIMITS.side[1]}
        onChange={(v) => setWidth('side', v)}
        onReset={() => setWidth('side', null)}
      />
      <WorkspaceTree />
      <div className="mt-auto flex min-w-0 flex-wrap items-center justify-between gap-x-1.5 gap-y-1 border-t border-line px-2.5 py-2">
        <StatusBar />
        <div className="flex shrink-0 items-center gap-0.5">
          <IconButton
            label={resolvedTheme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
            className="shrink-0"
            onClick={toggleTheme}
          >
            {resolvedTheme === 'dark' ? <Sun /> : <Moon />}
          </IconButton>
          <IconButton label="运行统计与回执" className="shrink-0" onClick={openStats}>
            <BarChart3 />
          </IconButton>
          <IconButton label="渠道与角色设置" className="shrink-0" onClick={openSettings}>
            <Settings />
          </IconButton>
        </div>
      </div>
      {statsMounted ? <StatsDialog open={statsOpen} onOpenChange={setStatsOpen} /> : null}
      {settingsMounted ? <SettingsDialog open={settings} onOpenChange={setSettings} /> : null}
    </aside>
  );
}
