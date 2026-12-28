import { readTranscript } from '../records/index.mjs';

export const HANDOFF_MAX_CHARS = 3_600;
const HIGH_CTX_PCT = 85;
const POST_COMPACT_CTX_PCT = 78;

export const SUMMARY_HANDOFF_PROMPT = [
  '【内部无痕对话交接】当前会话即将切换到全新干净上下文继续工作。',
  '要求：严禁调用任何工具、严禁读写或修改任何文件；请直接输出一份简洁、高密度的中文交接摘要（总字数不超过 600 字），严格按以下 5 项列出：',
  '1. 原始目标与验收标准',
  '2. 已完成进展与已确认事实',
  '3. 尚未完成事项与下一步动作',
  '4. 关键文件路径与核心符号',
  '5. 已踩过的坑、已排除假设或不可触碰的边界',
].join('\n');

function clip(text, max) {
  const s = String(text ?? '').trim();
  if (!s) return '';
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

export function evaluateHandoffSuggestion({ context = null, compactions = 0, unstable = false, pendingHandoff = null } = {}) {
  if (pendingHandoff) return null;
  if (unstable) {
    return {
      reasonCode: 'unstable',
      reason: '会话已触发多次中断熔断，建议执行无痕交接（保留当前工作树现场并换新上下文）',
    };
  }
  const pct = Number(context?.percent);
  if (Number.isFinite(pct) && pct >= HIGH_CTX_PCT) {
    const rounded = Math.round(pct);
    return {
      reasonCode: 'context_high',
      percent: rounded,
      reason: `上下文占用已达 ${rounded}%，建议执行无痕交接换新上下文`,
    };
  }
  if (Number.isFinite(pct) && pct >= POST_COMPACT_CTX_PCT && Number(compactions) > 0) {
    const rounded = Math.round(pct);
    return {
      reasonCode: 'context_post_compact',
      percent: rounded,
      compactions: Number(compactions),
      reason: `已压缩 ${Number(compactions)} 次后上下文仍达 ${rounded}%，建议执行无痕交接换新上下文`,
    };
  }
  return null;
}

export function viewPendingHandoff(pending) {
  if (!pending || typeof pending !== 'object' || !pending.text) return null;
  return {
    mode: pending.mode ?? 'facts',
    reason: pending.reason ?? null,
    fromCli: pending.fromCli ?? null,
    fromModel: pending.fromModel ?? null,
    chars: String(pending.text).length,
    createdAt: pending.createdAt ?? null,
  };
}

function formatWorktreeFactsBlock(diff) {
  if (!diff) return '';
  const lines = [];
  const files = Array.isArray(diff.files) ? diff.files : [];
  if (diff.hasChanges || files.length > 0) {
    lines.push(
      `当前隔离工作树净改动（已原封不动保留）: ${diff.changedFiles ?? files.length} 个文件 (+${diff.addedLines ?? 0}/-${diff.deletedLines ?? 0})`,
    );
    for (const f of files.slice(0, 20)) {
      const st = f?.status || 'M';
      const path = f?.oldPath && st === 'R' ? `${f.oldPath} -> ${f.path}` : (f?.path ?? '');
      const delta = Number.isFinite(f?.added) && Number.isFinite(f?.deleted) ? ` (+${f.added}/-${f.deleted})` : '';
      lines.push(`- ${st} ${path}${delta}`);
    }
    if (files.length > 20) lines.push(`- … 其余 ${files.length - 20} 个文件`);
  }
  const skipped = Array.isArray(diff.skippedLargeFiles) ? diff.skippedLargeFiles : [];
  if (skipped.length > 0) {
    lines.push(`未纳入快照的大文件 (>5 MiB): ${skipped.slice(0, 8).map((f) => f.path).join(', ')}`);
  }
  return lines.join('\n');
}

export function appendWorktreeFilesFooter(text, diff) {
  const base = clip(text, HANDOFF_MAX_CHARS);
  const wt = formatWorktreeFactsBlock(diff);
  if (!wt) return base;
  const combined = `${base}\n\n${wt}`;
  return clip(combined, HANDOFF_MAX_CHARS);
}

export function buildFactsHandoff({ key, th, diff = null, reason = null, lastError = null } = {}) {
  const sections = [];
  if (reason) sections.push(`交接原因: ${clip(reason, 200)}`);

  const sid = th?.sessionId ?? null;
  let firstUser = null;
  const recentUsers = [];
  let lastAssistant = null;
  let lastErrText = lastError ? clip(lastError, 260) : null;
  const recentTools = [];

  if (sid) {
    const tailRes = readTranscript(key, sid, { limit: 40, tail: true });
    const tailEntries = Array.isArray(tailRes?.entries) ? tailRes.entries : [];
    const roleOf = (e) => e?.role ?? e?.kind ?? null;
    if (tailRes?.total > tailEntries.length) {
      const headRes = readTranscript(key, sid, { afterSeq: 0, limit: 6 });
      for (const e of headRes?.entries ?? []) {
        if (roleOf(e) === 'user' && e.text && !String(e.text).startsWith('（内部无痕交接）')) {
          firstUser = clip(e.text, 400);
          break;
        }
      }
    }
    for (const e of tailEntries) {
      const r = roleOf(e);
      if (r === 'user' && e.text && !String(e.text).startsWith('（内部无痕交接）')) {
        const text = clip(e.text, 280);
        if (!firstUser) firstUser = text;
        recentUsers.push(text);
      } else if (r === 'assistant' && e.text) {
        lastAssistant = clip(e.text, 900);
      } else if (r === 'error' && (e.error || e.text)) {
        lastErrText = clip(e.error || e.text, 260);
      } else if (r === 'tool' && (e.title || e.tool || e.name)) {
        const label = clip(e.title || e.tool || e.name, 80);
        if (label) recentTools.push(label);
      }
    }
  }

  if (firstUser) sections.push(`原始目标:\n${firstUser}`);
  const followUps = recentUsers.slice(-2).filter((u) => u && u !== firstUser);
  if (followUps.length) {
    sections.push(`最近补充指令:\n${followUps.map((u) => `- ${u}`).join('\n')}`);
  }
  if (lastAssistant) sections.push(`上一上下文最近结论:\n${lastAssistant}`);
  if (lastErrText) sections.push(`最近异常/中断:\n${lastErrText}`);
  if (recentTools.length) {
    sections.push(`最近工具轨迹:\n${recentTools.slice(-8).map((t) => `- ${t}`).join('\n')}`);
  }

  const wtBlock = formatWorktreeFactsBlock(diff);
  if (wtBlock) sections.push(wtBlock);

  if (!sections.length) {
    sections.push('上一上下文尚无持久化对话或文件改动记录，请直接按下方新指令开展工作。');
  }
  return clip(sections.join('\n\n'), HANDOFF_MAX_CHARS);
}

export function formatPendingHandoffPrefix(pending) {
  if (!pending?.text) return null;
  const metaParts = [
    pending.fromCli ? `来源=${pending.fromCli}${pending.fromModel ? `/${pending.fromModel}` : ''}` : '',
    pending.mode ? `模式=${pending.mode}` : '',
    pending.reason ? `原因=${pending.reason}` : '',
  ].filter(Boolean);
  const head = `[Harness Bus 内部对话交接上下文${metaParts.length ? `（${metaParts.join(' | ')}）` : ''}]`;
  return [
    head,
    '以下为上一轮底层上下文的交接摘要，当前工作目录与隔离工作树现场均已完整保留。请直接承接下方进度完成新指令，无需复述本交接单：',
    '',
    String(pending.text).trim(),
  ].join('\n');
}
