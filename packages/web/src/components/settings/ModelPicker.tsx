import { Plus, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Button, Checkbox, Field, IconButton, Input, Spinner } from '@/components/ui/primitives';
import { api } from '@/lib/api';
import { parseModelIds, sizeText, validateModelContext, validateModelMaxOutput } from '@/lib/format';
import { cn } from '@/lib/utils';

interface Props {
  id?: string;
  apiKey: string;
  openai: string;
  anthropic: string;
  value: string;
  onChange: (value: string) => void;
  contexts: Record<string, string>;
  onContexts: (contexts: Record<string, string>) => void;
  maxOutputs: Record<string, string>;
  onMaxOutputs: (maxOutputs: Record<string, string>) => void;
}

function preventEnterSubmit(e: KeyboardEvent<HTMLInputElement>) {
  if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
    e.preventDefault();
  }
}

export function ModelPicker({ id, apiKey, openai, anthropic, value, onChange, contexts, onContexts, maxOutputs, onMaxOutputs }: Props) {
  const errPrefix = useId();
  const [found, setFound] = useState<string[] | null>(null);
  const [findingKey, setFindingKey] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [usePicker, setUsePicker] = useState(() => Boolean(id && parseModelIds(value).length));
  const chosen = parseModelIds(value);
  const chosenRef = useRef(chosen);
  const contextsRef = useRef(contexts);
  const maxOutputsRef = useRef(maxOutputs);
  const onChangeRef = useRef(onChange);
  const onContextsRef = useRef(onContexts);
  const onMaxOutputsRef = useRef(onMaxOutputs);
  useLayoutEffect(() => {
    chosenRef.current = chosen;
    contextsRef.current = contexts;
    maxOutputsRef.current = maxOutputs;
    onChangeRef.current = onChange;
    onContextsRef.current = onContexts;
    onMaxOutputsRef.current = onMaxOutputs;
  });
  const seq = useRef(0);
  const ready = Boolean((apiKey.trim() || id) && (openai.trim() || anthropic.trim()));
  const discoverKey = `${id ?? ''}\0${apiKey.trim()}\0${openai.trim()}\0${anthropic.trim()}`;
  const isFinding = ready && findingKey === discoverKey;

  const discover = useCallback(async () => {
    const mine = ++seq.current;
    setFindingKey(discoverKey);
    setError('');
    try {
      const r = await api<{
        models: string[];
        contexts?: Record<string, number>;
        maxOutputs?: Record<string, number>;
        errors: Record<string, string>;
      }>('POST', '/api/providers/discover', { id, apiKey: apiKey.trim(), endpoints: { openai: openai.trim(), anthropic: anthropic.trim() } });
      if (mine !== seq.current) return;
      setFound(r.models);
      if (r.models.length) setUsePicker(true);
      const latestContexts = contextsRef.current;
      const stated = Object.entries(r.contexts ?? {}).filter(([m]) => !latestContexts[m]);
      if (stated.length) onContextsRef.current({ ...latestContexts, ...Object.fromEntries(stated.map(([m, n]) => [m, sizeText(n)])) });
      const latestMaxOutputs = maxOutputsRef.current;
      const statedOut = Object.entries(r.maxOutputs ?? {}).filter(([m]) => !latestMaxOutputs[m]);
      if (statedOut.length) onMaxOutputsRef.current({ ...latestMaxOutputs, ...Object.fromEntries(statedOut.map(([m, n]) => [m, sizeText(n)])) });
      if (!r.models.length) setError(Object.values(r.errors)[0] ?? '没有找到模型');
      else if (!chosenRef.current.length && r.models.length <= 12) onChangeRef.current(r.models.join(', '));
    } catch (e) {
      if (mine === seq.current) setError((e as Error).message);
    } finally {
      if (mine === seq.current) setFindingKey(null);
    }
  }, [id, apiKey, openai, anthropic, discoverKey]);

  useEffect(
    () => () => {
      seq.current += 1;
    },
    [],
  );

  useEffect(() => {
    if (!ready) {
      seq.current += 1;
      return;
    }
    const t = setTimeout(() => void discover(), 700);
    return () => clearTimeout(t);
  }, [ready, discover]);

  const list = [...new Set([...(found ?? []), ...chosen])];
  const showPicker = Boolean((found?.length ?? 0) > 0 || (usePicker && list.length > 0));
  const shown = list.filter((m) => m.toLowerCase().includes(filter.trim().toLowerCase()));
  const toggle = (m: string, on: boolean) => onChange((on ? [...chosen, m] : chosen.filter((x) => x !== m)).join(', '));
  const addCustom = () => {
    const added = parseModelIds(customModel);
    if (!added.length) return;
    onChange([...new Set([...chosen, ...added])].join(', '));
    setCustomModel('');
  };

  if (!showPicker) {
    return (
      <Field label="模型">
        <div className="grid min-w-0 grid-cols-1 gap-1">
          <div className="flex items-center gap-2">
            <Input required className="min-w-0 flex-1" placeholder={isFinding ? '正在获取…' : ready ? '' : '填好 Key 和地址后自动获取'} value={value} onChange={(e) => onChange(e.target.value)} />
            {isFinding ? <Spinner /> : ready ? (
              <IconButton label="重新获取" onClick={() => void discover()}>
                <RefreshCw />
              </IconButton>
            ) : null}
          </div>
          {error ? <span className="text-[12.5px] text-danger">{error}，可以手动填写（逗号分隔）</span> : null}
        </div>
      </Field>
    );
  }

  return (
    <Field label="模型" className="items-start">
      <div className="grid min-w-0 grid-cols-1 gap-1.5">
        <div className="flex items-center gap-2">
          <Input
            className="min-w-0 flex-1"
            placeholder={`搜索 ${list.length} 个，已选 ${chosen.length}`}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={preventEnterSubmit}
          />
          {isFinding ? (
            <Spinner />
          ) : ready ? (
            <IconButton label="重新获取" onClick={() => void discover()}>
              <RefreshCw />
            </IconButton>
          ) : null}
        </div>
        <div className="grid max-h-44 min-w-0 grid-cols-1 gap-1.5 overflow-y-auto rounded-md border border-line-2 bg-raised px-2.5 py-2">
          {shown.map((m, idx) => {
            const selected = chosen.includes(m);
            const ctxErr = selected ? validateModelContext(contexts[m] ?? '') : null;
            const outErr = selected ? validateModelMaxOutput(maxOutputs[m] ?? '') : null;
            const rowErrId = `${errPrefix}-err-${idx}`;
            return (
              <div key={m} className="grid min-w-0 grid-cols-1 gap-0.5">
                <div className="flex min-w-0 items-center gap-2">
                  <Checkbox className="min-w-0 flex-1" checked={selected} onChange={(on) => toggle(m, on)}>
                    <span className="truncate">{m}</span>
                  </Checkbox>
                  {selected ? (
                    <>
                      <Input
                        className={cn(
                          'h-6 w-20 shrink-0 px-2 text-[12px]',
                          ctxErr && 'border-danger focus-visible:border-danger focus-visible:ring-danger/20',
                        )}
                        placeholder="上下文"
                        aria-label={`${m} 的上下文长度`}
                        aria-invalid={ctxErr ? 'true' : 'false'}
                        aria-describedby={ctxErr ? rowErrId : undefined}
                        title={ctxErr || '上下文长度，如 1M、200K；不填则 CLI 按它自己的默认值（pi 是 128K）'}
                        value={contexts[m] ?? ''}
                        onChange={(e) => onContexts({ ...contexts, [m]: e.target.value })}
                        onKeyDown={preventEnterSubmit}
                      />
                      <Input
                        className={cn(
                          'h-6 w-[4.5rem] shrink-0 px-2 text-[12px]',
                          outErr && 'border-danger focus-visible:border-danger focus-visible:ring-danger/20',
                        )}
                        placeholder="输出"
                        aria-label={`${m} 的最大输出词元数`}
                        aria-invalid={outErr ? 'true' : 'false'}
                        aria-describedby={outErr ? rowErrId : undefined}
                        title={outErr || '单次最大输出词元数，如 64K、32K；不填默认按上下文一半封顶 64K'}
                        value={maxOutputs[m] ?? ''}
                        onChange={(e) => onMaxOutputs({ ...maxOutputs, [m]: e.target.value })}
                        onKeyDown={preventEnterSubmit}
                      />
                    </>
                  ) : null}
                </div>
                {ctxErr || outErr ? (
                  <div id={rowErrId} className="pl-5 text-[11.5px] text-danger">
                    {[ctxErr, outErr].filter(Boolean).join('；')}
                  </div>
                ) : null}
              </div>
            );
          })}
          {!shown.length ? <span className="text-[12.5px] text-muted">没有匹配的</span> : null}
        </div>
        <div className="flex items-center gap-1.5">
          <Input
            className="h-7 min-w-0 flex-1 text-[12.5px]"
            placeholder="手动补充自定义模型 ID（逗号分隔）"
            value={customModel}
            onChange={(e) => setCustomModel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                e.preventDefault();
                addCustom();
              }
            }}
          />
          <Button type="button" size="sm" disabled={!customModel.trim()} onClick={addCustom}>
            <Plus className="mr-0.5 size-3.5" />
            添加
          </Button>
        </div>
        {error ? <span className="text-[12.5px] text-danger">{error}</span> : null}
      </div>
    </Field>
  );
}
