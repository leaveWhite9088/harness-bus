import { useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm';
import { DialogActions } from '@/components/ui/dialog';
import { Empty } from '@/components/ui/empty';
import { Field } from '@/components/ui/field';
import { IconButton } from '@/components/ui/icon-button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useCliTypes, useRoles, useSelectedThread } from '@/hooks/queries';
import { api, enc } from '@/lib/api';
import { slug } from '@/lib/format';
import type { RoleTemplate } from '@/lib/types';

const EMPTY: RoleTemplate = { id: '', name: '', role: '', dir: '.', type: '', model: '', prompt: '' };
const ROLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

export function TemplatesPanel() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { thread } = useSelectedThread();
  const { data: roles = [], isPending, isError, error, refetch } = useRoles(thread?.cwd);
  const types = useCliTypes();
  const [edit, setEdit] = useState<{ r: RoleTemplate; isNew: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const set = (patch: Partial<RoleTemplate>) => setEdit((e) => (e ? { ...e, r: { ...e.r, ...patch } } : e));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!edit || saving) return;
    let id = edit.r.id.trim();
    if (edit.isNew) {
      if (id) {
        if (!ROLE_ID_RE.test(id)) {
          toast('标识 ID 仅支持字母、数字、短横线或下划线（1–40 位，且需以字母或数字开头）');
          return;
        }
        if (roles.some((x) => x.id === id)) {
          toast(`标识 ID「${id}」已存在，请换一个或直接编辑原角色`);
          return;
        }
      } else {
        id = slug(edit.r.name, roles.map((x) => x.id), 'role');
      }
    }
    setSaving(true);
    try {
      await api('PUT', `/api/roles/${enc(id)}`, { ...edit.r, id });
      setEdit(null);
      await qc.invalidateQueries({ queryKey: ['roles'] });
      toast('已保存角色模板');
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const remove = async (r: RoleTemplate) => {
    if (!(await confirm({ title: `删除角色「${r.name}」？`, confirmText: '删除', danger: true }))) return;
    try {
      await api('DELETE', `/api/roles/${enc(r.id)}`);
      await qc.invalidateQueries({ queryKey: ['roles'] });
      toast('已删除角色模板');
    } catch (err) {
      toast((err as Error).message);
    }
  };

  if (edit) {
    const cliOptions = [{ value: '', label: '不限（按调用指定）' }, ...types.map((t) => ({ value: t, label: t }))];
    if (edit.r.type && !cliOptions.some((o) => o.value === edit.r.type)) {
      cliOptions.push({ value: edit.r.type, label: edit.r.type });
    }
    return (
      <form onSubmit={(e) => void submit(e)} className="grid gap-2.5">
        {edit.isNew ? (
          <Field label="标识 ID">
            <Input placeholder="留空自动生成，如 security-audit" value={edit.r.id} onChange={(e) => set({ id: e.target.value })} />
          </Field>
        ) : null}
        <Field label="名称">
          <Input required autoFocus value={edit.r.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="一句话用途">
          <Input placeholder="例如：专注鉴权审计与并发边界检查" value={edit.r.role} onChange={(e) => set({ role: e.target.value })} />
        </Field>
        <Field label="推荐 CLI">
          <Select
            value={edit.r.type}
            onChange={(v) => set({ type: v })}
            options={cliOptions}
          />
        </Field>
        <Field label="推荐模型">
          <Input placeholder="可选" value={edit.r.model} onChange={(e) => set({ model: e.target.value })} />
        </Field>
        <Field label="角色细则" className="items-start">
          <Textarea mono className="h-60 resize-y" placeholder="派活传 --role 时自动注入执行者的行为规范" value={edit.r.prompt} onChange={(e) => set({ prompt: e.target.value })} />
        </Field>
        <DialogActions>
          <Button disabled={saving} onClick={() => setEdit(null)}>取消</Button>
          <Button type="submit" variant="primary" disabled={!edit.r.name.trim() || saving}>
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
          支持在项目 <code className="font-mono">.harness-bus/roles/</code> 或此处自定义覆写；派活时传 <code className="font-mono">--role</code> 由后台自动注入执行者。
        </p>
        <Button size="sm" variant="primary" className="shrink-0" onClick={() => setEdit({ r: { ...EMPTY }, isNew: true })}>
          <Plus className="mr-1 size-3.5" />
          新建角色
        </Button>
      </div>
      {isPending ? (
        <Empty>加载中…</Empty>
      ) : isError ? (
        <div className="grid gap-2 py-6 text-center text-[13px] text-muted">
          <div className="text-danger">加载角色模板失败：{(error as Error)?.message || '请检查后台连接'}</div>
          <div>
            <Button size="sm" onClick={() => void refetch()}>
              重试
            </Button>
          </div>
        </div>
      ) : roles.length === 0 ? (
        <Empty>暂无角色模板</Empty>
      ) : (
        <ul className="m-0 grid list-none gap-2 p-0">
          {roles.map((r) => {
            const isWorkspace = r.source === 'workspace';
            return (
              <li key={r.id} className="card flex items-center gap-3 px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-[13px] font-semibold text-ink">{r.name}</span>
                    <span className="rounded border border-line-2 bg-side px-1.5 py-0.5 font-mono text-[11px] text-muted">{r.id}</span>
                    {r.type ? <span className="text-[11px] text-muted">默认 {r.type}</span> : null}
                    {r.source && r.source !== 'builtin' ? (
                      <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10.5px] text-accent">
                        {isWorkspace ? '项目级只读' : r.source}
                      </span>
                    ) : null}
                  </div>
                  {r.role ? <div className="mt-0.5 truncate text-[12px] text-muted">{r.role}</div> : null}
                </div>
                <IconButton
                  label={isWorkspace ? '项目目录 .harness-bus/roles/ 下的角色请直接编辑对应文件' : '编辑角色'}
                  disabled={isWorkspace}
                  onClick={() => setEdit({ r: { ...r }, isNew: false })}
                >
                  <Pencil className="size-3.5" />
                </IconButton>
                <IconButton
                  label={isWorkspace ? '项目目录 .harness-bus/roles/ 下的角色请在项目中删除' : '删除角色'}
                  disabled={isWorkspace}
                  className="hover:text-danger"
                  onClick={() => void remove(r)}
                >
                  <Trash2 className="size-3.5" />
                </IconButton>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
