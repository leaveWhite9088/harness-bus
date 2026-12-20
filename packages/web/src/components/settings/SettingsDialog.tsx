import * as RD from '@radix-ui/react-dialog';
import { FileText, KeyRound, Monitor, Moon, Sun, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { ThemeMode } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { useUi } from '@/store';
import { ProvidersPanel } from './ProvidersPanel';
import { TemplatesPanel } from './TemplatesPanel';

interface Section {
  id: string;
  label: string;
  icon: ReactNode;
  panel: () => ReactNode;
}

const SECTIONS: Section[] = [
  { id: 'providers', label: '第三方渠道', icon: <KeyRound className="size-4" />, panel: ProvidersPanel },
  { id: 'roles', label: '角色模板', icon: <FileText className="size-4" />, panel: TemplatesPanel },
];

const THEME_OPTIONS: { value: ThemeMode; label: string; icon: ReactNode }[] = [
  { value: 'light', label: '浅色', icon: <Sun className="size-3.5" /> },
  { value: 'dark', label: '深色', icon: <Moon className="size-3.5" /> },
  { value: 'system', label: '自动', icon: <Monitor className="size-3.5" /> },
];

export function SettingsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [id, setId] = useState(SECTIONS[0].id);
  const theme = useUi((s) => s.theme);
  const setTheme = useUi((s) => s.setTheme);
  const section = SECTIONS.find((s) => s.id === id) ?? SECTIONS[0];
  const Panel = section.panel;
  return (
    <RD.Root open={open} onOpenChange={onOpenChange}>
      <RD.Portal>
        <RD.Overlay className="fixed inset-0 z-50 bg-backdrop" />
        <RD.Content className="fixed top-1/2 left-1/2 z-50 grid h-[min(740px,92dvh)] w-[min(960px,94vw)] -translate-x-1/2 -translate-y-1/2 grid-cols-[190px_minmax(0,1fr)] overflow-hidden surface p-0 max-[620px]:grid-cols-1 max-[620px]:grid-rows-[auto_minmax(0,1fr)]">
          <nav className="flex min-h-0 flex-col gap-0.5 border-r border-line bg-side p-3 max-[620px]:flex-row max-[620px]:flex-wrap max-[620px]:items-center max-[620px]:gap-2 max-[620px]:border-r-0 max-[620px]:border-b max-[620px]:px-3.5 max-[620px]:py-2.5">
            <RD.Title className="m-0 mb-2 px-2 text-[15px] font-semibold max-[620px]:mb-0 max-[620px]:px-0">设置</RD.Title>
            <div className="flex flex-col gap-0.5 max-[620px]:flex-row max-[620px]:items-center max-[620px]:gap-1">
              {SECTIONS.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setId(s.id)}
                  className={cn(
                    'flex items-center gap-2 px-2.5 py-1.5 text-left text-[13px] max-[620px]:px-2 max-[620px]:py-1 max-[620px]:text-[12.5px]',
                    s.id === id ? 'nav-active font-medium' : 'nav-item',
                  )}
                >
                  <span className="grid shrink-0 place-items-center">{s.icon}</span>
                  {s.label}
                </button>
              ))}
            </div>
            <div className="mt-auto border-t border-line pt-3 max-[620px]:mt-0 max-[620px]:ml-auto max-[620px]:border-t-0 max-[620px]:pt-0">
              <div className="mb-1.5 px-1 text-[11px] font-medium text-muted max-[620px]:sr-only">界面外观</div>
              <div className="grid grid-cols-3 gap-1" role="radiogroup" aria-label="界面外观">
                {THEME_OPTIONS.map((opt) => {
                  const active = theme === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => setTheme(opt.value)}
                      className={cn(
                        'flex flex-col items-center justify-center gap-1 py-1.5 text-[11px] max-[620px]:flex-row max-[620px]:px-2 max-[620px]:py-1',
                        active ? 'nav-active font-medium' : 'nav-item',
                      )}
                    >
                      {opt.icon}
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </nav>
          <section className="flex min-h-0 min-w-0 flex-col">
            <header className="flex items-center justify-between px-5 pt-4 pb-2 max-[620px]:px-3.5">
              <h2 className="m-0 text-[15px] font-semibold">{section.label}</h2>
              <RD.Close className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover hover:text-ink" aria-label="关闭">
                <X className="size-4" />
              </RD.Close>
            </header>
            <RD.Description className="sr-only">{section.label}</RD.Description>
            <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-5 pt-1 pb-5 max-[620px]:px-3.5">
              <Panel />
            </div>
          </section>
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}
