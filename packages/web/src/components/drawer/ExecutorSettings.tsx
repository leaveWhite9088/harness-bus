import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useConfirm } from '@/components/ui/confirm';
import { Button, Field, Spinner } from '@/components/ui/primitives';
import { Select } from '@/components/ui/select';
import { toast } from '@/components/ui/toast';
import {
  useCatalog,
  useModelEffort,
  useProviders,
  useRefreshCatalog,
  useRoles,
  useThreadsQuery,
} from '@/hooks/queries';
import { useDraft } from '@/hooks/useDraft';
import { api, enc } from '@/lib/api';
import { cliOption, effortOptions, modelLabel, modelName, threadDisplayName, threadIdLabel } from '@/lib/format';
import type { ThreadItem } from '@/lib/types';
import { useUi } from '@/store';
import { RuntimeFields } from './RuntimeFields';

export function ExecutorSettings({ t }: { t: ThreadItem }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { select, setDrawer, reloadConversation, setCreatingSession } = useUi.getState();
  const resetting = useUi((s) => Boolean(s.creatingSession[t.key]));
  const { data } = useThreadsQuery();
  const types = data?.types ?? [];
  const { data: roles = [] } = useRoles(t.cwd);

  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [titleDraft, setTitleDraft] = useState<{ base: string; value: string } | null>(null);
  const [savingTitle, setSavingTitle] = useState(false);
  const busy = Boolean(t.busy || (t.waiting ?? 0) > 0);
  const idLabel = threadIdLabel(t);
  const displayName = threadDisplayName(t);
  const savedTitle = t.title ?? '';
  const titleInput = titleDraft && titleDraft.base === savedTitle ? titleDraft.value : savedTitle;
  const titleDirty = titleInput.trim().slice(0, 80) !== savedTitle.trim();

  const submitTitle = async (e: FormEvent) => {
    e.preventDefault();
    if (savingTitle || !titleDirty) return;
    const trimmed = titleInput.trim().slice(0, 80);
    setSavingTitle(true);
    try {
      await api('PATCH', `/api/threads/${enc(t.key)}`, { title: trimmed || null });
      setTitleDraft(null);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['threads'] }),
        qc.invalidateQueries({ queryKey: ['stats'] }),
      ]);
      toast(trimmed ? '已更新会话标题' : '已恢复显示程序标识');
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSavingTitle(false);
    }
  };

  const { data: threadCatalog } = useCatalog(cliOption(t.type, data?.clis).modelType);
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
  const { service, modelType: activeType } = cliOption(v.type || t.type, data?.clis);
  const providers = useProviders(!service).data?.providers ?? [];
  const { data: catalog, isFetching: modelsFetching } = useCatalog(activeType);
  const { refresh: refreshModels, refreshing: modelsRefreshing } = useRefreshCatalog(activeType);
  const current = v.type === t.type ? savedModel : '';

  const chosenModel = v.provider ? '' : v.model;
  const lazy = Boolean(chosenModel || v.provider);
  const probeKey = `${v.type}|${chosenModel}|${v.provider}|${v.providerModel}`;
  const [probed, setProbed] = useState('');
  const modelEffort = useModelEffort(activeType, chosenModel, v.provider, v.providerModel, probed === probeKey);
  const effortSource = lazy ? modelEffort.data : catalog?.effort;
  const lastEffortErrRef = useRef<unknown>(null);

  useEffect(() => {
    if (!lazy || probed !== probeKey || !modelEffort.isError || !modelEffort.error) {
      lastEffortErrRef.current = null;
      return;
    }
    if (lastEffortErrRef.current !== modelEffort.error) {
      lastEffortErrRef.current = modelEffort.error;
      toast((modelEffort.error as Error).message || '探测推理强度失败');
    }
  }, [lazy, probed, probeKey, modelEffort.isError, modelEffort.error]);

  const defaultModel = catalog?.default || catalog?.current;
  const options = [
    { value: '', label: defaultModel ? `默认（${modelName(catalog, defaultModel)}）` : '默认' },
    ...(catalog?.models ?? []).map((x) => ({ value: x.value, label: modelLabel(x.value, x.name) })),
  ];
  for (const extra of [current, v.model]) {
    if (extra && !options.some((o) => o.value === extra)) options.push({ value: extra, label: modelName(catalog, extra) ?? extra });
  }

  const roleOptions = [{ value: '', label: '不指定角色' }, ...roles.map((r) => ({ value: r.id, label: `${r.name} (${r.id})` }))];
  if (v.role && !roleOptions.some((o) => o.value === v.role)) roleOptions.push({ value: v.role, label: v.role });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving || busy) return;
    const patch: Record<string, unknown> = {};
    if (v.type !== t.type) patch.type = v.type;
    if (v.role !== savedBase.role) patch.role = v.role || null;
    if (!service) {
      if (v.model !== current) patch.model = v.model || null;
      if (v.effort !== savedBase.effort) patch.effort = v.effort || null;
      if (v.provider !== savedBase.provider || (v.provider && v.providerModel !== savedBase.providerModel)) {
        patch.provider = v.provider ? { id: v.provider, model: v.providerModel || providers.find((p) => p.id === v.provider)?.models[0] } : null;
        if (!v.provider) patch.native = true;
      } else if (!v.provider && (t.providerDetached || patch.model !== undefined || patch.type !== undefined)) {
        patch.provider = null;
        patch.native = true;
      }
    }
    if (Object.keys(patch).length === 0) return;
    setSaving(true);
    try {
      const updated = await api<{ directWriteNotice?: string }>('PATCH', `/api/threads/${enc(t.key)}`, patch);
      draft.clear();
      toast(updated?.directWriteNotice || '已更新会话配置');
      await qc.invalidateQueries({ queryKey: ['threads'] });
      if (patch.type !== undefined && useUi.getState().sel === t.key) reloadConversation();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const base = `/api/threads/${enc(t.key)}`;

  const resetContext = async () => {
    if (resetting || busy) return;
    if (
      !(await confirm({
        title: `重置「${displayName}」的上下文？`,
        description: '将清空这个会话的模型记忆并以全新上下文继续；历史对话流水保留在本地磁盘，不新增会话。',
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
      toast(`已重置「${displayName}」为全新上下文`);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      if (timer) clearTimeout(timer);
      setCreatingSession(t.key, false);
    }
  };

  const remove = async () => {
    if (deleting) return;
    const activeIso = Boolean(t.isolation?.mode === 'worktree' && t.isolation.state !== 'removed');
    const changedFiles = t.isolation?.lastDiff?.changedFiles ?? 0;
    const skippedLarge = t.isolation?.lastDiff?.skippedLargeFiles?.length ?? 0;
    const hasUnabsorbed = activeIso && (changedFiles > 0 || skippedLarge > 0 || Boolean(t.isolation?.lastDiff?.hasChanges));
    const changeSummary = [
      changedFiles > 0 ? `${changedFiles} 个未收编改动文件` : '',
      skippedLarge > 0 ? `${skippedLarge} 个未入快照大文件` : '',
    ]
      .filter(Boolean)
      .join('、');
    const desc = hasUnabsorbed
      ? `警告：该会话的隔离工作树中仍有 ${changeSummary || '未收编改动'}，删除会话将一并拆除工作树并永久丢弃这些改动！建议先点击「查看改动」或「收编」；历史对话记录保留在本地磁盘。`
      : activeIso
        ? '将停止其进程、清理隔离工作树并从左侧目录树移除，历史对话记录保留在本地磁盘。'
        : '将停止其进程并从左侧目录树移除，历史对话记录保留在本地磁盘。';
    if (
      !(await confirm({
        title: `删除会话「${displayName}」？`,
        description: desc,
        confirmText: hasUnabsorbed ? '删除并丢弃改动' : '删除',
        danger: true,
      }))
    ) {
      return;
    }
    setDeleting(true);
    try {
      await api('DELETE', `/api/threads/${enc(t.key)}${hasUnabsorbed ? '?force=1' : ''}`);
      draft.clear();
      setDrawer(false);
      select('');
      await qc.invalidateQueries({ queryKey: ['threads'] });
    } catch (err) {
      const apiErr = err as Error & { code?: string };
      const msg = apiErr.message || '';
      if (!hasUnabsorbed && apiErr.code === 'WORKTREE_UNABSORBED') {
        const confirmed = await confirm({
          title: `强制删除「${displayName}」并丢弃未收编改动？`,
          description: `${msg}。确认强制删除将永久丢弃隔离房间中的未收编改动。`,
          confirmText: '强制删除并丢弃',
          danger: true,
        });
        if (confirmed) {
          try {
            await api('DELETE', `/api/threads/${enc(t.key)}?force=1`);
            draft.clear();
            setDrawer(false);
            select('');
            await qc.invalidateQueries({ queryKey: ['threads'] });
            return;
          } catch (err2) {
            toast((err2 as Error).message);
            return;
          }
        }
        return;
      }
      toast(msg);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <form onSubmit={(e) => void submitTitle(e)} className="grid gap-2 border-b border-line pb-4">
        <Field label="标题">
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={titleInput}
              maxLength={80}
              disabled={savingTitle}
              onChange={(e) => setTitleDraft({ base: savedTitle, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) {
                  if (e.key === 'Enter') e.preventDefault();
                  return;
                }
                if (e.key === 'Escape' && titleDirty) {
                  e.preventDefault();
                  setTitleDraft(null);
                }
              }}
              placeholder={`留空则显示 ${idLabel}`}
              className="field h-8 min-w-0 flex-1 px-2.5 text-[12.5px] text-ink"
            />
            <Button size="sm" type="submit" disabled={!titleDirty || savingTitle}>
              {savingTitle ? '保存中…' : '保存'}
            </Button>
          </div>
        </Field>
        <Field label="程序标识">
          <div className="truncate font-mono text-[12px] text-muted" title={t.key}>
            {idLabel}
          </div>
        </Field>
        <p className="m-0 text-[11.5px] leading-relaxed text-muted">
          标题仅用于界面展示，不影响程序标识和上下文，运行中也可随时修改。
        </p>
      </form>

      <form onSubmit={(e) => void submit(e)} className="grid gap-2">
        {t.providerDetached && !service ? (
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
            options={(types.length ? types : [t.type]).map((type) => cliOption(type, data?.clis))}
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
        {service ? (
          <Field label="本地服务" className="items-start">
            <div className="grid min-w-0 gap-1 text-[12px] leading-relaxed">
              <span>只读 Core · {service.state}{service.version ? ` · ${service.version}` : ''}</span>
              <span className="break-all text-muted">{service.detail}</span>
            </div>
          </Field>
        ) : <RuntimeFields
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
            loading: lazy && modelEffort.isFetching,
            onOpen: lazy
              ? () => {
                  if (probed !== probeKey) setProbed(probeKey);
                  else if (modelEffort.isError || !(modelEffort.data?.options?.length)) void modelEffort.refetch();
                }
              : undefined,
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
        />}
        <div className="mt-1 flex items-center justify-end gap-3">
          {draft.dirty ? (
            <Button variant="link" onClick={draft.undo}>
              撤销修改
            </Button>
          ) : null}
          <Button type="submit" variant="primary" className="px-4" disabled={!(draft.dirty || Boolean(t.providerDetached)) || busy || saving}>
            {saving ? '保存中…' : t.providerDetached && !draft.dirty ? '确认使用自带登录' : '提交修改'}
          </Button>
        </div>
        {busy ? (
          <p className="m-0 text-[11.5px] leading-relaxed text-warn">
            运行中暂不可修改配置或重置上下文，请先停止或等本轮结束
          </p>
        ) : null}
      </form>

      <div className="grid gap-3 border-t border-line pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={busy || draft.dirty || Boolean(t.providerDetached) || resetting || saving} onClick={() => void resetContext()}>
            {resetting ? <Spinner /> : null}
            {resetting ? '重置中…' : '重置上下文'}
          </Button>
          <Button variant="linkDanger" className="ml-auto" disabled={deleting} onClick={() => void remove()}>
            {deleting ? '删除中…' : '删除会话'}
          </Button>
        </div>
        <p className="m-0 text-[11.5px] leading-relaxed text-muted">
          重置上下文会在当前会话内开启全新记忆，不增加新会话；历史记录保留在本地磁盘。
        </p>
      </div>
    </>
  );
}
