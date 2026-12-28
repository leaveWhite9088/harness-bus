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

export function oneLineClip(str, max = 120) {
  const flat = String(str ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  if (flat.length <= max) return flat;
  return `${flat.slice(0, Math.max(1, max - 1))}…`;
}

export function formatEffortTag(requested, active) {
  const clean = (v) => {
    const s = String(v ?? '').trim();
    return s && s !== 'default' ? s : '';
  };
  const req = clean(requested);
  const act = clean(active);
  if (req && act && req !== act) return `${req}→${act}`;
  return act || req || '';
}

export function formatModelTag(model, effort) {
  const m = model ? String(model).trim() : '';
  const rawE = effort ? String(effort).trim() : '';
  const e = rawE && rawE !== 'default' ? rawE : '';
  if (m && e) return `${m}(${e})`;
  if (m) return m;
  if (e) return `(${e})`;
  return '';
}

export function padModelColumn(rawModel, providerId, targetWidth) {
  const full = providerId ? `${rawModel}@${providerId}` : rawModel;
  if (!providerId || displayWidth(full) <= targetWidth) {
    return padDisplayMiddle(full, targetWidth);
  }
  const minProv = Math.min(displayWidth(providerId), Math.max(6, Math.floor(targetWidth * 0.28)));
  const modelBudget = Math.max(4, targetWidth - 1 - minProv);
  const mPart = padDisplayMiddle(rawModel, modelBudget).trimEnd();
  const pPart = padDisplay(providerId, Math.max(1, targetWidth - 1 - displayWidth(mPart))).trimEnd();
  const combined = `${mPart}@${pPart}`;
  return combined + ' '.repeat(Math.max(0, targetWidth - displayWidth(combined)));
}

export function formatIsoRunningPrefix(iso) {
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
  const builtin = cliStatus.filter((c) => !c.custom);
  const custom = cliStatus.filter((c) => c.custom);
  const installed = builtin.filter((c) => c.installed).map((c) => c.type);
  const broken = builtin.filter((c) => !c.installed && c.broken);
  const missing = builtin.filter((c) => !c.installed && !c.broken).map((c) => c.type);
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
  if (custom.length) {
    lines.push(
      `自定义外部工具 (${custom.length}): ${custom.map((c) => `${c.type}${c.installed ? '' : ' [命令未找到]'}`).join(', ')}`,
    );
  }
  return lines;
}

function formatFileBytes(bytes) {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KiB`;
  return `${Math.round(n)} B`;
}

export function formatSkippedLargeFileLines(skippedLargeFiles, slotPath = null, ref = '') {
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

export function formatIsoStateLabel(iso) {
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

function formatIsoChangedFilesLine(files) {
  if (!Array.isArray(files) || !files.length) return '';
  const limit = 8;
  const shown = files.slice(0, limit).map((f) => {
    const st = f?.status || 'M';
    const path = f?.oldPath && st === 'R' ? `${f.oldPath}->${f.path}` : (f?.path ?? '');
    const delta =
      Number.isFinite(f?.added) && Number.isFinite(f?.deleted) ? ` (+${f.added}/-${f.deleted})` : '';
    return `${st} ${path}${delta}`;
  });
  const more = files.length > limit ? ` 等共 ${files.length} 个` : '';
  return `\n  改动文件: ${shown.join(', ')}${more}`;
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
  const filesLine = formatIsoChangedFilesLine(d.files);
  return `隔离房间（待主控验收后自动收编）: ${summary}（验收: hbus thread diff${ref} → 通过后收编并拆房: hbus thread absorb${ref} / 放弃: hbus thread discard${ref}）${dep}${filesLine}${firstWarn}`;
}
