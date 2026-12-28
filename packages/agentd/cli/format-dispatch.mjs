import {
  authFixHint,
  displayWidth,
  formatCliStatusLines,
  formatDuration,
  formatEffortTag,
  formatIsoRunningPrefix,
  formatIsoStateLabel,
  formatIsoTurnLine,
  formatModelTag,
  oneLineClip,
  padDisplay,
  padDisplayMiddle,
  padModelColumn,
  threadCommandRef,
} from './format-common.mjs';

export function formatList({ clis = [], cliStatus = null, roles = [], workspaces = [], providers = [] }) {
  const lines = [
    '=== Harness Bus 可用能力 ===',
    ...formatCliStatusLines(cliStatus, clis, { emptyReady: '(暂无，请先安装至少一款受支持的原生 CLI)', withBrokenHints: true }),
    ...(providers.length ? [`第三方渠道: ${providers.map((p) => `${p.id}(${(p.types ?? []).join('/')})`).join(', ')}`] : []),
    '',
    '推荐角色 (--role):',
    ...roles.flatMap((r) => {
      const isoTag = r.defaultIsolate || r.isolate === true ? ' [默认隔离]' : '';
      const head = `  - ${r.id.padEnd(12)} ${r.name}${r.type ? ` [默认 ${r.type}]` : ''}${isoTag}${r.source && r.source !== 'builtin' ? ` (${r.source})` : ''}: ${r.role || ''}`.trimEnd();
      return r.cautions ? [head, `      派活注意: ${r.cautions}`] : [head];
    }),
    '',
  ];
  const threads = workspaces.flatMap((w) => w.threads ?? []);
  if (!threads.length) {
    lines.push('当前目录活跃会话: (暂无，派活时传 --topic <主题名> 自动创建)');
  } else {
    lines.push(`会话 (${threads.length}):`);
    for (const t of threads) {
      const state = t.busy
        ? `running(${t.activity?.phase ?? 'busy'})${t.waiting > 0 ? ` +${t.waiting}排队` : ''}`
        : t.waiting
          ? `queued(${t.waiting})`
          : t.alive
            ? 'idle'
            : 'saved';
      const idTag = t.topic || `临时 ${t.id}`;
      const label = t.title ? `${t.title} (${idTag})` : (t.topic || `(临时 ${t.id})`);
      const mTag = formatModelTag(t.model, formatEffortTag(t.effort, t.activeEffort));
      const isoTag = formatIsoStateLabel(t.isolation);
      const flagsStr = [isoTag, t.unstable ? '熔断' : '', t.interrupted ? '上次中断' : ''].filter(Boolean).join('/');
      const meta = [
        t.type,
        mTag ? `model=${mTag}` : '',
        t.provider?.id ? `provider=${t.provider.id}` : t.providerDetached?.providerId ? `provider=已失效(${t.providerDetached.providerId})` : '',
        t.role ? `role=${t.role}` : '',
        t.dir && t.dir !== '.' ? `dir=${t.dir}` : '',
        t.context?.percent != null ? `ctx=${Math.round(t.context.percent)}%` : '',
        flagsStr ? `[${flagsStr}]` : '',
      ].filter(Boolean).join(' ');
      lines.push(`  - [${state}] ${label} | ${meta} | key=${t.key}`);
    }
  }
  lines.push('', '提示: 开展关键论证、异构复核或长程任务前，请查阅技能目录中的 references/routing.md 第三、四节。');
  return lines.join('\n');
}

export function formatPs({ workspaces = [], daemonRunning = true } = {}, { all = false, active = false, full = false, cwd = null } = {}) {
  if (daemonRunning === false) {
    return 'Harness Bus 状态: 守护进程当前未运行（已保存会话将在下次派活或运行 "hbus list" 时按需拉起；常驻看板请运行 "hbus ui"）';
  }
  const rows = workspaces.flatMap((w) =>
    (w.threads ?? []).map((t) => ({
      ws: w.label || w.id,
      thread: t,
    })),
  );
  const running = rows.filter((x) => x.thread.busy || x.thread.waiting > 0);
  const hasUnclosedWorktree = (t) => t.isolation?.mode === 'worktree' && t.isolation.state !== 'removed';
  const isFinishedEphemeral = (t) => Boolean(t.ephemeral) && !t.busy && !(t.waiting > 0) && !hasUnclosedWorktree(t);
  const isPriorityRow = (t) =>
    Boolean(t.busy || t.waiting > 0 || hasUnclosedWorktree(t) || t.unstable || t.providerDetached || t.interrupted || t.lastError);
  const rankOf = (t) => (t.busy ? 0 : t.waiting > 0 ? 1 : t.alive ? 2 : 3);
  const baseRows = active ? running : rows;
  const ordered = baseRows
    .filter((x) => all || active || !isFinishedEphemeral(x.thread))
    .sort(
      (a, b) =>
        rankOf(a.thread) - rankOf(b.thread) ||
        String(b.thread.lastActiveAt ?? '').localeCompare(String(a.thread.lastActiveAt ?? '')),
    );
  const foldedEphemeral = active ? 0 : baseRows.length - ordered.length;
  let visible = ordered;
  let foldedSaved = 0;
  if (!all && !active && ordered.length > 25) {
    const priority = ordered.filter((x) => isPriorityRow(x.thread));
    const regular = ordered.filter((x) => !isPriorityRow(x.thread));
    const keepRegular = 20;
    if (regular.length > keepRegular) {
      foldedSaved = regular.length - keepRegular;
      visible = [...priority, ...regular.slice(0, keepRegular)];
    }
  }
  const lines = [];
  const foldParts = [
    foldedEphemeral > 0 ? `已折叠 ${foldedEphemeral} 个已结束临时会话` : '',
    foldedSaved > 0 ? `已折叠 ${foldedSaved} 个较早历史会话` : '',
  ].filter(Boolean);
  const cwdTag = cwd ? ` [目录: ${cwd}]` : '';
  lines.push(
    active
      ? `Harness Bus 活跃任务: ${running.length} 个运行/排队中${cwdTag}`
      : `Harness Bus 状态: ${running.length} 个运行/排队中 / 共 ${rows.length} 个会话${foldParts.length ? `（${foldParts.join('，')}）` : ''}${cwdTag}`,
  );
  if (!visible.length) {
    lines.push(
      active
        ? '  (当前无运行或排队中的任务)'
        : foldedEphemeral > 0
          ? `  (当前无运行中任务或命名会话；已折叠 ${foldedEphemeral} 个已结束的一次性临时会话，加 --all 查看全部)`
          : '  (当前无活跃或已登记会话)',
    );
    return lines.join('\n');
  }
  const prepared = visible.map(({ ws, thread: t }) => {
    const state = t.busy ? (t.waiting > 0 ? `RUN(+${t.waiting})` : 'RUNNING') : t.waiting > 0 ? `QUEUED(${t.waiting})` : t.alive ? 'IDLE' : 'SAVED';
    const baseName = t.topic || t.id;
    const name = t.dir && t.dir !== '.' ? `${baseName} (${t.dir})` : baseName;
    const rawModel = formatModelTag(t.model, formatEffortTag(t.effort, t.activeEffort)) || '-';
    const fullModel = t.provider?.id
      ? `${rawModel}@${t.provider.id}`
      : t.providerDetached
        ? `需重选(${t.providerDetached.providerId})`
        : rawModel;
    const phase = t.busy
      ? (t.activity?.phase ?? 'running')
      : t.unstable
        ? 'unstable'
        : t.providerDetached
          ? 'reconfig'
          : t.interrupted
            ? 'interrupted'
            : '-';
    const elapsed = t.busy ? formatDuration(t.activity?.elapsedMs) : '-';
    const idle = t.busy ? formatDuration(t.activity?.idleMs) : '-';
    const isoPrefix = t.busy ? formatIsoRunningPrefix(t.isolation) : '';
    const liveDetail = t.activity?.upstreamRetry
      ? `重连(${t.activity.upstreamRetry.count}): ${t.activity.upstreamRetry.message}`
      : t.activity?.openToolSummary || t.activity?.tool || '';
    const rawTool = t.busy
      ? [isoPrefix, liveDetail].filter(Boolean).join(' ') || '-'
      : t.providerDetached
        ? `原渠道 ${t.providerDetached.providerId} 已失效，请重选`
        : t.interrupted
          ? '上次服务重启中断'
          : t.lastError
            ? `ERR: ${String(t.lastError).replace(/\s+/g, ' ').trim()}`
            : formatIsoStateLabel(t.isolation) || '-';
    const tool = full
      ? rawTool
      : t.busy
        ? oneLineClip(rawTool, 56)
        : t.providerDetached
          ? oneLineClip(rawTool, 48)
          : t.lastError
            ? `ERR: ${oneLineClip(t.lastError, 32)}`
            : rawTool;
    return { ws, t, state, name, rawModel, fullModel, phase, elapsed, idle, tool };
  });
  const wsW = full ? Math.max(18, ...prepared.map((r) => displayWidth(r.ws))) : 18;
  const topicW = full ? Math.max(20, ...prepared.map((r) => displayWidth(r.name))) : 20;
  const modelW = full ? Math.max(28, ...prepared.map((r) => displayWidth(r.fullModel))) : 28;
  lines.push('');
  lines.push(
    `${padDisplay('STATE', 12)} ${padDisplay('WORKSPACE', wsW)} ${padDisplay('TOPIC/ID', topicW)} ${padDisplay('CLI', 9)} ${padDisplay('MODEL', modelW)} ${padDisplay('PHASE', 12)} ${padDisplay('ELAPSED', 8)} ${padDisplay('IDLE', 8)} INFO / LAST TOOL`,
  );
  for (const r of prepared) {
    const wsCell = full ? padDisplay(r.ws, wsW) : padDisplayMiddle(r.ws, wsW);
    const topicCell = full ? padDisplay(r.name, topicW) : padDisplayMiddle(r.name, topicW);
    const modelCell = full
      ? padDisplay(r.fullModel, modelW)
      : r.t.provider?.id
        ? padModelColumn(r.rawModel, r.t.provider.id, modelW)
        : padDisplayMiddle(r.fullModel, modelW);
    lines.push(
      `${padDisplay(r.state, 12)} ${wsCell} ${topicCell} ${padDisplay(r.t.type, 9)} ${modelCell} ${padDisplay(r.phase, 12)} ${padDisplay(r.elapsed, 8)} ${padDisplay(r.idle, 8)} ${r.tool}`,
    );
  }
  if (foldedEphemeral > 0 || foldedSaved > 0) {
    lines.push('');
    lines.push(`(${foldParts.join('，')}，加 --all 查看全部，或用 -C <目录> 筛选)`);
  }
  return lines.join('\n');
}

export function formatRunResult(res, { invokeCwd = process.cwd() } = {}) {
  const lines = [];
  const mTag = formatModelTag(res.model ?? res.metrics?.model, res.effort ?? res.metrics?.effort);
  const provSuffix = res.providerId ? `@${res.providerId}` : '';
  const modelPart = mTag ? `${mTag}${provSuffix}` : provSuffix;
  const head = `[${res.cli ?? 'agent'}${modelPart ? ` / ${modelPart}` : ''}${res.topic ? ` / ${res.topic}` : ''}] job=${res.jobId} thread=${res.thread}`;
  if (res.async || res.timedOut) {
    const isQueued = res.state ? res.state === 'queued' : Boolean(res.queued && (res.ahead ?? 0) > 0 && res.async);
    const why = isQueued
      ? res.timedOut
        ? `已超出同步等待时限，任务仍在排队队列中（前方还有 ${res.ahead} 个任务等待完成）`
        : `任务已加入排队队列（前方还有 ${res.ahead} 个任务等待完成）`
      : res.timedOut
        ? '已超出同步等待时限，任务仍在后台继续运行'
        : '任务已在后台异步启动';
    lines.push(`${head} — ${why}`);
    if (res.cliFallbackNotice) lines.push(res.cliFallbackNotice);
    if (res.directWriteNotice) lines.push(res.directWriteNotice);
    if (res.isolation?.mode === 'worktree') {
      const slot = res.isolation.slotPath ? ` (${res.isolation.slotPath})` : '';
      lines.push(`隔离房间: ${formatIsoStateLabel(res.isolation)}${slot}`);
    }
    if (res.tail && !isQueued) {
      lines.push(`当前阶段: ${res.tail.phase ?? 'starting'} | 已用时 ${formatDuration(res.tail.elapsedMs)} | 工具调用 ${res.tail.toolCalls ?? 0} 次`);
      if (res.tail.openToolSummary) lines.push(`进行中工具: ${oneLineClip(res.tail.openToolSummary, 120)}`);
    }
    if (isQueued) {
      const ref = threadCommandRef(res, invokeCwd);
      lines.push(`查看队列: hbus thread queue list ${ref}  |  取消排队: hbus cancel ${res.jobId}`);
    } else {
      lines.push(`后续收结果: hbus wait ${res.jobId}  或查看轨迹: hbus tail ${res.jobId} --mode tools`);
    }
    return lines.join('\n');
  }
  if (res.cancelled && res.neverStarted) return `${head} — 已取消，任务尚未开始执行`;
  const dur = formatDuration(res.metrics?.durationMs ?? res.metrics?.totalMs);
  const tools = res.metrics?.toolCalls ?? 0;
  const ctxPart = res.metrics?.context?.percent != null ? `, 上下文 ${Math.round(res.metrics.context.percent)}%` : '';
  lines.push(`${head} — ${res.cancelled ? '已取消' : '完成'} (${dur}, ${tools} 次工具调用${ctxPart})`);
  if (res.cliFallbackNotice) lines.push(res.cliFallbackNotice);
  if (res.directWriteNotice) lines.push(res.directWriteNotice);
  const isoLine = formatIsoTurnLine(res.isolation, threadCommandRef(res, invokeCwd));
  if (isoLine) lines.push(isoLine);
  if (res.handoffSuggested) {
    lines.push(`建议交接: ${res.handoffSuggested.reason}（可执行: hbus thread handoff ${threadCommandRef(res, invokeCwd)}）`);
  }
  const body = res.reply?.text ?? res.text ?? '';
  if (body) {
    lines.push('');
    lines.push(body);
  }
  if ((res.reply?.omitted ?? 0) > 0 && res.reply?.file) {
    lines.push(`\n(回复已自动头尾裁剪，完整内容保存在: ${res.reply.file})`);
  }
  return lines.join('\n');
}

export function formatFanoutResult(res, { invokeCwd = process.cwd() } = {}) {
  const lines = [];
  const cancelled = (res.results ?? []).filter((r) => r.cancelled).length;
  lines.push(
    `=== 并行扇出汇总 (${formatDuration(res.totalMs)}) — 完成 ${res.succeeded} · 运行中 ${res.running} · 失败 ${res.failed - cancelled}${cancelled ? ` · 已取消 ${cancelled}` : ''} ===`,
  );
  for (const r of res.results ?? []) {
    const mTag = formatModelTag(r.model ?? r.metrics?.model ?? r.target?.model, r.effort ?? r.metrics?.effort ?? r.target?.effort);
    const provId = r.providerId ?? (typeof r.target?.provider === 'string' ? r.target.provider : null);
    const mWithProv = provId ? `${mTag || 'default'}@${provId}` : mTag;
    const tag = [r.cli ?? r.target?.cli ?? 'auto', mWithProv, r.role, r.topic].filter(Boolean).join('/');
    lines.push('');
    if (r.cancelled) {
      lines.push(`--- [${tag}] 已取消${r.jobId ? ` (job=${r.jobId})` : ''} ---`);
      const isoLine = formatIsoTurnLine(r.isolation, threadCommandRef(r, invokeCwd));
      if (isoLine) lines.push(isoLine);
      const partial = r.reply?.text ?? r.text;
      if (partial) lines.push(partial);
      continue;
    }
    if (!r.ok) {
      lines.push(`--- [${tag}] 失败 ---`);
      lines.push(r.error || 'unknown error');
      const hint = r.authHint || authFixHint(r.cli ?? r.target?.cli, r.error, null, { providerId: provId ?? null });
      if (hint && !String(r.error ?? '').includes(hint)) lines.push(hint);
      continue;
    }
    if (r.timedOut || r.async) {
      const isQueued = r.state ? r.state === 'queued' : Boolean(r.queued && (r.ahead ?? 0) > 0 && r.async);
      if (isQueued) {
        const ref = threadCommandRef(r, invokeCwd);
        lines.push(`--- [${tag}] 已加入排队队列 (前方 ${r.ahead} 个, job=${r.jobId}) ---`);
        if (r.isolation?.mode === 'worktree') lines.push(`隔离房间: ${formatIsoStateLabel(r.isolation)}`);
        lines.push(`查看队列: hbus thread queue list ${ref} | 取消排队: hbus cancel ${r.jobId}`);
      } else {
        lines.push(`--- [${tag}] 仍在后台运行 (job=${r.jobId}) ---`);
        if (r.isolation?.mode === 'worktree') lines.push(`隔离房间: ${formatIsoStateLabel(r.isolation)}`);
        lines.push(`查看进度: hbus tail ${r.jobId} --mode tools | 等待完成: hbus wait ${r.jobId}`);
      }
      continue;
    }
    const dur = formatDuration(r.metrics?.durationMs);
    lines.push(`--- [${tag}] 完成 (${dur}, ${r.metrics?.toolCalls ?? 0} 次工具, job=${r.jobId}, thread=${r.thread}) ---`);
    if (r.cliFallbackNotice) lines.push(r.cliFallbackNotice);
    if (r.directWriteNotice) lines.push(r.directWriteNotice);
    const isoLine = formatIsoTurnLine(r.isolation, threadCommandRef(r, invokeCwd));
    if (isoLine) lines.push(isoLine);
    lines.push(r.reply?.text ?? r.text ?? '(无输出)');
  }
  return lines.join('\n');
}

export function formatTail(snap, mode = 'summary', { full = false } = {}) {
  if (!snap) return '未找到对应任务或会话运行记录。';
  const lines = [];
  const keepFullTools = full || mode === 'full';
  const mTag = formatModelTag(snap.model ?? snap.metrics?.model, snap.effort ?? snap.metrics?.effort);
  const mWithProv = snap.providerId ? `${mTag || 'default'}@${snap.providerId}` : mTag;
  const tagParts = [snap.cli, mWithProv, snap.topic].filter(Boolean);
  const tagPrefix = tagParts.length ? `[${tagParts.join(' / ')}] ` : '';
  if (snap.queued) {
    return `${tagPrefix}job=${snap.jobId} thread=${snap.thread} 正在排队，前方还有 ${snap.ahead} 个任务，已等待 ${formatDuration(snap.elapsedMs)}`;
  }
  const state = snap.running ? `运行中(${snap.phase ?? 'busy'})` : `已结束(${snap.outcome ?? snap.metrics?.outcome ?? 'done'})`;
  const charsPart = snap.running && (snap.chars ?? 0) > 0 ? ` 输出=${snap.chars}字` : '';
  lines.push(`${tagPrefix}job=${snap.jobId} thread=${snap.thread} 状态=${state} 用时=${formatDuration(snap.elapsedMs)} 静默=${formatDuration(snap.idleMs)} 工具=${snap.toolCalls ?? 0}次${charsPart}`);
  if (snap.running && snap.upstreamRetry) {
    lines.push(`上游重连中 (第 ${snap.upstreamRetry.count} 次): ${oneLineClip(snap.upstreamRetry.message, 120)}`);
  }
  if (snap.running && (snap.phase === 'thought' || (snap.thinkingChars ?? 0) > 0)) {
    const recent = snap.thinkingRecent60s ?? 0;
    const total = snap.thinkingChars ?? 0;
    const lastAge = snap.lastThoughtMs != null ? `${formatDuration(snap.lastThoughtMs)}前` : null;
    const status =
      recent > 0
        ? `活跃产出（近60s +${recent}字${lastAge ? `，最近${lastAge}` : ''}）`
        : total > 0
          ? `近60s无新增（${lastAge ? `最近${lastAge}` : '较早'}）`
          : '尚未收到思考流（近60s +0字）';
    lines.push(`思考活跃度: 累计 ${total} 字 · ${status}`);
    if (snap.thoughtTail) lines.push(`最近思考末尾: ${oneLineClip(snap.thoughtTail, 120)}`);
  }
  if (snap.openToolSummary) {
    const summary = keepFullTools ? snap.openToolSummary : oneLineClip(snap.openToolSummary, 120);
    lines.push(`进行中工具: ${summary} (已持续 ${formatDuration(snap.openToolMs)})`);
  }
  if (snap.recentTools?.length) {
    lines.push('最近工具轨迹:');
    for (const t of snap.recentTools.slice(-12)) {
      const st = t.status ?? 'ok';
      const rawTitle = t.title || t.kind || t.id;
      const title = keepFullTools ? rawTitle : oneLineClip(rawTitle, 120);
      lines.push(`  - [${st}] ${title}`);
    }
  }
  if (snap.error) lines.push(`错误: ${snap.error}`);
  if (mode !== 'tools') {
    const body = snap.preview || snap.reply?.text || snap.text || '';
    if (body) {
      lines.push('');
      lines.push(body);
    }
  }
  return lines.join('\n');
}

export function formatModels({ cli, catalog, effort = null, providers = [], authHint = null }) {
  const lines = [];
  lines.push(`=== ${cli} 可用模型 ===`);
  const ep = catalog?.endpoint ?? null;
  if (ep?.mode === 'custom') {
    const parts = [];
    if (ep.baseUrl) parts.push(`地址 ${ep.baseUrl}`);
    if (ep.models && Object.keys(ep.models).length) {
      parts.push(`本机别名映射 ${Object.entries(ep.models).map(([k, v]) => `${k}→${v}`).join(', ')}`);
    }
    lines.push(`接入来源: 本机自定义映射 (${parts.join(' | ')})`);
  } else if (ep?.mode === 'official') {
    lines.push('接入来源: 官方默认直连');
  }
  const defaultModel = catalog?.default || catalog?.current || null;
  if (defaultModel) lines.push(`默认模型: ${defaultModel}`);
  const matching = (providers ?? []).filter((p) => {
    if (Array.isArray(p.support)) {
      const entry = p.support.find((s) => s.type === cli);
      if (entry) return Boolean(entry.supported && entry.enabled);
    }
    return Array.isArray(p.types) && p.types.includes(cli);
  });
  const list = catalog?.models ?? [];
  if (!list.length) {
    if (matching.length) {
      lines.push(`原生模型: (未探测到原生自带登录模型；下方已配置 ${matching.length} 个适配第三方渠道，可直接加 --provider 使用)`);
    } else {
      lines.push('原生模型: (未探测到，可加 --refresh 重新探测，或确认该 CLI 已登录)');
      if (authHint) lines.push(`登录指引: ${authHint}`);
    }
  } else {
    lines.push(`原生模型 (${list.length}):`);
    for (const m of list) {
      const def = defaultModel && m.value === defaultModel ? ' [默认]' : '';
      const label = m.name && m.name !== m.value ? ` (${m.name})` : '';
      const desc = m.description ? ` — ${oneLineClip(m.description, 80)}` : '';
      lines.push(`  - ${m.value}${label}${def}${desc}`);
    }
  }
  const eff = effort ?? catalog?.effort ?? null;
  if (eff?.options?.length) {
    const opts = eff.options.map((o) => (o.value === eff.current ? `${o.value}[当前]` : o.value)).join(', ');
    lines.push(`推理强度 (--effort): ${opts}`);
  }
  if (matching.length) {
    lines.push('');
    lines.push(`适配 ${cli} 的第三方渠道 (${matching.length}):`);
    for (const p of matching) {
      lines.push(`  - --provider ${p.id} (${p.name || p.id}): ${(p.models ?? []).join(', ') || '(未配置模型)'}`);
    }
  }
  return lines.join('\n');
}
