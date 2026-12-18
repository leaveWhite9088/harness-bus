import { ArrowUp, Square } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { Button, Spinner } from '@/components/ui/primitives';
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
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [sendingMap, setSendingMap] = useState<Record<string, boolean>>({});
  const [stoppingMap, setStoppingMap] = useState<Record<string, boolean>>({});
  const box = useRef<HTMLTextAreaElement>(null);
  const activeKeyRef = useRef(threadKey);
  useLayoutEffect(() => {
    activeKeyRef.current = threadKey;
  }, [threadKey]);

  const text = drafts[threadKey] ?? '';
  const sending = Boolean(sendingMap[threadKey]);
  const stopping = Boolean(stoppingMap[threadKey]);
  const creating = useUi((s) => Boolean(s.creatingSession[threadKey]));

  const setThreadDraft = (key: string, next: string | ((cur: string) => string)) =>
    setDrafts((prev) => {
      const cur = prev[key] ?? '';
      const val = typeof next === 'function' ? next(cur) : next;
      if (!val) {
        if (!(key in prev)) return prev;
        const { [key]: _drop, ...rest } = prev;
        return rest;
      }
      return { ...prev, [key]: val };
    });

  useLayoutEffect(() => {
    const t = box.current;
    if (!t) return;
    t.style.height = 'auto';
    t.style.height = `${Math.min(t.scrollHeight, 220)}px`;
  }, [text, threadKey]);

  const dropKey = (key: string) => (m: Record<string, boolean>) => {
    const { [key]: _drop, ...rest } = m;
    return rest;
  };

  const submit = async () => {
    const originKey = threadKey;
    if (creating || sendingMap[originKey]) return;
    const raw = drafts[originKey] ?? '';
    const t = raw.trim();
    if (!t) return;
    setSendingMap((m) => ({ ...m, [originKey]: true }));
    setThreadDraft(originKey, '');
    try {
      await onSend(t);
    } catch (e) {
      setThreadDraft(originKey, (cur) => (cur ? cur : raw));
      toast((e as Error).message);
      if (activeKeyRef.current === originKey) box.current?.focus();
    } finally {
      setSendingMap(dropKey(originKey));
    }
  };

  const abort = async () => {
    const originKey = threadKey;
    if (stoppingMap[originKey]) return;
    setStoppingMap((m) => ({ ...m, [originKey]: true }));
    try {
      await api('POST', `/api/threads/${enc(originKey)}/cancel`, {});
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setStoppingMap(dropKey(originKey));
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      className="mx-auto mb-5 flex w-[calc(100%-48px)] max-w-[740px] items-end gap-1.5 field rounded-xl py-1.5 pr-1.5 pl-3.5 shadow-card focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/20"
    >
      <textarea
        ref={box}
        rows={1}
        value={text}
        placeholder={
          creating
            ? '正在重置上下文，完成后即可发送…'
            : busy
              ? '当前执行中：发送将加入队列等待，或点击左侧停止按钮中断…'
              : placeholder
        }
        aria-label="消息"
        onChange={(e) => setThreadDraft(threadKey, e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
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
        className="size-8 rounded-lg disabled:bg-hover disabled:text-muted disabled:opacity-100"
        title={creating ? '正在重置上下文…' : sending ? '发送中…' : busy ? '排队发送（当前任务完成后自动执行）' : '发送'}
        aria-label={busy ? '排队发送' : '发送'}
        disabled={creating || sending || !text.trim()}
      >
        {creating || sending ? <Spinner /> : <ArrowUp className="size-4" />}
      </Button>
    </form>
  );
}
