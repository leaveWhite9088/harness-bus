import * as AD from '@radix-ui/react-alert-dialog';
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { Button } from './primitives';

interface Options {
  title: string;
  description?: ReactNode;
  confirmText?: string;
  danger?: boolean;
}
type Confirm = (o: Options) => Promise<boolean>;

const Ctx = createContext<Confirm>(() => Promise.resolve(false));

export const useConfirm = () => useContext(Ctx);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [opts, setOpts] = useState<Options | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const confirm = useCallback<Confirm>((o) => {
    resolver.current?.(false);
    resolver.current = null;
    setOpts(o);
    return new Promise<boolean>((res) => {
      resolver.current = res;
    });
  }, []);
  const settle = (ok: boolean) => {
    const res = resolver.current;
    resolver.current = null;
    setOpts(null);
    res?.(ok);
  };

  return (
    <Ctx.Provider value={confirm}>
      {children}
      <AD.Root open={opts !== null} onOpenChange={(o) => !o && resolver.current && settle(false)}>
        <AD.Portal>
          <AD.Overlay className="fixed inset-0 z-[60] bg-backdrop" />
          <AD.Content className="surface fixed top-1/2 left-1/2 z-[60] w-[min(420px,94vw)] -translate-x-1/2 -translate-y-1/2 p-5">
            <AD.Title className="m-0 text-base font-semibold">{opts?.title}</AD.Title>
            <AD.Description className="mt-2 mb-4 whitespace-pre-wrap text-[13px] text-ink-2">{opts?.description}</AD.Description>
            <div className="flex justify-end gap-2">
              <AD.Cancel asChild>
                <Button onClick={() => settle(false)}>取消</Button>
              </AD.Cancel>
              <Button variant="primary" className={opts?.danger ? 'bg-danger text-danger-ink hover:bg-danger hover:opacity-90' : ''} onClick={() => settle(true)}>
                {opts?.confirmText ?? '确定'}
              </Button>
            </div>
          </AD.Content>
        </AD.Portal>
      </AD.Root>
    </Ctx.Provider>
  );
}
