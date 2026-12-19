import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

const AUTH_HINT_RE = /\b(401|403|unauthorized|unauthenticated|not logged in|login required|auth(?:entication)? (?:failed|required)|invalid api key|missing api key|no api key found|credential|token expired)\b|未登录|认证失败|登录失效|请先登录/i;

function canonDirPath(p) {
  const abs = resolve(String(p));
  let real = abs;
  try {
    real = realpathSync.native(abs);
  } catch {
  }
  const clean = real.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

function sameDirPath(a, b) {
  if (!a || !b) return false;
  return canonDirPath(a) === canonDirPath(b);
}

function quoteRefIfNeeded(ref) {
  if (!ref) return '';
  return /\s/.test(ref) ? `"${ref.replace(/"/g, '\\"')}"` : ref;
}

export function threadCommandRef(res, invokeCwd = process.cwd()) {
  const topic = res?.topic ? String(res.topic) : '';
  const key = res?.thread ? String(res.thread) : '';
  const wsRoot = res?.workspaceRoot || res?.isolation?.workspaceRoot || res?.isolation?.repoRoot || res?.repoRoot || null;
  if (topic && !topic.includes('~') && !topic.startsWith('-') && (!wsRoot || sameDirPath(wsRoot, invokeCwd))) {
    return quoteRefIfNeeded(topic);
  }
  if (key) return quoteRefIfNeeded(key);
  return quoteRefIfNeeded(topic);
}

export function formatLocalTime(iso, style = 'datetime') {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    const raw = String(iso ?? '');
    if (style === 'hms') return raw.slice(11, 19);
    if (style === 'mdhm') return raw.slice(5, 16).replace('T', ' ');
    return raw;
  }
  const pad = (n) => String(n).padStart(2, '0');
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  if (style === 'hms') return hms;
  if (style === 'mdhm') return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}`;
}

function isWideCodePoint(cp) {
  return (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  );
}

const charWidth = (ch) => (isWideCodePoint(ch.codePointAt(0) ?? 0) ? 2 : 1);

export function displayWidth(str) {
  let w = 0;
  for (const ch of String(str ?? '')) w += charWidth(ch);
  return w;
}

export function padDisplay(str, targetWidth) {
  let out = '';
  let w = 0;
  for (const ch of String(str ?? '')) {
    const cw = charWidth(ch);
    if (w + cw > targetWidth) {
      if (targetWidth >= 1 && w < targetWidth) {
        out += '…';
        w += 1;
      } else if (out.length > 0) {
        const last = [...out].pop();
        out = out.slice(0, -last.length) + '…';
        w = w - charWidth(last) + 1;
      }
      break;
    }
    out += ch;
    w += cw;
  }
  return out + ' '.repeat(Math.max(0, targetWidth - w));
}

export function padDisplayMiddle(str, targetWidth) {
  const s = String(str ?? '');
  const total = displayWidth(s);
  if (total <= targetWidth) return s + ' '.repeat(Math.max(0, targetWidth - total));
  if (targetWidth <= 3) return padDisplay(s, targetWidth);
  const chars = [...s];
  const budget = targetWidth - 1;
  const headBudget = budget - Math.max(4, Math.min(8, Math.floor(budget * 0.42)));
  let head = '';
  let hw = 0;
  for (const ch of chars) {
    const cw = charWidth(ch);
    if (hw + cw > headBudget) break;
    head += ch;
    hw += cw;
  }
  const tailChars = [];
  let tw = 0;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const cw = charWidth(chars[i]);
    if (tw + cw > budget - hw) break;
    tailChars.unshift(chars[i]);
    tw += cw;
  }
  return `${head}…${tailChars.join('')}${' '.repeat(Math.max(0, targetWidth - (hw + 1 + tw)))}`;
}

function oneLineClip(str, max = 120) {
  const flat = String(str ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  if (flat.length <= max) return flat;
  return `${flat.slice(0, Math.max(1, max - 1))}…`;
}

function formatEffortTag(requested, active) {
  const clean = (v) => {
    const s = String(v ?? '').trim();
    return s && s !== 'default' ? s : '';
  };
  const req = clean(requested);
  const act = clean(active);
  if (req && act && req !== act) return `${req}→${act}`;
  return act || req || '';
}

function formatModelTag(model, effort) {
  const m = model ? String(model).trim() : '';
  const rawE = effort ? String(effort).trim() : '';
  const e = rawE && rawE !== 'default' ? rawE : '';
  if (m && e) return `${m}(${e})`;
  if (m) return m;
  if (e) return `(${e})`;
  return '';
}

function padModelColumn(rawModel, providerId, targetWidth) {
  const full = providerId ? `${rawModel}@${providerId}` : rawModel;
  if (!providerId || displayWidth(full) <= targetWidth) {
    return padDisplayMiddle(full, targetWidth);
  }
  // Keep `@` visible and preserve the full model name before clipping the provider suffix.
  const minProv = Math.min(displayWidth(providerId), Math.max(6, Math.floor(targetWidth * 0.28)));
  const modelBudget = Math.max(4, targetWidth - 1 - minProv);
  const mPart = padDisplayMiddle(rawModel, modelBudget).trimEnd();
  const pPart = padDisplay(providerId, Math.max(1, targetWidth - 1 - displayWidth(mPart))).trimEnd();
  const combined = `${mPart}@${pPart}`;
  return combined + ' '.repeat(Math.max(0, targetWidth - displayWidth(combined)));
}

function formatIsoRunningPrefix(iso) {
  if (!iso || iso.mode !== 'worktree') return '';
  return iso.ports ? `[隔离 :${iso.ports.start}-${iso.ports.end}]` : '[隔离]';
}

export function formatDuration(ms) {
  if (ms === null || ms === undefined || ms === '') return '-';
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '-';
  if (Math.round(n) < 1000) return `${Math.round(n)}ms`;
  const s = n / 1000;
  if (s < 59.95) return `${s.toFixed(1)}s`;
  const totalSec = Math.round(s);
  if (totalSec < 3600) {
    const m = Math.floor(totalSec / 60);
    const rem = totalSec % 60;
    return `${m}m${rem}s`;
  }
  const totalMin = Math.round(totalSec / 60);
  const h = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${h}h${remMin}m` : `${h}h`;
}

export function authFixHint(cli, errMessage, hintMap = null, { providerId = null } = {}) {
  const msg = String(errMessage ?? '');
  if (msg.includes('登录提示（') || msg.includes('渠道鉴权提示（')) return null;
  if (!AUTH_HINT_RE.test(msg)) return null;
  const target = cli || '该工具';
  if (providerId) {
    return `渠道鉴权提示（${target} / 渠道 ${providerId}）：当前任务走的是第三方渠道 "${providerId}"，与 ${target} 官方登录无关；请检查该渠道的 API Key、端点地址、模型权限或额度（可运行 "hbus provider test ${providerId}" 排查）。`;
  }
  const specific = cli && hintMap ? hintMap[cli] : null;
  if (specific) return `登录提示（${target}）：当前任务走的是原生自带登录。${specific}`;
  return `提示：${target} 当前走的是原生自带登录，可能尚未登录或凭证已失效。请在终端运行对应官方登录命令完成授权，或运行 "hbus ui" / "hbus provider add" 配置第三方兼容渠道。`;
}

export function formatCliStatusLines(cliStatus, clis = [], { emptyReady = '(暂无)', withBrokenHints = false, emptyFallback = '(无)' } = {}) {
  if (!Array.isArray(cliStatus) || !cliStatus.length) {
    return [`原生工具: ${clis.length ? clis.join(', ') : emptyFallback}`];
  }
  const installed = cliStatus.filter((c) => c.installed).map((c) => c.type);
  const broken = cliStatus.filter((c) => !c.installed && c.broken);
  const missing = cliStatus.filter((c) => !c.installed && !c.broken).map((c) => c.type);
  const lines = [
    installed.length
      ? `已安装工具 (${installed.length}): ${installed.join(', ')}（登录与渠道可用性请以 "hbus auth" 或已配置渠道为准）`
      : `已安装工具 (0): ${emptyReady}`,
  ];
  if (broken.length) {
    lines.push(`安装不完整工具 (${broken.length}): ${broken.map((c) => c.type).join(', ')}`);
    if (withBrokenHints) {
      for (const c of broken) if (c.brokenHint) lines.push(`  ✗ ${c.type}: ${c.brokenHint}`);
    }
  }
  if (missing.length) lines.push(`未安装工具 (${missing.length}): ${missing.join(', ')}`);
  return lines;
}

function formatFileBytes(bytes) {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KiB`;
  return `${Math.round(n)} B`;
}

function formatSkippedLargeFileLines(skippedLargeFiles, slotPath = null, ref = '') {
  const skipped = Array.isArray(skippedLargeFiles) ? skippedLargeFiles : [];
  if (!skipped.length) return [];
  const lines = [
    `已跳过未纳入快照的大文件 (超过 5 MiB，共 ${skipped.length} 个):`,
    ...skipped.map((f) => `  ! ${f.path}  (${formatFileBytes(f.bytes)})`),
  ];
  const where = slotPath ? `隔离房间目录（${slotPath}）` : '隔离房间目录';
  const discardCmd = ref ? `hbus thread discard ${ref}` : 'hbus thread discard <topic|key>';
  lines.push(`提示: 以上新文件未纳入 Git 快照，保留在${where}中；如需保留请先手动取出，再执行 "${discardCmd}" 清理房间。`);
  return lines;
}

function formatIsoStateLabel(iso) {
  if (!iso || iso.mode !== 'worktree') return '';
  const portTag = iso.ports ? ` :${iso.ports.start}-${iso.ports.end}` : '';
  if (iso.state === 'conflicted') return `隔离·冲突(${iso.conflicts?.length ?? 0})${portTag}`;
  if (iso.state === 'pending_review') {
    const n = iso.lastDiff?.changedFiles ?? 0;
    const skippedCount = iso.lastDiff?.skippedLargeFiles?.length ?? 0;
    const detail =
      n > 0
        ? `${n}文件${skippedCount > 0 ? `+${skippedCount}大文件` : ''}`
        : skippedCount > 0
          ? `${skippedCount}大文件未入快照`
          : '无改动';
    return `隔离·待验收(${detail})${portTag}`;
  }
  if (iso.state === 'active') return `隔离·施工中${portTag}`;
  return '隔离·待重铺';
}

export function formatIsoTurnLine(iso, target = null) {
  if (!iso || iso.mode !== 'worktree') return '';
  if (iso.autoCleaned) {
    return '隔离房间: 本轮失败且净改动为空，已自动静默拆除';
  }
  const d = iso.diff ?? iso.lastDiff ?? null;
  if (!d) return `隔离房间: ${formatIsoStateLabel(iso)}`;
  const ref = target ? ` ${target}` : '';
  const dep = iso.dependencyNotice ? ` | ${iso.dependencyNotice}` : '';
  const firstWarn = Array.isArray(iso.warnings) && iso.warnings.length ? `\n  提示: ${iso.warnings[0]}` : '';
  const skippedCount = d.skippedLargeFiles?.length ?? 0;
  if (!d.hasChanges) {
    if (skippedCount > 0) {
      return `隔离房间（尚未合入主目录）: 净改动为空，但有 ${skippedCount} 个超过 5 MiB 的新文件未纳入快照（查看: hbus thread diff${ref} / 放弃: hbus thread discard${ref}）${dep}${firstWarn}`;
    }
    return `隔离房间: 净改动为空（未改动文件）（拆除空闲房间: hbus thread discard${ref}）${dep}${firstWarn}`;
  }
  const skippedPart = skippedCount > 0 ? `，另有 ${skippedCount} 个大文件未纳入快照` : '';
  const summary = `净改动 ${d.changedFiles} 个文件 (+${d.addedLines}/-${d.deletedLines})${skippedPart}`;
  return `隔离房间（尚未合入主目录）: ${summary}（查看: hbus thread diff${ref} / 收编: hbus thread absorb${ref} / 放弃: hbus thread discard${ref}）${dep}${firstWarn}`;
}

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

export function formatPs({ workspaces = [], daemonRunning = true } = {}, { all = false, active = false, full = false } = {}) {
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
  const ordered = rows
    .filter((x) => all || active || !isFinishedEphemeral(x.thread))
    .sort(
      (a, b) =>
        rankOf(a.thread) - rankOf(b.thread) ||
        String(b.thread.lastActiveAt ?? '').localeCompare(String(a.thread.lastActiveAt ?? '')),
    );
  const foldedEphemeral = rows.length - ordered.length;
  let visible = ordered;
  let foldedSaved = 0;
  if (!all && !active && ordered.length > 25) {
    const priority = ordered.filter((x) => isPriorityRow(x.thread));
    const regular = ordered.filter((x) => !isPriorityRow(x.thread));
    const keepRegular = Math.max(0, 20);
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
  lines.push(
    active
      ? `Harness Bus 活跃任务: ${running.length} 个运行/排队中`
      : `Harness Bus 状态: ${running.length} 个运行/排队中 / 共 ${rows.length} 个会话${foldParts.length ? `（${foldParts.join('，')}）` : ''}`,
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
    if (res.tail) {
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
  const dur = formatDuration(res.metrics?.durationMs ?? res.metrics?.totalMs);
  const tools = res.metrics?.toolCalls ?? 0;
  const ctxPart = res.metrics?.context?.percent != null ? `, 上下文 ${Math.round(res.metrics.context.percent)}%` : '';
  lines.push(`${head} — 完成 (${dur}, ${tools} 次工具调用${ctxPart})`);
  if (res.cliFallbackNotice) lines.push(res.cliFallbackNotice);
  if (res.directWriteNotice) lines.push(res.directWriteNotice);
  const isoLine = formatIsoTurnLine(res.isolation, threadCommandRef(res, invokeCwd));
  if (isoLine) lines.push(isoLine);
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
  lines.push(
    `=== 并行扇出汇总 (${formatDuration(res.totalMs)}) — 完成 ${res.succeeded} · 运行中 ${res.running} · 失败 ${res.failed} ===`,
  );
  for (const r of res.results ?? []) {
    const mTag = formatModelTag(r.model ?? r.metrics?.model ?? r.target?.model, r.effort ?? r.metrics?.effort ?? r.target?.effort);
    const provId = r.providerId ?? (typeof r.target?.provider === 'string' ? r.target.provider : null);
    const mWithProv = provId ? `${mTag || 'default'}@${provId}` : mTag;
    const tag = [r.cli ?? r.target?.cli ?? 'auto', mWithProv, r.role, r.topic].filter(Boolean).join('/');
    lines.push('');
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
  if (t.lastError) lines.push(`最近错误: ${t.lastError}`);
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
