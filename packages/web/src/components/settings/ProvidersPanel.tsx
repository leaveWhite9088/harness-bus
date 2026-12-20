import { useQueryClient } from '@tanstack/react-query';
import { Check, ChevronRight, Pencil, Trash2 } from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import { useConfirm } from '@/components/ui/confirm';
import { Button, Checkbox, DialogActions, Empty, Field, IconButton, Input, RetryNotice, Spinner } from '@/components/ui/primitives';
import { toast } from '@/components/ui/toast';
import { ModelPicker } from './ModelPicker';
import { useProviders } from '@/hooks/queries';
import { api, enc } from '@/lib/api';
import { buildSelectedModelLimits, sizeText, slug } from '@/lib/format';
import type { Provider, ProviderCli, ProviderTest } from '@/lib/types';
import { cn } from '@/lib/utils';

interface Draft {
  id: string;
  name: string;
  apiKey: string;
  anthropic: string;
  openai: string;
  models: string;
  contexts: Record<string, string>;
  maxOutputs: Record<string, string>;
  types: string[];
  typesTouched: boolean;
}

function cliProtocols(c: ProviderCli): ('anthropic' | 'openai')[] {
  return c.protocols?.length ? c.protocols : [c.protocol];
}

function cliProtocolBadge(c: ProviderCli): string {
  const protos = cliProtocols(c);
  if (protos.includes('openai') && protos.includes('anthropic')) return '双协议';
  return protos.includes('anthropic') ? 'Anthropic' : 'OpenAI';
}

function cliMatchesEndpoints(c: ProviderCli, openai: string, anthropic: string): boolean {
  const hasOpenai = Boolean(openai.trim());
  const hasAnthropic = Boolean(anthropic.trim());
  if (!hasOpenai && !hasAnthropic) return true;
  const protos = cliProtocols(c);
  return (hasOpenai && protos.includes('openai')) || (hasAnthropic && protos.includes('anthropic'));
}

function matchingCliTypes(clis: ProviderCli[], openai: string, anthropic: string): string[] {
  const hasOpenai = Boolean(openai.trim());
  const hasAnthropic = Boolean(anthropic.trim());
  if (!hasOpenai && !hasAnthropic) return [];
  return clis.filter((c) => cliMatchesEndpoints(c, openai, anthropic)).map((c) => c.type);
}

const emptyDraft = (): Draft => ({
  id: '',
  name: '',
  apiKey: '',
  anthropic: '',
  openai: '',
  models: '',
  contexts: {},
  maxOutputs: {},
  types: [],
  typesTouched: false,
});

const draftOf = (p: Provider): Draft => ({
  id: p.id,
  name: p.name,
  apiKey: '',
  anthropic: p.endpoints.anthropic ?? '',
  openai: p.endpoints.openai ?? '',
  models: p.models.join(', '),
  contexts: Object.fromEntries(Object.entries(p.contexts ?? {}).map(([m, n]) => [m, sizeText(n)])),
  maxOutputs: Object.fromEntries(Object.entries(p.maxOutputs ?? {}).map(([m, n]) => [m, sizeText(n)])),
  types: p.types,
  typesTouched: true,
});

type Result = ProviderTest | { error: string };

export function ProvidersPanel() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { data, isPending, isError, error, refetch } = useProviders();
  const providers = data?.providers ?? [];
  const clis = data?.clis ?? [];
  const [edit, setEdit] = useState<{ d: Draft; isNew: boolean; session: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, Result>>({});
  const [open, setOpen] = useState<Set<string>>(new Set());
  const editSeq = useRef(0);
  const provRev = useRef<Record<string, number>>({});
  const bumpRev = (id: string) => {
    provRev.current[id] = (provRev.current[id] ?? 0) + 1;
    return provRev.current[id];
  };
  const openEdit = (d: Draft, isNew: boolean) => setEdit({ d, isNew, session: ++editSeq.current });
  const set = (patch: Partial<Draft>, session?: number) =>
    setEdit((e) => {
      if (!e || (session !== undefined && e.session !== session)) return e;
      const next = { ...e.d, ...patch };
      if (!next.typesTouched && (patch.openai !== undefined || patch.anthropic !== undefined)) {
        next.types = matchingCliTypes(clis, next.openai, next.anthropic);
      }
      return { ...e, d: next };
    });
  const toggle = (id: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (!n.delete(id)) n.add(id);
      return n;
    });

  const clearProviderResult = async (id: string) => {
    if (id) {
      bumpRev(id);
      setResults((r) => {
        const { [id]: _old, ...rest } = r;
        return rest;
      });
    }
    await qc.invalidateQueries({ queryKey: ['providers'] });
    await qc.invalidateQueries({ queryKey: ['threads'] });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!edit || saving) return;
    const { d } = edit;
    const limits = buildSelectedModelLimits(d.models, d.contexts, d.maxOutputs);
    const firstErrEntry = Object.entries(limits.errors)[0];
    if (firstErrEntry) {
      const [modelId, errs] = firstErrEntry;
      toast(`${modelId}：${[errs.context, errs.maxOutput].filter(Boolean).join('；')}`);
      return;
    }
    setSaving(true);
    try {
      const saved = await api<{ detachedThreads?: string[] }>('POST', '/api/providers', {
        id: edit.isNew ? slug(d.name, providers.map((p) => p.id), 'provider') : d.id,
        name: d.name.trim(),
        apiKey: d.apiKey.trim(),
        endpoints: { anthropic: d.anthropic.trim(), openai: d.openai.trim() },
        models: d.models,
        contexts: limits.contexts,
        maxOutputs: limits.maxOutputs,
        types: d.typesTouched ? d.types : matchingCliTypes(clis, d.openai, d.anthropic),
      });
      setEdit(null);
      toast(
        saved?.detachedThreads?.length
          ? `已保存供应商（${saved.detachedThreads.length} 个不再适配的会话已解绑，下次启用将提示重选）`
          : '已保存供应商',
      );
      await clearProviderResult(d.id);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const remove = async (p: Provider) => {
    const desc = p.usedBy.length
      ? `当前有 ${p.usedBy.length} 个绑定会话，删除后空闲会话会自动解绑，下次启用时将提示重新选择供应商和模型。`
      : undefined;
    if (!(await confirm({ title: `删除供应商「${p.name}」？`, description: desc, confirmText: '删除', danger: true }))) return;
    try {
      const res = await api<{ detachedThreads?: string[] }>('DELETE', `/api/providers/${enc(p.id)}`);
      toast(res?.detachedThreads?.length ? `已删除供应商，${res.detachedThreads.length} 个会话已自动解绑` : '已删除供应商');
      await clearProviderResult(p.id);
    } catch (err) {
      toast((err as Error).message);
    }
  };

  const test = async (p: Provider, type?: string) => {
    const rev = provRev.current[p.id] ?? 0;
    setTesting(`${p.id}${type ? `:${type}` : ''}`);
    setOpen((s) => new Set(s).add(p.id));
    try {
      const r = await api<ProviderTest>('POST', `/api/providers/${enc(p.id)}/test`, type ? { types: [type] } : {});
      if ((provRev.current[p.id] ?? 0) !== rev) return;
      const usableTypes = new Set(p.support.filter((s) => s.enabled && s.supported).map((s) => s.type));
      const relevant = type ? r.results : r.results.filter((x) => usableTypes.has(x.type));
      const good = relevant.filter((x) => x.ok).length;
      toast(`${p.name}：${good}/${relevant.length || r.results.length} 能用`);
      setResults((x) => {
        const old = x[p.id];
        if (!type || !old || 'error' in old) return { ...x, [p.id]: r };
        return { ...x, [p.id]: { ...r, endpoints: { ...old.endpoints, ...r.endpoints }, results: [...old.results.filter((o) => o.type !== type), ...r.results] } };
      });
    } catch (err) {
      if ((provRev.current[p.id] ?? 0) !== rev) return;
      setResults((x) => ({ ...x, [p.id]: { error: (err as Error).message } }));
    } finally {
      setTesting(null);
    }
  };

  if (edit) {
    const label = 'grid-cols-[5.5em_minmax(0,1fr)]';
    const hasEndpoint = Boolean(edit.d.openai.trim() || edit.d.anthropic.trim());
    const limitsCheck = buildSelectedModelLimits(edit.d.models, edit.d.contexts, edit.d.maxOutputs);
    const hasLimitErrors = Object.keys(limitsCheck.errors).length > 0;
    const valid =
      Boolean(edit.d.name.trim()) &&
      Boolean(edit.d.models.trim()) &&
      hasEndpoint &&
      (!edit.isNew || Boolean(edit.d.apiKey.trim())) &&
      !hasLimitErrors;
    return (
      <form onSubmit={(e) => void submit(e)} className="grid min-w-0 grid-cols-1 gap-2.5">
        <Field label="名称" className={label}>
          <Input required autoFocus value={edit.d.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="Key" className={label}>
          <Input required={edit.isNew} type="password" autoComplete="off" placeholder={edit.isNew ? '' : '不改就留空'} value={edit.d.apiKey} onChange={(e) => set({ apiKey: e.target.value })} />
        </Field>
        <Field label="OpenAI" className={label}>
          <Input placeholder="https://…/v1" value={edit.d.openai} onChange={(e) => set({ openai: e.target.value })} />
        </Field>
        <Field label="Anthropic" className={label}>
          <Input placeholder="https://…/anthropic" value={edit.d.anthropic} onChange={(e) => set({ anthropic: e.target.value })} />
        </Field>
        <ModelPicker
          key={edit.session}
          id={edit.isNew ? undefined : edit.d.id}
          apiKey={edit.d.apiKey}
          openai={edit.d.openai}
          anthropic={edit.d.anthropic}
          value={edit.d.models}
          onChange={(models) => set({ models }, edit.session)}
          contexts={edit.d.contexts}
          onContexts={(contexts) => set({ contexts }, edit.session)}
          maxOutputs={edit.d.maxOutputs}
          onMaxOutputs={(maxOutputs) => set({ maxOutputs }, edit.session)}
        />
        <div className="grid grid-cols-[5.5em_minmax(0,1fr)] items-start gap-x-2 text-[12.5px] text-muted">
          <span className="pt-0.5">CLI</span>
          <div className="grid min-w-0 grid-cols-1 gap-1.5">
            <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-ink max-[620px]:grid-cols-1">
              {clis.map((c) => {
                const badge = cliProtocolBadge(c);
                const matches = cliMatchesEndpoints(c, edit.d.openai, edit.d.anthropic);
                const checked = edit.d.types.includes(c.type);
                const unsupported = hasEndpoint && !matches;
                return (
                  <Checkbox
                    key={c.type}
                    checked={checked}
                    title={unsupported ? `当前未填写 ${badge} 协议端点，保存后该 CLI 暂不可用` : `${c.label}（${badge}）`}
                    className={cn('min-w-0', unsupported && 'opacity-65')}
                    onChange={(on) =>
                      set({
                        typesTouched: true,
                        types: on ? [...edit.d.types, c.type] : edit.d.types.filter((t) => t !== c.type),
                      })
                    }
                  >
                    <span className="min-w-0 truncate">{c.label}</span>
                    <span
                      className={cn(
                        'ml-auto shrink-0 rounded border px-1.5 py-0.5 text-[10.5px] leading-none',
                        unsupported
                          ? 'border-warn-line bg-warn-bg text-warn'
                          : 'border-line-2 bg-side text-muted',
                      )}
                    >
                      {unsupported ? `缺 ${badge}` : badge}
                    </span>
                  </Checkbox>
                );
              })}
            </div>
            {!hasEndpoint ? (
              <span className="text-[11.5px] text-muted">填好 OpenAI 或 Anthropic 端点后，会自动勾选协议匹配的 CLI。</span>
            ) : null}
          </div>
        </div>
        <DialogActions>
          <Button disabled={saving} onClick={() => setEdit(null)}>取消</Button>
          <Button type="submit" variant="primary" disabled={!valid || saving}>
            {saving ? '保存中…' : '保存'}
          </Button>
        </DialogActions>
      </form>
    );
  }

  return (
    <div className="grid min-w-0 grid-cols-1 gap-3">
      {providers.length ? (
        <ul className="m-0 grid min-w-0 grid-cols-1 list-none gap-2 p-0">
          {providers.map((p) => (
            <ProviderRow key={p.id} p={p} expanded={open.has(p.id)} onToggle={() => toggle(p.id)} testing={testing} result={results[p.id]} onTest={(type) => void test(p, type)} onEdit={() => openEdit(draftOf(p), false)} onRemove={() => void remove(p)} />
          ))}
        </ul>
      ) : isError ? (
        <RetryNotice message={`加载供应商失败：${(error as Error)?.message || '请检查后台连接'}`} onRetry={() => void refetch()} />
      ) : (
        <Empty>{isPending ? '读取中…' : '还没有供应商'}</Empty>
      )}
      <div>
        <Button size="sm" disabled={isPending || isError} onClick={() => openEdit(emptyDraft(), true)}>
          ＋ 添加供应商
        </Button>
      </div>
    </div>
  );
}

function ProviderRow({ p, expanded, onToggle, testing, result, onTest, onEdit, onRemove }: { p: Provider; expanded: boolean; onToggle: () => void; testing: string | null; result?: Result; onTest: (type?: string) => void; onEdit: () => void; onRemove: () => void }) {
  const tested = result && 'results' in result ? result : null;
  const byType = new Map(tested?.results.map((r) => [r.type, r]));
  const usable = p.support.filter((s) => s.enabled && s.supported);
  const ok = usable.filter((s) => byType.get(s.type)?.ok).length;
  const ran = usable.filter((s) => byType.has(s.type)).length;
  const failed = usable.filter((s) => byType.has(s.type) && !byType.get(s.type)?.ok).length;
  const busy = testing !== null;
  const thisBusy = testing === p.id || Boolean(testing?.startsWith(`${p.id}:`));
  const precheckWarn = tested
    ? Object.entries(tested.endpoints)
        .filter(([, ep]) => !ep.ok && ep.status != null)
        .map(([proto, ep]) => `${proto} 裸探活返回 ${ep.status}`)
    : [];
  return (
    <li className="card min-w-0">
      <div className="flex items-center gap-2 px-2.5 py-2">
        <button type="button" onClick={onToggle} className="flex min-w-0 flex-1 items-center gap-1.5 text-left" aria-expanded={expanded}>
          <ChevronRight className={`size-3.5 shrink-0 text-muted transition-transform ${expanded ? 'rotate-90' : ''}`} />
          <span className="truncate text-[13px] font-semibold">{p.name}</span>
          <span className="truncate text-[12.5px] text-muted">{p.models.join(', ')}</span>
        </button>
        {ran > 0 ? (
          failed === 0 ? (
            <span className="inline-flex items-center gap-0.5 text-[12px] text-ok" title={ran === usable.length ? '已启用的 CLI 都能用' : '本次测试的 CLI 均已通过'}>
              <Check className="size-3.5" />
              {ran === usable.length ? ok : `${ok}/${ran}`}
            </span>
          ) : (
            <span className="text-[12px] text-danger" title="有 CLI 没通过，展开看原因">
              {ok}/{ran}
            </span>
          )
        ) : null}
        <Button
          size="none"
          className="h-6 px-2 text-[12px]"
          disabled={busy || !usable.length}
          title={!usable.length ? '暂无已勾选且协议匹配的可用 CLI' : undefined}
          onClick={() => onTest()}
        >
          {testing === p.id ? <Spinner /> : null}
          {testing === p.id ? '测试中' : '测试'}
        </Button>
        <IconButton label="编辑" disabled={thisBusy} onClick={onEdit}>
          <Pencil />
        </IconButton>
        <IconButton label="删除" disabled={thisBusy} className="hover:text-danger" onClick={onRemove}>
          <Trash2 />
        </IconButton>
      </div>
      {result && 'error' in result ? <div className="px-3 pb-2 text-[12.5px] text-danger">{result.error}</div> : null}
      {expanded ? (
        <div className="border-t border-line px-3 py-2 text-[12.5px]">
          {precheckWarn.length > 0 || failed > 0 ? (
            <div className="mb-2 rounded bg-hover/60 px-2.5 py-1.5 text-[12px] leading-snug text-muted">
              {precheckWarn.length > 0
                ? `接口预检未放行（${precheckWarn.join('、')}），已按各工具真实进程逐一实测；预检或单项未通过不影响保存供执行者尝试。`
                : '提示：单项测试未通过不影响保存与选用，部分带特殊请求头或环境限制的接口在实际派单时仍可由对应执行者直连尝试。'}
            </div>
          ) : null}
          <ul className="m-0 grid min-w-0 grid-cols-1 list-none gap-1 p-0">
          {p.support.map((s) => {
            const running = s.enabled && s.supported && (testing === p.id || testing === `${p.id}:${s.type}`);
            const r = running ? undefined : byType.get(s.type);
            const state = running ? 'run' : !s.enabled || !s.supported ? 'off' : !r ? 'idle' : r.ok ? 'ok' : r.skipped ? 'off' : 'bad';
            const tone = { off: 'text-muted', idle: 'text-muted', run: 'text-ink', ok: 'text-ink', bad: 'text-danger' }[state];
            const note = running ? '测试中…' : s.enabled === false ? '未启用' : !s.supported ? (s.reason ?? '不支持') : !r ? '' : r.ok ? `${(r.ms / 1000).toFixed(0)}s` : r.detail;
            return (
              <li key={s.type} className={`grid grid-cols-[1.2em_9.5em_minmax(0,1fr)_auto] items-baseline gap-x-2 ${tone}`}>
                <span className="flex justify-center">{state === 'run' ? <Spinner className="translate-y-0.5" /> : state === 'ok' ? <Check className="size-3.5 translate-y-0.5 text-ok" /> : state === 'bad' ? '✗' : '–'}</span>
                <span>{s.label}</span>
                <span className="min-w-0 wrap-anywhere">{note}</span>
                <button type="button" className="text-accent disabled:invisible" disabled={busy || !s.enabled || !s.supported} onClick={() => onTest(s.type)}>
                  测试
                </button>
              </li>
            );
          })}
          </ul>
        </div>
      ) : null}
    </li>
  );
}
