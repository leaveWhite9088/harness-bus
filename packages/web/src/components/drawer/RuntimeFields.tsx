import { RefreshCw } from 'lucide-react';
import { Field } from '@/components/ui/field';
import { IconButton } from '@/components/ui/icon-button';
import { Select, type SelectOption } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { useProviders } from '@/hooks/queries';
import { formatEndpointHint } from '@/lib/conversation';
import type { EndpointInfo } from '@/lib/types';

function useUsableProviders(type: string) {
  const providers = useProviders().data?.providers ?? [];
  return providers.filter((p) => p.support?.some((s) => s.type === type && s.supported && s.enabled));
}

interface Props {
  type: string;
  providerId: string;
  providerModel: string;
  endpoint?: EndpointInfo;
  disabled?: boolean;
  onProvider: (id: string, model: string) => void;
  onProviderModel: (model: string) => void;
  base: {
    value: string;
    options: SelectOption[];
    onChange: (value: string) => void;
    disabled?: boolean;
    onRefresh?: () => void;
    refreshing?: boolean;
  };
  effort?: { value: string; options: SelectOption[]; onChange: (value: string) => void; disabled?: boolean; loading?: boolean; onOpen?: () => void };
}

export function RuntimeFields({ type, providerId, providerModel, endpoint, disabled = false, onProvider, onProviderModel, base, effort }: Props) {
  const usable = useUsableProviders(type);
  const chosen = usable.find((p) => p.id === providerId);
  const unavailableProvider = Boolean(providerId && !chosen);
  const endpointHint = !providerId ? formatEndpointHint(endpoint) : null;
  const modelOptions = chosen
    ? [...new Set([...chosen.models, ...(providerModel && !chosen.models.includes(providerModel) ? [providerModel] : [])])].map((m) => ({ value: m, label: m }))
    : base.options;
  return (
    <>
      <Field label="供应商">
        <div className="grid gap-1">
          <Select
            value={providerId}
            disabled={disabled}
            onChange={(id) => onProvider(id, usable.find((p) => p.id === id)?.models[0] ?? '')}
            options={[{ value: '', label: '自带登录' }, ...usable.map((p) => ({ value: p.id, label: p.name })), ...(providerId && !chosen ? [{ value: providerId, label: `${providerId}（不可用）` }] : [])]}
          />
          {unavailableProvider ? (
            <small className="text-[11.5px] leading-snug text-warn">
              该渠道已移除或未对当前 CLI 启用，请重新选择供应商或切回自带登录
            </small>
          ) : endpointHint ? (
            <small
              className={endpointHint.isCustom ? 'truncate text-[11.5px] leading-snug text-accent' : 'text-[11.5px] leading-snug text-muted'}
              title={endpointHint.detail ?? endpointHint.label}
            >
              {endpointHint.isCustom ? `${endpointHint.label}：${endpointHint.detail}` : `当前走${endpointHint.label}`}
            </small>
          ) : null}
        </div>
      </Field>
      <Field label="模型">
        {chosen ? (
          <Select value={providerModel} disabled={disabled} onChange={onProviderModel} options={modelOptions} />
        ) : unavailableProvider ? (
          <Select
            value={providerModel || '__unavailable__'}
            disabled
            onChange={() => {}}
            options={[{ value: providerModel || '__unavailable__', label: providerModel ? `${providerModel}（原渠道不可用）` : '请先重选供应商' }]}
          />
        ) : base.onRefresh ? (
          <div className="flex items-center gap-1.5">
            <Select className="min-w-0 flex-1" value={base.value} onChange={base.onChange} disabled={disabled || base.disabled || base.refreshing} options={base.options} />
            <IconButton
              label="重新探测模型列表"
              disabled={disabled || base.refreshing}
              className="shrink-0"
              onClick={(e) => {
                e.preventDefault();
                base.onRefresh?.();
              }}
            >
              {base.refreshing ? <Spinner /> : <RefreshCw />}
            </IconButton>
          </div>
        ) : (
          <Select value={base.value} onChange={base.onChange} disabled={disabled || base.disabled} options={base.options} />
        )}
      </Field>
      {effort && (effort.options.length > 1 || effort.onOpen) ? (
        <Field label="推理强度">
          <div className="relative">
            <Select value={effort.value} onChange={effort.onChange} disabled={disabled || effort.disabled} options={effort.options} onOpenChange={(o) => o && effort.onOpen?.()} />
            {effort.loading ? <Spinner className="pointer-events-none absolute top-1/2 right-8 -translate-y-1/2 text-muted" /> : null}
          </div>
        </Field>
      ) : null}
    </>
  );
}
