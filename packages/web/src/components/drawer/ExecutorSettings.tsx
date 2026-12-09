import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import {
  useCatalog,
  useCliTypes,
  useModelEffort,
  useProviders,
  useRefreshCatalog,
  useRoles,
} from '@/hooks/queries';
import { useDraft } from '@/hooks/useDraft';
import { api, enc } from '@/lib/api';
import { effortOptions, modelLabel, modelName } from '@/lib/format';
import type { ThreadItem } from '@/lib/types';
import { useUi } from '@/store';
import { DraftActions } from './parts';
import { RuntimeFields } from './RuntimeFields';

export function ExecutorSettings({ t }: { t: ThreadItem }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { select, setDrawer, reloadConversation, setCreatingSession } = useUi.getState();
  const resetting = useUi((s) => Boolean(s.creatingSession[t.key]));
  const types = useCliTypes();
  const { data: roles = [] } = useRoles(t.cwd);
  const providers = useProviders().data?.providers ?? [];

  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const busy = Boolean(t.busy || (t.waiting ?? 0) > 0);

  const { data: threadCatalog } = useCatalog(t.type);
  const rawSavedModel = t.preferModel ?? '';
  const savedModel = rawSavedModel && rawSavedModel === threadCatalog?.default ? '' : rawSavedModel;

  const savedBase = {
    type: t.type,
    role: t.role ?? '',
    model: savedModel,
    effort: t.effort ?? '',
    provider: t.provider?.id ?? '',
    providerModel: t.provider?.model ?? '',
  };
  const draft = useDraft(`draft:thread:${t.key}`, savedBase);
  const v = draft.values;
  const activeType = v.type || t.type;
  const { data: catalog, isFetching: modelsFetching } = useCatalog(activeType);
  const { refresh: refreshModels, refreshing: modelsRefreshing } = useRefreshCatalog(activeType);
  const current = v.type === t.type ? savedModel : '';

  const chosenModel = v.provider ? '' : v.model;
  const lazy = Boolean(chosenModel || v.provider);
  const probeKey = `${v.type}|${chosenModel}|${v.provider}|${v.providerModel}`;
  const [probed, setProbed] = useState('');
  const modelEffort = useModelEffort(activeType, chosenModel, v.provider, v.providerModel, probed === probeKey);
  const effortSource = lazy ? modelEffort.data : catalog?.effort;

  const defaultModel = catalog?.default || catalog?.current;
  const options = [
    { value: '', label: defaultModel ? `默认（${modelName(catalog, defaultModel)}）` : '默认' },
    ...(catalog?.models ?? []).map((x) => ({ value: x.value, label: modelLabel(x.value, x.name) })),
  ];
  if (current && !options.some((o) => o.value === current)) {
    options.push({ value: current, label: modelName(catalog, current) ?? current });
  }
  if (v.model && !options.some((o) => o.value === v.model)) {
    options.push({ value: v.model, label: modelName(catalog, v.model) ?? v.model });
  }

  const roleOptions = [{ value: '', label: '不指定角色' }, ...roles.map((r) => ({ value: r.id, label: `${r.name} (${r.id})` }))];
  if (v.role && !roleOptions.some((o) => o.value === v.role)) {
    roleOptions.push({ value: v.role, label: v.role });
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving || busy) return;
    const patch: Record<string, unknown> = {};
    if (v.type !== t.type) patch.type = v.type;
    if (v.role !== savedBase.role) patch.role = v.role || null;
    if (v.model !== current) patch.model = v.model || null;
    if (v.effort !== savedBase.effort) patch.effort = v.effort || null;
    if (v.provider !== savedBase.provider || (v.provider && v.providerModel !== savedBase.providerModel)) {
      patch.provider = v.provider ? { id: v.provider, model: v.providerModel || providers.find((p) => p.id === v.provider)?.models[0] } : null;
      if (!v.provider) patch.native = true;
    } else if (!v.provider && (t.providerDetached || patch.model !== undefined || patch.type !== undefined)) {
      patch.provider = null;
      patch.native = true;
    }
    if (Object.keys(patch).length === 0) return;
    setSaving(true);
    try {
      await api('PATCH', `/api/threads/${enc(t.key)}`, patch);
      draft.clear();
      toast('已更新工作线配置');
      await qc.invalidateQueries({ queryKey: ['threads'] });
      if (patch.type !== undefined && useUi.getState().sel === t.key) reloadConversation();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const base = `/api/threads/${enc(t.key)}`;

  const runProbe = async () => {
    setProbing(true);
    try {
      const r = await api<{ ok: boolean; ms: number; reply?: string; error?: string }>('POST', `${base}/probe`, {});
      if (r.ok) toast(`预检通过（${(r.ms / 1000).toFixed(1)} 秒）：${r.reply || 'OK'}`);
      else toast(`预检未通过：${r.error || '未知错误'}`);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setProbing(false);
      await qc.invalidateQueries({ queryKey: ['threads'] });
    }
  };

  const resetContext = async () => {
    if (resetting || busy) return;
    if (
      !(await confirm({
        title: `重置「${t.topic || t.id}」的上下文？`,
        description: '将清空这条工作线的模型记忆并以全新上下文继续；历史对话流水保留在本地磁盘，不新增工作线。',
        confirmText: '重置上下文',
      }))
    ) {
      return;
    }
    setCreatingSession(t.key, true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        api<{ sessionId?: string }>('POST', `${base}/reset`, {}),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('重置上下文超时（45 秒），请重试或先停止进程后再试')), 45_000);
        }),
      ]);
      await qc.invalidateQueries({ queryKey: ['threads'] });
      if (useUi.getState().sel === t.key) reloadConversation();
      toast(`已重置「${t.topic || t.id}」为全新上下文`);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      if (timer) clearTimeout(timer);
      setCreatingSession(t.key, false);
    }
  };

  const remove = async () => {
    if (
      !(await confirm({
        title: `清理工作线「${t.topic || t.id}」？`,
        description: '将停止其进程并从左侧目录树移除，历史转录日志保留在本地磁盘。',
        confirmText: '清理',
        danger: true,
      }))
    ) {
      return;
    }
    try {
      await api('DELETE', `/api/threads/${enc(t.key)}`);
      draft.clear();
      setDrawer(false);
      select('');
      await qc.invalidateQueries({ queryKey: ['threads'] });
    } catch (err) {
      toast((err as Error).message);
    }
  };

  return (
    <>
      <form onSubmit={(e) => void submit(e)} className="grid gap-2">
        {t.providerDetached ? (
          <div className="notice-warn rounded-md px-2.5 py-2 text-[12px] leading-relaxed">
            原渠道「{t.providerDetached.providerId}」已移除或不再支持当前 CLI，请重新选择供应商和模型，或保持“自带登录”并点击下方按钮确认启用。
          </div>
        ) : null}
        <Field label="目录">
          <div className="truncate text-[12px] text-ink-2" title={t.cwd}>
            {t.cwd}
          </div>
        </Field>
        <Field label="CLI">
          <Select
            value={v.type}
            disabled={busy || saving}
            onChange={(x) => {
              const keepProv =
                Boolean(v.provider) &&
                providers.find((p) => p.id === v.provider)?.support?.some((s) => s.type === x && s.supported && s.enabled);
              draft.set({
                type: x,
                model: '',
                effort: '',
                ...(keepProv ? {} : { provider: '', providerModel: '' }),
              });
            }}
            options={(types.length ? types : [t.type]).map((cli) => ({ value: cli, label: cli }))}
          />
        </Field>
        <Field label="角色">
          <Select
            value={v.role}
            disabled={busy || saving}
            onChange={(x) => draft.set({ role: x })}
            options={roleOptions}
          />
        </Field>
        <RuntimeFields
          type={v.type}
          providerId={v.provider}
          providerModel={v.providerModel}
          endpoint={catalog?.endpoint}
          disabled={busy || saving}
          onProvider={(id, model) => draft.set({ provider: id, providerModel: model, model: '', effort: '' })}
          onProviderModel={(model) => draft.set({ providerModel: model, effort: '' })}
          effort={{
            value: v.effort,
            onChange: (x) => draft.set({ effort: x }),
            disabled: lazy && modelEffort.isFetching,
            loading: lazy && modelEffort.isFetching,
            onOpen: lazy ? () => setProbed(probeKey) : undefined,
            options: effortOptions(effortSource?.options, effortSource?.current, v.effort),
          }}
          base={{
            value: v.model,
            options,
            onChange: (x) => draft.set({ model: x, effort: '' }),
            refreshing: modelsRefreshing || (modelsFetching && !(catalog?.models?.length)),
            onRefresh: () => {
              setProbed('');
              void refreshModels();
            },
          }}
        />
        <DraftActions
          dirty={draft.dirty || Boolean(t.providerDetached)}
          canUndo={draft.dirty}
          valid={!busy && !saving}
          submitText={saving ? '保存中…' : t.providerDetached && !draft.dirty ? '确认使用自带登录' : '提交修改'}
          onUndo={draft.undo}
        />
        {busy ? (
          <p className="m-0 text-[11.5px] leading-relaxed text-warn">
            运行中暂不可修改配置或重置上下文，请先停止或等本轮结束
          </p>
        ) : null}
      </form>

      <div className="grid gap-3 border-t border-line pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={busy || draft.dirty || Boolean(t.providerDetached) || probing || resetting || saving} onClick={() => void runProbe()}>
            {probing ? <Spinner /> : null}
            {probing ? '预检中…' : '快速预检'}
          </Button>
          <Button size="sm" disabled={busy || draft.dirty || Boolean(t.providerDetached) || probing || resetting || saving} onClick={() => void resetContext()}>
            {resetting ? <Spinner /> : null}
            {resetting ? '重置中…' : '重置上下文'}
          </Button>
          <Button variant="linkDanger" className="ml-auto" onClick={() => void remove()}>
            清理此工作线
          </Button>
        </div>
        <p className="m-0 text-[11.5px] leading-relaxed text-muted">
          重置上下文会在当前工作线内开启全新记忆，不增加新工作线；历史流水保留在本地磁盘。
        </p>
      </div>
    </>
  );
}
