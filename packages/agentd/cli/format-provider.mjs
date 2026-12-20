import { formatDuration, formatLocalTime, padDisplay } from './format-common.mjs';

function formatContextSize(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1_000_000 && num % 100_000 === 0) return `${num / 1_000_000}M`;
  if (num >= 1000 && num % 1000 === 0) return `${num / 1000}K`;
  return String(Math.round(num));
}

export function formatEndpointSummary(endpoints = {}, empty = '(未配置端点)') {
  const parts = ['openai', 'anthropic'].filter((k) => endpoints?.[k]).map((k) => `${k}=${endpoints[k]}`);
  return parts.length ? parts.join(' | ') : empty;
}

export function formatModelWithCtx(model, contexts = {}, maxOutputs = {}) {
  const ctxTag = contexts?.[model] ? formatContextSize(contexts[model]) : '';
  const outTag = maxOutputs?.[model] ? formatContextSize(maxOutputs[model]) : '';
  if (ctxTag && outTag) return `${model}(${ctxTag}/${outTag})`;
  if (ctxTag) return `${model}(${ctxTag})`;
  if (outTag) return `${model}(out:${outTag})`;
  return model;
}

export function formatProviderList({ providers = [], clis = [] } = {}) {
  const lines = [];
  lines.push(`=== 第三方兼容渠道 (${providers.length}) ===`);
  if (!providers.length) {
    lines.push('  (暂未配置第三方渠道；可使用 "hbus provider discover" 探测模型，或 "hbus provider add" / "hbus ui" 添加)');
  } else {
    for (const p of providers) {
      const models = (p.models ?? []).map((m) => formatModelWithCtx(m, p.contexts, p.maxOutputs));
      const modelPreview = models.length <= 6 ? models.join(', ') : `${models.slice(0, 6).join(', ')} …(共${models.length}个)`;
      const usedTag = p.usedBy?.length ? ` | 使用中: ${p.usedBy.length} 个会话` : '';
      lines.push(`  - ${p.id}${p.name && p.name !== p.id ? ` (${p.name})` : ''} | key=${p.keyHint || '(未设)'}${usedTag}`);
      lines.push(`    地址: ${formatEndpointSummary(p.endpoints)}`);
      lines.push(`    模型: ${modelPreview || '(未配置)'}`);
      lines.push(`    启用 CLI: ${(p.types ?? []).join(', ') || '(无)'}`);
    }
  }
  if (clis.length) {
    lines.push('');
    lines.push('支持第三方渠道的原生 CLI（均为进程级无痕隔离）:');
    for (const c of clis) {
      const protos = Array.isArray(c.protocols) && c.protocols.length ? c.protocols.join('/') : c.protocol;
      lines.push(`  - ${padDisplay(c.type, 10)} ${padDisplay(c.label || c.type, 18)} 协议: ${protos}`);
    }
  }
  return lines.join('\n');
}

export function formatProviderShow(p) {
  const lines = [];
  lines.push(`=== 第三方渠道: ${p.id}${p.name && p.name !== p.id ? ` (${p.name})` : ''} ===`);
  lines.push(`密钥: ${p.keyHint || '(未设)'}`);
  lines.push(`端点: ${formatEndpointSummary(p.endpoints)}`);
  const models = p.models ?? [];
  if (!models.length) {
    lines.push('模型: (无)');
  } else {
    lines.push(`模型 (${models.length}):`);
    for (const m of models) {
      const ctx = p.contexts?.[m];
      const out = p.maxOutputs?.[m];
      const parts = [
        ...(ctx ? [`上下文 ${formatContextSize(ctx)}`] : []),
        ...(out ? [`输出 ${formatContextSize(out)}`] : []),
      ];
      lines.push(`  - ${m}${parts.length ? `  [${parts.join(' · ')}]` : ''}`);
    }
  }
  if (Array.isArray(p.support) && p.support.length) {
    lines.push('CLI 适配状态:');
    for (const s of p.support) {
      const mark = s.supported && s.enabled ? '✓' : '·';
      const state = !s.supported
        ? `不支持 (${s.reason || '协议不匹配'})`
        : !s.enabled
          ? '未启用'
          : `可用 (${s.protocol})`;
      lines.push(`  ${mark} ${padDisplay(s.type, 10)} ${padDisplay(s.label || s.type, 18)} ${state}`);
    }
  } else {
    lines.push(`启用 CLI: ${(p.types ?? []).join(', ') || '(无)'}`);
  }
  if (p.usedBy?.length) {
    lines.push(`占用中的会话 (${p.usedBy.length}): ${p.usedBy.join(', ')}`);
  }
  if (p.updatedAt) {
    lines.push(`更新时间: ${formatLocalTime(p.updatedAt)}`);
  }
  return lines.join('\n');
}

export function formatProviderDiscover(res, { id = null, endpoints = null } = {}) {
  const models = res?.models ?? [];
  const contexts = res?.contexts ?? {};
  const maxOutputs = res?.maxOutputs ?? {};
  const errors = res?.errors ?? {};
  const lines = [];
  lines.push(`=== 远端模型探测${id ? `: ${id}` : ''} ===`);
  if (endpoints && Object.keys(endpoints).length) {
    lines.push(`探测端点: ${formatEndpointSummary(endpoints)}`);
  }
  if (models.length) {
    lines.push(`发现模型 (${models.length}):`);
    for (const m of models) {
      const ctx = contexts[m];
      const out = maxOutputs[m];
      const tag = ctx && out ? `${formatContextSize(ctx)} / 输出 ${formatContextSize(out)}` : ctx ? formatContextSize(ctx) : out ? `输出 ${formatContextSize(out)}` : '';
      lines.push(`  - ${m}${tag ? `  [${tag}]` : ''}`);
    }
  } else {
    lines.push('发现模型: 0 个');
  }
  const errEntries = Object.entries(errors);
  if (errEntries.length) {
    lines.push('探测异常:');
    for (const [proto, msg] of errEntries) {
      lines.push(`  ✗ ${proto}: ${msg}`);
    }
  }
  return lines.join('\n');
}

export function formatProviderTest(res) {
  const lines = [];
  lines.push(`=== 第三方渠道实测: ${res.id} (模型: ${res.model || '-'}) ===`);
  const epEntries = Object.entries(res.endpoints ?? {});
  if (epEntries.length) {
    lines.push('接口预检:');
    for (const [proto, ep] of epEntries) {
      const mark = ep.ok ? '✓' : '✗';
      const status = ep.status != null ? `HTTP ${ep.status}` : '未连通';
      lines.push(`  ${mark} ${padDisplay(proto, 10)} ${status} (${formatDuration(ep.ms)}) — ${ep.detail || ''}`.trimEnd());
    }
  }
  const rows = res.results ?? [];
  if (rows.length) {
    const passed = rows.filter((r) => r.ok).length;
    const ran = rows.filter((r) => !r.skipped).length;
    lines.push(`工具实测 (${passed}/${ran} 通过，共 ${rows.length} 项):`);
    for (const r of rows) {
      const mark = r.ok ? '✓' : r.skipped ? '·' : '✗';
      const dur = r.skipped ? '' : ` (${formatDuration(r.ms)})`;
      const detail = r.skipped ? `跳过: ${r.skipped}` : r.detail || (r.ok ? '通过' : '失败');
      lines.push(`  ${mark} ${padDisplay(r.type, 10)}${dur} ${detail}`);
    }
  } else {
    lines.push('工具实测: (无启用的待测 CLI)');
  }
  const hasEndpointWarn = epEntries.some(([, ep]) => !ep.ok && ep.status != null);
  const hasCliFail = rows.some((r) => !r.ok && !r.skipped);
  if (hasEndpointWarn || hasCliFail) {
    lines.push('提示: 单项预检或工具测试未通过不影响保存配置；部分带特殊请求头限制的中转站仍可由对应工具直连尝试。');
  }
  return lines.join('\n');
}
