import { useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Send, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useConfirm } from '@/components/ui/confirm';
import { Button, Checkbox, DialogActions, Empty, Field, IconButton, Input, RetryNotice, Spinner } from '@/components/ui/primitives';
import { toast } from '@/components/ui/toast';
import { useHooks } from '@/hooks/queries';
import { api, enc } from '@/lib/api';
import { slug } from '@/lib/format';
import type { HookEventName, HookTestResult, TaskHook } from '@/lib/types';
import { cn } from '@/lib/utils';

const EVENT_OPTIONS: { value: HookEventName; label: string }[] = [
  { value: 'job.done', label: '任务完成' },
  { value: 'job.failed', label: '任务失败' },
  { value: 'job.interrupted', label: '异常中断' },
];

const EVENT_LABEL_MAP: Record<string, string> = Object.fromEntries(EVENT_OPTIONS.map((o) => [o.value, o.label]));

interface Draft {
  id: string;
  name: string;
  url: string;
  secret: string;
  clearSecret: boolean;
  hasSecret: boolean;
  secretHint: string;
  events: HookEventName[];
  enabled: boolean;
  timeoutMs: string;
}

const emptyDraft = (): Draft => ({
  id: '',
  name: '',
  url: '',
  secret: '',
  clearSecret: false,
  hasSecret: false,
  secretHint: '',
  events: ['job.done', 'job.failed'],
  enabled: true,
  timeoutMs: '5000',
});

const draftOf = (h: TaskHook): Draft => ({
  id: h.id,
  name: h.name,
  url: h.url,
  secret: '',
  clearSecret: false,
  hasSecret: h.hasSecret,
  secretHint: h.secretHint,
  events: h.events.length ? [...h.events] : ['job.done', 'job.failed'],
  enabled: h.enabled,
  timeoutMs: String(h.timeoutMs || 5000),
});

export function HooksPanel() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { data, isPending, isError, error, refetch } = useHooks();
  const hooks = data?.hooks ?? [];
  const [edit, setEdit] = useState<{ d: Draft; isNew: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, HookTestResult>>({});

  const set = (patch: Partial<Draft>) => setEdit((e) => (e ? { ...e, d: { ...e.d, ...patch } } : e));

  const toggleEvent = (ev: HookEventName, on: boolean) => {
    setEdit((e) => {
      if (!e) return e;
      const next = on ? [...new Set([...e.d.events, ev])] : e.d.events.filter((x) => x !== ev);
      return { ...e, d: { ...e.d, events: next } };
    });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!edit || saving) return;
    const { d } = edit;
    if (!d.events.length) {
      toast('请至少选择一个订阅事件');
      return;
    }
    const timeoutNum = Number(d.timeoutMs.trim() || 5000);
    if (!Number.isFinite(timeoutNum) || timeoutNum < 1000 || timeoutNum > 15000) {
      toast('超时时间需在 1000–15000 毫秒之间');
      return;
    }
    setSaving(true);
    try {
      const id = edit.isNew ? slug(d.name || 'hook', hooks.map((h) => h.id), 'hook') : d.id;
      await api<TaskHook>('POST', '/api/hooks', {
        id,
        name: d.name.trim() || id,
        url: d.url.trim(),
        ...(d.secret.trim() ? { secret: d.secret.trim() } : {}),
        ...(d.clearSecret ? { clearSecret: true } : {}),
        events: d.events,
        enabled: d.enabled,
        timeoutMs: Math.round(timeoutNum),
      });
      setEdit(null);
      await qc.invalidateQueries({ queryKey: ['hooks'] });
      toast('已保存外部通知钩子');
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const remove = async (h: TaskHook) => {
    if (!(await confirm({ title: `删除通知钩子「${h.name}」？`, confirmText: '删除', danger: true }))) return;
    try {
      await api('DELETE', `/api/hooks/${enc(h.id)}`);
      setTestResults((prev) => {
        const { [h.id]: _drop, ...rest } = prev;
        return rest;
      });
      await qc.invalidateQueries({ queryKey: ['hooks'] });
      toast('已删除外部通知钩子');
    } catch (err) {
      toast((err as Error).message);
    }
  };

  const toggleEnabled = async (h: TaskHook) => {
    if (togglingId) return;
    setTogglingId(h.id);
    try {
      await api<TaskHook>('POST', '/api/hooks', { id: h.id, enabled: !h.enabled });
      await qc.invalidateQueries({ queryKey: ['hooks'] });
      toast(!h.enabled ? `已启用「${h.name}」` : `已停用「${h.name}」`);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setTogglingId(null);
    }
  };

  const runTest = async (h: TaskHook) => {
    if (testingId) return;
    setTestingId(h.id);
    try {
      const res = await api<HookTestResult>('POST', `/api/hooks/${enc(h.id)}/test`, {});
      setTestResults((prev) => ({ ...prev, [h.id]: res }));
      toast(res.ok ? `推送测试通过（${res.detail}，${res.ms}ms）` : `推送测试失败（${res.detail}）`);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setTestingId(null);
    }
  };

  if (edit) {
    const { d } = edit;
    return (
      <form onSubmit={(e) => void submit(e)} className="grid gap-3">
        <Field label="名称">
          <Input required autoFocus placeholder="例如：飞书任务提醒" value={d.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="接收地址">
          <Input required type="url" placeholder="https://example.com/webhook" value={d.url} onChange={(e) => set({ url: e.target.value })} />
        </Field>
        <Field label="订阅事件" className="items-start">
          <div className="flex flex-wrap gap-3 pt-1">
            {EVENT_OPTIONS.map((opt) => (
              <Checkbox key={opt.value} checked={d.events.includes(opt.value)} onChange={(on) => toggleEvent(opt.value, on)}>
                {opt.label}
              </Checkbox>
            ))}
          </div>
        </Field>
        <Field label="签名密钥">
          <Input
            type="password"
            placeholder={d.hasSecret ? `已配置（${d.secretHint}），留空保留原密钥` : '可选，发送 X-Harness-Bus-Signature (HMAC-SHA256)'}
            value={d.secret}
            disabled={d.clearSecret}
            onChange={(e) => set({ secret: e.target.value })}
          />
        </Field>
        {d.hasSecret ? (
          <div className="pl-[6em]">
            <Checkbox checked={d.clearSecret} onChange={(on) => set({ clearSecret: on, ...(on ? { secret: '' } : {}) })}>
              保存时清除已有签名密钥
            </Checkbox>
          </div>
        ) : null}
        <Field label="超时 (ms)">
          <Input type="number" min={1000} max={15000} step={500} value={d.timeoutMs} onChange={(e) => set({ timeoutMs: e.target.value })} />
        </Field>
        <div className="pl-[6em]">
          <Checkbox checked={d.enabled} onChange={(on) => set({ enabled: on })}>
            保存后立即启用
          </Checkbox>
        </div>
        <DialogActions>
          <Button disabled={saving} onClick={() => setEdit(null)}>
            取消
          </Button>
          <Button type="submit" variant="primary" disabled={!d.name.trim() || !d.url.trim() || !d.events.length || saving}>
            {saving ? '保存中…' : '保存'}
          </Button>
        </DialogActions>
      </form>
    );
  }

  return (
    <div className="grid gap-3">
      <div className="flex items-center justify-between gap-2">
        <p className="m-0 text-[12.5px] text-muted">
          任务完成、失败或中断时后台异步推送 JSON 到指定 Webhook（支持可选 HMAC-SHA256 签名，失败不阻塞任务执行）。
        </p>
        <Button size="sm" variant="primary" className="shrink-0" onClick={() => setEdit({ d: emptyDraft(), isNew: true })}>
          <Plus className="mr-1 size-3.5" />
          新增钩子
        </Button>
      </div>

      {isPending ? (
        <div className="flex items-center justify-center gap-2 py-10 text-[13px] text-muted">
          <Spinner />
          <span>加载中…</span>
        </div>
      ) : isError ? (
        <RetryNotice message={(error as Error).message} onRetry={() => void refetch()} />
      ) : hooks.length === 0 ? (
        <Empty>尚未配置外部通知钩子，点击右上角「新增钩子」或运行 hbus hook add 添加。</Empty>
      ) : (
        <div className="grid gap-2">
          {hooks.map((h) => {
            const tr = testResults[h.id];
            return (
              <div key={h.id} className="card grid gap-2 px-3.5 py-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[13.5px] font-medium text-ink">{h.name}</span>
                      <span className="font-mono text-[11px] text-muted">{h.id}</span>
                      <span
                        className={cn(
                          'rounded border px-1.5 py-0.5 text-[10.5px] leading-none font-medium',
                          h.enabled ? 'border-ok-line bg-ok-bg text-ok' : 'border-line-2 bg-side text-muted',
                        )}
                      >
                        {h.enabled ? '已启用' : '已停用'}
                      </span>
                      {h.hasSecret ? <span className="rounded bg-code px-1.5 py-0.5 font-mono text-[10.5px] text-muted">签名 {h.secretHint}</span> : null}
                    </div>
                    <div className="mt-1 truncate font-mono text-[11.5px] text-ink-2" title={h.url}>
                      {h.url}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                      {h.events.map((ev) => (
                        <span key={ev} className="rounded border border-line bg-side px-1.5 py-0.5 text-ink-2">
                          {EVENT_LABEL_MAP[ev] || ev}
                        </span>
                      ))}
                      <span className="tabular-nums">超时 {h.timeoutMs}ms</span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button size="sm" variant="outline" disabled={togglingId === h.id} onClick={() => void toggleEnabled(h)}>
                      {h.enabled ? '停用' : '启用'}
                    </Button>
                    <Button size="sm" variant="outline" disabled={testingId === h.id} onClick={() => void runTest(h)}>
                      {testingId === h.id ? <Spinner /> : <Send className="size-3" />}
                      测试
                    </Button>
                    <IconButton label="编辑钩子" onClick={() => setEdit({ d: draftOf(h), isNew: false })}>
                      <Pencil />
                    </IconButton>
                    <IconButton label="删除钩子" className="hover:text-danger" onClick={() => void remove(h)}>
                      <Trash2 />
                    </IconButton>
                  </div>
                </div>
                {tr ? (
                  <div
                    className={cn(
                      'rounded-md border px-2.5 py-1.5 text-[11.5px] tabular-nums',
                      tr.ok ? 'border-ok-line bg-ok-bg text-ok' : 'border-bad-line bg-bad-bg text-danger',
                    )}
                  >
                    最近测试：{tr.ok ? '成功' : '失败'}（{tr.detail}，{tr.ms}ms）
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
