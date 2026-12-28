import {
  formatDuration,
  formatIsoStateLabel,
  formatLocalTime,
  formatModelTag,
  formatSkippedLargeFileLines,
  oneLineClip,
  padDisplay,
  threadCommandRef,
} from './format-common.mjs';

export function formatThreadDetail(t) {
  if (!t) return '未找到对应会话。';
  const idLabel = t.topic || t.id;
  const cleanEff = (v) => {
    const s = String(v ?? '').trim();
    return s && s !== 'default' ? s : '';
  };
  const reqEff = cleanEff(t.effort);
  const actEff = cleanEff(t.activeEffort);
  const modelLine =
    reqEff && actEff && reqEff !== actEff
      ? `模型: ${t.model || '(默认)'}（推理强度: 请求 ${reqEff} / 工具实际 ${actEff}）`
      : `模型: ${formatModelTag(t.model, actEff || reqEff) || '(默认)'}`;
  const lines = [
    `=== 会话详情: ${t.title || idLabel} ===`,
    ...(t.title ? [`标识: ${idLabel}`] : []),
    `Key: ${t.key}`,
    `目录: ${t.cwd}${t.dir && t.dir !== '.' ? ` (子目录: ${t.dir})` : ''}`,
    `CLI: ${t.type}${t.role ? ` | 角色: ${t.role}` : ''}`,
    modelLine,
    `渠道: ${t.provider?.id ? `${t.provider.id} (${t.provider.model || '默认模型'})` : t.providerDetached ? `已失效（原渠道 ${t.providerDetached.providerId}，需重新选择供应商和模型）` : '原生自带登录'}`,
    `状态: ${t.busy ? `运行中 (${t.activity?.phase ?? 'busy'})${t.waiting > 0 ? ` · 排队 ${t.waiting} 条` : ''}` : t.waiting > 0 ? `排队中 (${t.waiting})` : t.alive ? '待命' : '已保存未拉起'}${t.unstable ? ' [不稳定熔断]' : ''}${t.interrupted ? ' [上次中断]' : ''}`,
    `底层上下文编号: ${t.sessionId || '(尚未建立)'}`,
  ];
  if (t.isolation?.mode === 'worktree') {
    const iso = t.isolation;
    lines.push(`隔离模式: 工作树隔离 (${formatIsoStateLabel(iso)})`);
    lines.push(`隔离房间: ${iso.slotPath}`);
    if (iso.baseCommit) {
      lines.push(`起点快照: ${iso.baseCommit.slice(0, 10)}${iso.baseRef ? ` (基线 ${iso.baseRef})` : ' (主目录当前工作区快照)'}`);
    }
    if (iso.ports) {
      lines.push(`独占端口段: ${iso.ports.start}-${iso.ports.end} (HARNESS_BUS_PORT=${iso.ports.start})`);
    }
    if (iso.linkedDirs?.length) {
      lines.push(`共享依赖快捷链接: ${iso.linkedDirs.join(', ')} (只读约定)`);
    }
    if (iso.lastDiff) {
      const skippedCount = iso.lastDiff.skippedLargeFiles?.length ?? 0;
      const skippedTag = skippedCount > 0 ? `，另有 ${skippedCount} 个大文件未纳入快照` : '';
      lines.push(`最近净改动: ${iso.lastDiff.changedFiles} 个文件 (+${iso.lastDiff.addedLines}/-${iso.lastDiff.deletedLines})${skippedTag}`);
    }
    if (iso.conflicts?.length) {
      lines.push(`待解冲突: ${iso.conflicts.join(', ')}`);
    }
  }
  if (t.context?.percent != null) {
    lines.push(`上下文: ${Math.round(t.context.percent)}% (${t.context.used ?? 0}/${t.context.size ?? 0})`);
  }
  if (t.pendingHandoff) {
    lines.push(`待注入交接单: 已就绪 (${t.pendingHandoff.mode}, ${t.pendingHandoff.chars} 字，下次派活自动带入新上下文)`);
  }
  if (t.handoffSuggested) {
    const ref = threadCommandRef({ topic: t.topic, thread: t.key, workspaceRoot: t.workspaceRoot });
    lines.push(`建议交接: ${t.handoffSuggested.reason}（可执行: hbus thread handoff ${ref}）`);
  }
  if (t.lastError) lines.push(`最近错误: ${t.lastError}`);
  return lines.join('\n');
}

export function formatThreadHandoff(res, { invokeCwd = process.cwd() } = {}) {
  if (!res) return '交接未返回结果。';
  const label = res.topic || res.thread;
  const ref = threadCommandRef(res, invokeCwd);
  const fromTag = `${res.from?.cli ?? '?'}${res.from?.model ? `/${res.from.model}` : ''}`;
  const toTag = `${res.to?.cli ?? '?'}${res.to?.model ? `/${res.to.model}` : ''}`;
  const modeLabel = res.mode === 'summary' ? 'summary（旧上下文总结）' : 'facts（零消耗事实兜底）';
  const lines = [
    `=== 内部无痕交接已就绪: ${label} ===`,
    `交接模式: ${modeLabel}${res.fallbackReason ? `（已自动降级: ${res.fallbackReason}）` : ''}`,
    `上下文切换: ${fromTag} -> ${toTag}${res.recovered ? '（已同步解除熔断）' : ''}`,
    ...(res.preservedWorktree
      ? [`隔离工作树: 已原封不动保留（当前净改动 ${res.changedFiles ?? 0} 个文件）`]
      : []),
    `交接摘要 (${res.chars ?? 0} 字，将在下次派活时自动注入全新上下文):`,
    '',
    String(res.handoffText ?? '').trim(),
    '',
    `下一步直接续跑: hbus run --topic ${ref} "<后续指令>"`,
  ];
  return lines.join('\n');
}

export function formatThreadDiff(res, { isFull = false, invokeCwd = process.cwd() } = {}) {
  if (!res) return '未找到隔离房间差异。';
  const label = res.topic || res.thread;
  if (!res.active) {
    return `=== 隔离净改动: ${label} ===\n当前隔离房间已拆除（状态: ${res.state}），下次派活将按主目录最新代码自动原地重建。`;
  }
  const lines = [
    `=== 隔离净改动: ${label} ===`,
    `房间目录: ${res.slotPath}`,
    `起点快照: ${String(res.baseCommit ?? '').slice(0, 10)}${res.baseRef ? ` (基线 ${res.baseRef})` : ''}`,
    `净改动: ${res.changedFiles} 个文件 (+${res.addedLines}/-${res.deletedLines})`,
  ];
  if (res.dependencyNotice) lines.push(`依赖提醒: ${res.dependencyNotice}`);
  const ref = threadCommandRef(res, invokeCwd);
  const skippedLines = formatSkippedLargeFileLines(res.skippedLargeFiles, res.slotPath, ref);
  if (!res.hasChanges) {
    lines.push('(相对起点快照无净改动)');
    if (skippedLines.length) lines.push('', ...skippedLines);
    return lines.join('\n');
  }
  lines.push('', '改动文件:');
  for (const f of res.files ?? []) {
    const renameStr = f.oldPath ? `${f.oldPath} -> ${f.path}` : f.path;
    const statStr = f.binary ? '(binary)' : `+${f.added}/-${f.deleted}`;
    lines.push(`  ${f.status}  ${renameStr}  ${statStr}`);
  }
  if (skippedLines.length) {
    lines.push('', ...skippedLines);
  }
  if (res.patch) {
    lines.push('', '差异内容:', res.patch);
  }
  if (res.patchTruncated) {
    const baseRef = res.baseCommit ? ` ${res.baseCommit}` : '';
    lines.push(
      isFull
        ? `提示: 差异超过单次显示上限，可在隔离房间运行 git -C "${res.slotPath}" status 及 git -C "${res.slotPath}" diff${baseRef} 查看完整改动（未追踪新文件请一并查看）。`
        : `提示: 差异已截断，运行 "hbus thread diff ${ref} --full" 可查看更多完整差异。`,
    );
  }
  lines.push('说明: .gitignore 忽略的构建或数据产物不会随代码自动收编，如需保留请从隔离房间手动取出。');
  return lines.join('\n');
}

export function formatThreadAbsorb(res, { invokeCwd = process.cwd() } = {}) {
  if (!res) return '收编未返回结果。';
  const label = res.topic || res.thread;
  const ref = threadCommandRef(res, invokeCwd);
  const skipped = res.skippedLargeFiles ?? res.diff?.skippedLargeFiles ?? [];
  const skippedLines = formatSkippedLargeFileLines(skipped, res.slotPath, ref);
  if (res.conflicted) {
    const lines = [
      `=== 隔离收编发现冲突（流派 A：已交回主目录就地解决）: ${label} ===`,
      `冲突文件 (${res.conflicts?.length ?? 0}): ${(res.conflicts ?? []).join(', ')}`,
    ];
    if (res.conflictMessages?.length) {
      lines.push('', '冲突详情:', ...res.conflictMessages.map((m) => `  - ${m}`));
    }
    if (skippedLines.length) lines.push('', ...skippedLines);
    if (res.dependencyNotice) lines.push('', `依赖提醒: ${res.dependencyNotice}`);
    if (res.hint) lines.push('', res.hint);
    if (ref) lines.push(`清理命令: hbus thread discard ${ref}`);
    return lines.join('\n');
  }
  const warnings = (res.warnings ?? []).filter(Boolean);
  const warningLines = warnings.length ? warnings.map((w) => `警告: ${w}`) : [];
  if (!res.changed) {
    if (skippedLines.length && res.tornDown === false) {
      const lines = [
        `隔离房间无快照内净改动，但检测到 ${skipped.length} 个超过 5 MiB 的新文件未纳入快照，已保留隔离房间未拆除: ${label}`,
        ...(res.slotPath ? [`房间目录: ${res.slotPath}`] : []),
        ...warningLines,
        '',
        ...skippedLines,
      ];
      return lines.join('\n');
    }
    const head =
      res.tornDown === false
        ? `隔离房间无净改动，但拆房未彻底完成: ${label}（主目录未变动）。`
        : `隔离房间无净改动，已自动拆除房间: ${label}（主目录未变动）。`;
    return [head, ...warningLines].join('\n');
  }
  const d = res.diff;
  if (skippedLines.length && res.tornDown === false) {
    const lines = [
      `已将快照内净改动收编至主目录当前分支工作区，但隔离房间仍有 ${skipped.length} 个超过 5 MiB 的新文件未纳入快照，已保留隔离房间未拆除: ${label}`,
      `合入净改动: ${d?.changedFiles ?? 0} 个文件 (+${d?.addedLines ?? 0}/-${d?.deletedLines ?? 0})`,
      ...(res.slotPath ? [`房间目录: ${res.slotPath}`] : []),
      ...(res.dependencyNotice ? [`依赖提醒: ${res.dependencyNotice}`] : []),
      ...warningLines,
      '',
      ...skippedLines,
    ];
    return lines.join('\n');
  }
  const lines = [
    res.tornDown === false
      ? `已无痕收编至主目录当前分支工作区，但拆房未彻底完成: ${label}`
      : `已无痕收编至主目录当前分支工作区，并拆除隔离房间: ${label}`,
    `合入净改动: ${d?.changedFiles ?? 0} 个文件 (+${d?.addedLines ?? 0}/-${d?.deletedLines ?? 0})`,
  ];
  if (res.dependencyNotice) lines.push(`依赖提醒: ${res.dependencyNotice}`);
  if (warningLines.length) lines.push(...warningLines);
  return lines.join('\n');
}

export function formatIsolationConfig(res) {
  const c = res?.config ?? {};
  const fmtHook = (h) => (Array.isArray(h) ? h.join(' ') : h || '(未配置)');
  const lines = [
    `=== 工作区私有隔离配置 (${res?.workspaceId || ''}) ===`,
    `配置归属目录: ${res?.workspaceRoot || ''}`,
  ];
  if (res?.fromSubDir) {
    lines.push('说明: 已自动定位至所属 Git 仓库根目录（仓库内所有子目录共享此配置，依赖路径均相对仓库根填写）');
  }
  lines.push(
    `依赖快捷链接白名单: ${c.symlinkDirs?.length ? c.symlinkDirs.join(', ') : '(未开启)'}`,
    `私有 setup 钩子: ${fmtHook(c.setup)}`,
    `私有 cleanup 钩子: ${fmtHook(c.cleanup)}`,
    `钩子超时: ${c.hookTimeoutSec ?? 120} 秒`,
    `空房冷却清理周期（有改动仅提醒不删码）: ${c.cooldownHours ?? 24} 小时`,
    `超期空房清理与过期提醒天数: ${c.ttlDays ?? 7} 天`,
  );
  return lines.join('\n');
}

export function formatTranscript(res, label = '') {
  const entries = res?.entries ?? [];
  const header = `=== 对话历史${label ? `: ${label}` : ''} (显示 ${entries.length} / 共 ${res?.total ?? entries.length} 条${res?.hasMore ? '，还有更多' : ''}) ===`;
  if (!entries.length) return `${header}\n(暂无持久化对话记录)`;
  const lines = [header];
  for (const e of entries) {
    const ts = e.ts ? formatLocalTime(e.ts, 'hms') : '';
    const prefix = `[#${e.seq}${ts ? ` ${ts}` : ''}]`;
    if (e.role === 'user') {
      lines.push(`\n${prefix} USER:\n${e.text ?? ''}`);
    } else if (e.role === 'assistant') {
      lines.push(`\n${prefix} ASSISTANT:\n${e.text ?? ''}`);
    } else if (e.role === 'thought') {
      lines.push(`${prefix} THOUGHT: ${oneLineClip(e.text ?? '', 180)}`);
    } else if (e.role === 'tool') {
      const title = e.title || e.kind || e.toolCallId || 'tool';
      const detail = e.input ? ` — ${oneLineClip(e.input, 100)}` : '';
      lines.push(`${prefix} TOOL[${e.status ?? 'ok'}] ${title}${detail}`);
    } else if (e.role === 'error') {
      lines.push(`${prefix} ERROR: ${e.error || e.text || 'unknown error'}`);
    }
  }
  return lines.join('\n');
}

export function formatQueue(res) {
  const waiting = res?.waiting ?? [];
  const lines = [`=== 排队队列: ${res?.thread ?? '-'} ===`];
  lines.push(`当前运行: ${res?.running || '(无)'}`);
  if (!waiting.length) {
    lines.push('排队中: (空)');
    return lines.join('\n');
  }
  lines.push(`排队中 (${waiting.length}):`);
  for (const [idx, w] of waiting.entries()) {
    const prio = w.priority ? ' [置顶]' : '';
    lines.push(`  ${idx + 1}. ${w.jobId}${prio} — ${oneLineClip(w.text || '(无内容)', 100)}`);
  }
  return lines.join('\n');
}

function formatTokenCount(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(num >= 10_000_000 ? 1 : 2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(num >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(num));
}

function formatRate(rate) {
  return `${(Math.max(0, Math.min(1, Number(rate) || 0)) * 100).toFixed(1)}%`;
}

export function formatStats(report) {
  const s = report?.summary ?? {};
  const win = report?.window ?? {};
  const scopeParts = [win.days ? `近 ${win.days} 天` : '全部时间', win.workspace ? `工作区 ${win.workspace}` : '全部工作区'];
  const lines = [`=== Harness Bus 运行统计 (${scopeParts.join(' · ')}) ===`];
  if (!s.total) {
    lines.push('暂无任务回执记录。');
    return lines.join('\n');
  }

  const tok = s.tokens ?? { input: 0, output: 0, cached: 0, total: 0, measuredRuns: 0 };
  const statusDetail = [
    `成功 ${s.done ?? 0}`,
    s.failed ? `失败 ${s.failed}` : null,
    s.timeout ? `超时 ${s.timeout}` : null,
    s.cancelled ? `取消 ${s.cancelled}` : null,
    s.interrupted ? `中断 ${s.interrupted}` : null,
  ]
    .filter(Boolean)
    .join(' / ');
  lines.push(`总任务: ${s.total} (${statusDetail}) | 成功率: ${formatRate(s.successRate)} | 工具调用: ${s.toolCalls ?? 0}`);
  lines.push(`耗时: 平均 ${formatDuration(s.avgDurationMs)} | P50 ${formatDuration(s.p50DurationMs)} | P95 ${formatDuration(s.p95DurationMs)} | 累计 ${formatDuration(s.totalDurationMs)}`);
  const tokLine = tok.measuredRuns
    ? `${formatTokenCount(tok.total)} (输入 ${formatTokenCount(tok.input)} / 输出 ${formatTokenCount(tok.output)}${tok.cached ? ` / 缓存 ${formatTokenCount(tok.cached)}` : ''}，已上报 ${tok.measuredRuns}/${s.total} 次)`
    : '(当前回执未包含 Token 用量)';
  lines.push(`Token: ${tokLine}`);

  const cliLabel = (c) => (c && c !== 'unknown' ? c : '历史未记录');
  const byCli = report?.byCli ?? [];
  if (byCli.length) {
    lines.push('', '按 CLI 统计:');
    lines.push(`  ${padDisplay('CLI', 12)} ${padDisplay('次数', 6)} ${padDisplay('成功率', 8)} ${padDisplay('平均耗时', 10)} ${padDisplay('P95', 10)} Token`);
    for (const row of byCli) {
      lines.push(
        `  ${padDisplay(cliLabel(row.cli), 12)} ${padDisplay(String(row.total), 6)} ${padDisplay(formatRate(row.successRate), 8)} ${padDisplay(formatDuration(row.avgDurationMs), 10)} ${padDisplay(formatDuration(row.p95DurationMs), 10)} ${formatTokenCount(row.tokens?.total)}`,
      );
    }
  }

  const byModel = report?.byModel ?? [];
  if (byModel.length) {
    lines.push('', '按模型统计 (Top 10):');
    lines.push(`  ${padDisplay('模型', 30)} ${padDisplay('CLI', 10)} ${padDisplay('次数', 6)} ${padDisplay('平均耗时', 10)} Token`);
    for (const row of byModel.slice(0, 10)) {
      lines.push(
        `  ${padDisplay(row.model === '(未记录)' ? '未记录模型' : row.model, 30)} ${padDisplay(cliLabel(row.cli), 10)} ${padDisplay(String(row.total), 6)} ${padDisplay(formatDuration(row.avgDurationMs), 10)} ${formatTokenCount(row.tokens?.total)}`,
      );
    }
  }

  const recent = report?.recent ?? [];
  if (recent.length) {
    lines.push('', `最近回执 (${recent.length}):`);
    for (const r of recent) {
      const ts = r.ts ? formatLocalTime(r.ts, 'mdhm') : '-';
      const mark = r.status === 'done' ? '✓' : r.status === 'cancelled' ? '·' : '✗';
      const dur = r.durationMs != null ? formatDuration(r.durationMs) : '-';
      const tokText = r.tokens?.total ? ` ${formatTokenCount(r.tokens.total)}tok` : '';
      const promptText = r.prompt ? ` — ${oneLineClip(r.prompt, 64)}` : '';
      const topicText = r.title && r.title !== r.topic ? `${r.title} (${r.topic})` : r.topic;
      lines.push(`  ${mark} [${ts}] ${cliLabel(r.cli)}/${topicText} (${dur}${tokText})${promptText}`);
    }
  }

  return lines.join('\n');
}
