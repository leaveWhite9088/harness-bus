import { ArrowUp, Square } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { api, enc } from '@/lib/api';
import { useUi } from '@/store';

interface Props {
  threadKey: string;
  placeholder: string;
  busy: boolean;
  onSend: (text: string) => Promise<void>;
}

export function Composer({ threadKey, placeholder, busy, onSend }: Props) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const creating = useUi((s) => Boolean(s.creatingSession[threadKey]));

  useLayoutEffect(() => {
    const t = box.current;
    if (!t) return;
    t.style.height = 'auto';
    t.style.height = `${Math.min(t.scrollHeight, 220)}px`;
  }, [text]);

  const submit = async () => {
    if (creating || sending) return;
    const raw = text;
    const t = raw.trim();
    if (!t) return;
    setSending(true);
    setText('');
    try {
      await onSend(t);
    } catch (e) {
      // Restore draft when send fails so user input is never lost.
      setText((cur) => (cur ? cur : raw));
      toast((e as Error).message);
      box.current?.focus();
    } finally {
      setSending(false);
    }
  };

  const abort = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      await api('POST', `/api/threads/${enc(threadKey)}/cancel`, {});
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setStopping(false);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      className="mx-auto mb-5 flex w-[calc(100%-48px)] max-w-[740px] items-end gap-1.5 field rounded-xl py-1 pr-1 pl-3 shadow-sm focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/25"
    >
      <textarea
        ref={box}
        rows={1}
        value={text}
        placeholder={creating ? '正在重置上下文，完成后即可发送…' : placeholder}
        aria-label="消息"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void submit();
          }
        }}
        className="max-h-[220px] min-h-8 flex-1 resize-none bg-transparent py-1.5 leading-[1.55] outline-none placeholder:text-muted"
      />
      {busy ? (
        <Button size="none" className="size-8 bg-line text-ink hover:bg-line-2" title="中断当前运行" aria-label="中断当前运行" disabled={stopping} onClick={() => void abort()}>
          {stopping ? <Spinner /> : <Square className="size-3.5 fill-current" />}
        </Button>
      ) : null}
      <Button
        type="submit"
        variant="primary"
        size="none"
        className="size-8 disabled:opacity-20"
        title={creating ? '正在重置上下文…' : sending ? '发送中…' : '发送'}
        aria-label="发送"
        disabled={creating || sending || !text.trim()}
      >
        {creating || sending ? <Spinner /> : <ArrowUp className="size-4" />}
      </Button>
    </form>
  );
}
