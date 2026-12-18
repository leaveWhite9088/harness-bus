import { cva, type VariantProps } from 'class-variance-authority';
import { Loader2 } from 'lucide-react';
import type { ButtonHTMLAttributes, ComponentProps, InputHTMLAttributes, ReactNode, TextareaHTMLAttributes } from 'react';
import { splitMiddleText } from '@/lib/format';
import { cn } from '@/lib/utils';

const buttonVariants = cva('ctl text-[13.5px]', {
  variants: {
    variant: {
      primary: 'bg-accent font-medium text-accent-ink hover:bg-accent-hover',
      outline: 'border border-line-2 bg-raised hover:bg-hover',
      ghost: '',
      link: 'h-auto px-0 text-[12.5px] font-medium text-accent hover:text-accent-hover hover:underline',
      linkDanger: 'h-auto px-0 text-[12.5px] font-medium text-danger hover:underline',
    },
    size: {
      md: 'h-8 px-3',
      sm: 'h-7 px-2.5',
      icon: 'size-[30px] p-0 text-muted hover:text-ink',
      iconSm: 'size-6 p-0 text-muted hover:text-ink [&_svg]:size-3.5',
      none: '',
    },
  },
  defaultVariants: { variant: 'outline', size: 'md' },
});

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof buttonVariants>;

export function Button({ className, variant, size, type = 'button', ...rest }: ButtonProps) {
  return <button type={type} className={cn(buttonVariants({ variant, size }), className)} {...rest} />;
}

export function IconButton({
  label,
  size = 'iconSm',
  ...rest
}: { label: string } & Omit<ComponentProps<typeof Button>, 'title' | 'aria-label'>) {
  return <Button variant="ghost" size={size} title={label} aria-label={label} {...rest} />;
}

export const fieldClass = 'field h-8 w-full px-2.5';

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input autoComplete="off" className={cn(fieldClass, className)} {...rest} />;
}

export function Textarea({ className, mono, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement> & { mono?: boolean }) {
  return <textarea className={cn('field w-full resize-none px-2.5 py-2 leading-relaxed', mono && 'font-mono text-[12.5px]', className)} {...rest} />;
}

export function Checkbox({
  checked,
  onChange,
  children,
  title,
  className,
}: {
  checked: boolean;
  onChange: (on: boolean) => void;
  children: ReactNode;
  title?: string;
  className?: string;
}) {
  return (
    <label className={cn('flex cursor-pointer items-center gap-2 text-[13px] text-ink', className)} title={title}>
      <input type="checkbox" className="size-3.5 shrink-0 accent-accent" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {children}
    </label>
  );
}

export function Field({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div role="group" className={cn('grid grid-cols-[5.5em_minmax(0,1fr)] items-center gap-x-2 text-[13px] text-ink', className)}>
      <span className="select-none text-muted">{label}</span>
      {children}
    </div>
  );
}

export function DialogActions({ children }: { children: ReactNode }) {
  return <div className="mt-2 flex justify-end gap-2">{children}</div>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="py-6 text-center text-[13px] text-muted">{children}</div>;
}

export function RetryNotice({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="grid gap-2 py-6 text-center text-[13px] text-muted">
      <div className="text-danger">{message}</div>
      <div>
        <Button size="sm" onClick={onRetry}>
          重试
        </Button>
      </div>
    </div>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 role="status" aria-label="进行中" className={cn('size-3.5 animate-spin', className)} />;
}

export type DotState = 'idle' | 'on' | 'busy' | 'off';

export function Dot({ state = 'idle', className }: { state?: DotState; className?: string }) {
  return (
    <span
      className={cn(
        'size-2 shrink-0 rounded-full',
        state === 'idle' && 'bg-line-2',
        state === 'on' && 'bg-ok',
        state === 'off' && 'bg-danger',
        state === 'busy' && 'animate-[breathe_1.4s_ease-in-out_infinite] bg-accent motion-reduce:animate-none motion-reduce:ring-4 motion-reduce:ring-accent/25',
        className,
      )}
    />
  );
}

export function MiddleTruncate({
  text,
  title,
  className,
  minUnits,
  maxTailUnits,
}: {
  text: string;
  title?: string;
  className?: string;
  minUnits?: number;
  maxTailUnits?: number;
}) {
  const parts = splitMiddleText(text, minUnits, maxTailUnits);
  if (!parts) {
    return (
      <span title={title ?? text} className={cn('inline-block min-w-0 max-w-full truncate align-bottom', className)}>
        {text}
      </span>
    );
  }
  const [head, tail] = parts;
  return (
    <span title={title ?? text} className={cn('inline-flex min-w-0 max-w-full items-center overflow-hidden align-bottom', className)}>
      <span className="min-w-0 shrink overflow-hidden text-ellipsis whitespace-pre">{head}</span>
      <span className="shrink-0 whitespace-pre">{tail}</span>
    </span>
  );
}

export function Tag({
  type,
  llm,
  effort,
  faint,
  className,
}: {
  type: string;
  llm?: string | null;
  effort?: string | null;
  faint?: boolean;
  className?: string;
}) {
  const llmText = llm || '默认模型';
  const fullLlm = effort ? `${llmText} (${effort})` : llmText;
  return (
    <span title={`${type} · ${fullLlm}`} className={cn('inline-flex min-w-0 max-w-full items-stretch overflow-hidden rounded-sm border border-line-2 text-[11.5px] leading-none', className)}>
      <span data-cli={type} className="cli-chip shrink-0 px-1.5 py-1 font-mono font-semibold">{type}</span>
      <span className={cn('inline-flex min-w-0 max-w-full items-center gap-1 bg-raised px-[7px] py-1', faint ? 'text-muted' : 'text-ink-2')}>
        <MiddleTruncate text={llmText} title={`${type} · ${fullLlm}`} minUnits={10} />
        {effort ? <span className="shrink-0 whitespace-nowrap font-mono text-[10.5px] opacity-85">({effort})</span> : null}
      </span>
    </span>
  );
}
