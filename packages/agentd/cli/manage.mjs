import { existsSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import { callerMeta, resolveCwd, resolvePromptText, strVal, targetSpecOf, withDaemon } from './common.mjs';
import { formatIsolationConfig, formatQueue, formatThreadAbsorb, formatThreadDetail, formatThreadDiff, formatTranscript } from './format.mjs';
import { subHelpText } from './help.mjs';

const COMMON_BARE_DEP_DIRS = new Set(['node_modules', '.venv', 'venv', 'vendor', 'target', '.pnpm-store', '.yarn', 'bower_components']);

export function parseSymlinkDirsFlag(raw, cwd, { platform = process.platform } = {}) {
  const out = [];
  for (const chunk of String(raw ?? '').split(',')) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    if (!/\s/.test(trimmed)) {
      out.push(trimmed);
      continue;
    }
    if (cwd && existsSync(resolve(cwd, trimmed))) {
      out.push(trimmed);
      continue;
    }
    const parent = dirname(trimmed);
    if (cwd && parent !== '.' && parent !== trimmed && /\s/.test(parent) && existsSync(resolve(cwd, parent))) {
      out.push(trimmed);
      continue;
    }
    const parts = trimmed.split(/\s+/).filter(Boolean);
    const looksLikeDepToken = (p) =>
      Boolean((cwd && existsSync(resolve(cwd, p))) || p.includes('/') || p.includes('\\') || COMMON_BARE_DEP_DIRS.has(p.toLowerCase()));
    const splitLooksValid =
      parts.length > 1 &&
      ((cwd && parts.every((p) => existsSync(resolve(cwd, p)))) || (platform === 'win32' && parts.every(looksLikeDepToken)));
    if (splitLooksValid) out.push(...parts);
    else out.push(trimmed);
  }
  return [...new Set(out)];
}

const ROLE_FM_KEYS = new Set(['id', 'name', 'role', 'description', 'dir', 'type', 'cli', 'model']);

function unquoteScalar(raw) {
  const s = String(raw ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function slugifyRoleId(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|-+$/g, '')
    .slice(0, 40);
}

export function parseRoleMarkdown(raw, { filePath = null } = {}) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const meta = {};
  let body = text.trim();
  const fm = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/.exec(text);
  if (fm) {
    for (const line of fm[1].split('\n')) {
      const at = line.indexOf(':');
      if (at < 0) continue;
      const key = line.slice(0, at).trim().toLowerCase();
      if (!ROLE_FM_KEYS.has(key)) continue;
      const val = unquoteScalar(line.slice(at + 1));
      if (val) meta[key] = val;
    }
    body = fm[2].trim();
  }
  let headingName = '';
  if (!meta.name) {
    const h = /^#\s+(.+)$/m.exec(body);
    if (h) headingName = h[1].trim();
  }
  const stemId = filePath ? slugifyRoleId(basename(String(filePath), extname(String(filePath)))) : '';
  return {
    id: meta.id ? slugifyRoleId(meta.id) : stemId,
    name: meta.name || headingName || '',
    role: meta.role || meta.description || '',
    dir: meta.dir || '',
    type: meta.type || meta.cli || '',
    model: meta.model || '',
    prompt: body,
  };
}

async function runThreadCli({ rest, flags, io, print }) {
  const sub = rest[0] || '';
  const target = rest[1] || flags.thread || flags.topic;
  const fail = (msg) => {
    io.err(msg);
    return 2;
  };
  if (!sub) {
    io.out(subHelpText('thread'));
    return 0;
  }
  if (sub === 'show' || sub === 'get') {
    if (!target) return fail('请指定要查看的会话主题名或 thread key，例如: hbus thread show api-fix');
    const res = await withDaemon((c) => c.call('thread.get', { ...targetSpecOf(target, flags), ...callerMeta() }));
    print(res, formatThreadDetail(res));
    return 0;
  }
  if (sub === 'update' || sub === 'edit' || sub === 'set') {
    if (!target) return fail('请指定要修改的会话主题名或 thread key，例如: hbus thread update api-fix --native');
    const patch = { ...targetSpecOf(target, flags), ...callerMeta() };
    let touched = false;
    const setField = (key, clear, val) => {
      if (clear || val === '') {
        patch[key] = null;
        touched = true;
      } else if (strVal(val)) {
        patch[key] = String(val);
        touched = true;
      }
    };
    if (strVal(flags.cli)) {
      patch.type = String(flags.cli);
      touched = true;
    }
    setField('role', flags['clear-role'], flags.role);
    if (flags.native || flags['clear-provider'] || flags.provider === '') {
      patch.provider = null;
      patch.native = true;
      touched = true;
    } else if (strVal(flags.provider)) {
      patch.provider = String(flags.provider);
      touched = true;
    }
    setField('model', flags['clear-model'], flags.model);
    setField('effort', flags['clear-effort'], flags.effort);
    if (!touched) return fail('未指定任何修改项。可使用 --cli / --provider / --native / --model / --effort / --role 或对应 --clear-* 选项。');
    const res = await withDaemon((c) => c.call('thread.update', patch));
    print(res, `已更新会话配置:\n${formatThreadDetail(res)}`);
    return 0;
  }
  if (sub === 'reset' || sub === 'new') {
    if (!target) return fail('请指定要重置上下文的会话主题名或 thread key。');
    const res = await withDaemon((c) => c.call('thread.new', { ...targetSpecOf(target, flags), ...callerMeta() }));
    print(res, `已重置会话上下文: ${res.thread} (新上下文编号: ${res.sessionId || '将在下次派活时建立'})`);
    return 0;
  }
  if (sub === 'probe') {
    if (!target) return fail('请指定要探活的会话主题名或 thread key。');
    const timeoutMs = flags.timeout ? Number(flags.timeout) * 1000 : undefined;
    const res = await withDaemon((c) =>
      c.call('thread.probe', { ...targetSpecOf(target, flags), ...(timeoutMs ? { timeoutMs } : {}), ...callerMeta() }),
    );
    print(res, `探活完成: ${res?.agent || target}${res?.ok === false ? ` (失败: ${res.error || 'unknown'})` : ' (正常)'}`);
    return res?.ok === false ? 1 : 0;
  }
  if (sub === 'recover') {
    if (!target) return fail('请指定要解除熔断的会话主题名或 thread key，例如: hbus thread recover api-fix');
    const res = await withDaemon((c) => c.call('thread.recover', { ...targetSpecOf(target, flags), ...callerMeta() }));
    print(res, `已恢复会话: ${res?.agent || target}（已清除不稳定熔断状态）`);
    return 0;
  }
  if (sub === 'diff') {
    if (!target) return fail('请指定要查看隔离净改动的会话主题名或 thread key，例如: hbus thread diff api-fix');
    const res = await withDaemon((c) =>
      c.call('thread.diff', {
        ...targetSpecOf(target, flags),
        ...(flags.full ? { maxDiffChars: 64_000 } : {}),
        ...callerMeta(),
      }),
    );
    print(res, formatThreadDiff(res, { isFull: Boolean(flags.full) }));
    return 0;
  }
  if (sub === 'absorb') {
    if (!target) return fail('请指定要收编隔离改动的会话主题名或 thread key，例如: hbus thread absorb api-fix');
    const res = await withDaemon((c) => c.call('thread.absorb', { ...targetSpecOf(target, flags), ...callerMeta() }));
    print(res, formatThreadAbsorb(res));
    return res?.conflicted ? 1 : 0;
  }
  if (sub === 'discard') {
    if (!target) return fail('请指定要放弃隔离房间的会话主题名或 thread key，例如: hbus thread discard api-fix');
    const res = await withDaemon((c) =>
      c.call('thread.discard', { ...targetSpecOf(target, flags), ...(flags.force ? { force: true } : {}), ...callerMeta() }),
    );
    print(res, `已放弃并拆除隔离房间: ${res.topic || res.thread}（主目录未受影响；下次唤醒同会话将按最新主目录代码自动原地重建）`);
    return 0;
  }
  if (sub === 'isolation') {
    const action = rest[1] || 'show';
    if (!['show', 'get', 'set', 'reset'].includes(action)) {
      return fail(`未知 thread isolation 操作: ${action}（支持 show / set / reset）`);
    }
    const cwd = resolveCwd(flags);
    if (action === 'reset' || flags.reset) {
      const res = await withDaemon((c) => c.call('thread.isolation', { cwd, reset: true, ...callerMeta() }));
      print(res, `已重置当前工作区私有隔离配置:\n${formatIsolationConfig(res)}`);
      return 0;
    }
    const patch = { cwd, ...callerMeta() };
    let hasPatch = false;
    if (flags['clear-symlink-dirs']) {
      patch.symlinkDirs = [];
      hasPatch = true;
    } else if (strVal(flags['symlink-dirs'])) {
      patch.symlinkDirs = parseSymlinkDirsFlag(flags['symlink-dirs'], cwd);
      hasPatch = true;
    }
    if (flags['clear-setup']) {
      patch.setup = null;
      hasPatch = true;
    } else if (strVal(flags.setup)) {
      patch.setup = String(flags.setup);
      hasPatch = true;
    }
    if (flags['clear-cleanup']) {
      patch.cleanup = null;
      hasPatch = true;
    } else if (strVal(flags.cleanup)) {
      patch.cleanup = String(flags.cleanup);
      hasPatch = true;
    }
    const parseStrictInt = (raw, flag) => {
      const text = String(raw ?? '').trim();
      if (!/^\d+$/.test(text)) {
        return { ok: false, error: `参数 ${flag} 必须为正整数（收到 "${raw}"）` };
      }
      return { ok: true, value: Number(text) };
    };
    if (flags['hook-timeout'] !== undefined) {
      const p = parseStrictInt(flags['hook-timeout'], '--hook-timeout');
      if (!p.ok) return fail(p.error);
      patch.hookTimeoutSec = p.value;
      hasPatch = true;
    }
    if (flags['cooldown-hours'] !== undefined) {
      const p = parseStrictInt(flags['cooldown-hours'], '--cooldown-hours');
      if (!p.ok) return fail(p.error);
      patch.cooldownHours = p.value;
      hasPatch = true;
    }
    if (flags['ttl-days'] !== undefined) {
      const p = parseStrictInt(flags['ttl-days'], '--ttl-days');
      if (!p.ok) return fail(p.error);
      patch.ttlDays = p.value;
      hasPatch = true;
    }
    if (action === 'set' && !hasPatch) {
      return fail('未指定任何隔离配置项。可用 --symlink-dirs / --setup / --cleanup / --hook-timeout / --cooldown-hours / --ttl-days 或对应 --clear-* 选项。');
    }
    if (hasPatch) patch.set = true;
    const res = await withDaemon((c) => c.call('thread.isolation', patch));
    const missingLinks =
      hasPatch && res?.workspaceRoot && Array.isArray(res?.config?.symlinkDirs)
        ? res.config.symlinkDirs.filter((d) => !existsSync(resolve(res.workspaceRoot, d)))
        : [];
    const missingNote = missingLinks.length
      ? `\n提示: 以下快捷链接目录当前在主目录中尚未存在（建房时将自动跳过）: ${missingLinks.join(', ')}`
      : '';
    print(res, `${hasPatch ? `已保存当前工作区私有隔离配置:\n${formatIsolationConfig(res)}` : formatIsolationConfig(res)}${missingNote}`);
    return 0;
  }
  if (sub === 'transcript') {
    if (!target) return fail('请指定要查看对话历史的会话主题名或 thread key，例如: hbus thread transcript api-fix --tail');
    const limit = flags.limit || flags.n ? Number(flags.limit || flags.n) : 50;
    const afterSeq = flags.after !== undefined ? Number(flags.after) : undefined;
    const res = await withDaemon((c) =>
      c.call('thread.transcript', {
        ...targetSpecOf(target, flags),
        ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
        ...(flags.tail ? { tail: true } : {}),
        ...(Number.isFinite(afterSeq) ? { afterSeq } : {}),
        ...callerMeta(),
      }),
    );
    print(res, formatTranscript(res, String(target)));
    return 0;
  }
  if (sub === 'queue') {
    const qRest = rest.slice(1);
    const hasQSub = ['list', 'show', 'clear', 'promote'].includes(qRest[0]);
    const qSub = hasQSub ? qRest[0] : 'list';
    const explicitTarget = flags.thread || flags.topic || null;
    const qTarget = explicitTarget || (hasQSub ? qRest[1] : qRest[0]);
    if (!qTarget) return fail('请指定要查看或管理排队的会话主题名或 thread key，例如: hbus thread queue list api-fix');
    const base = { ...targetSpecOf(qTarget, flags), ...callerMeta() };
    if (qSub === 'list' || qSub === 'show') {
      const res = await withDaemon((c) => c.call('thread.queue', base));
      print(res, formatQueue(res));
      return 0;
    }
    if (qSub === 'clear') {
      const res = await withDaemon((c) => c.call('thread.queue.clear', base));
      print(res, `已清空会话 ${res.thread} 的排队任务 (共清除 ${res.removed?.cleared ?? 0} 条)。`);
      return 0;
    }
    if (qSub === 'promote') {
      const jobId = (explicitTarget ? qRest[1] : qRest[2]) || flags.job || flags.jobId;
      if (!jobId) return fail('请指定要置顶的排队 jobId，例如: hbus thread queue promote api-fix <jobId>');
      const res = await withDaemon((c) => c.call('thread.promote', { ...base, jobId: String(jobId) }));
      print(res, res.moved ? `已将任务 ${jobId} 置顶优先执行。` : `未移动任务 ${jobId}（可能不在队列中或已在队首）。`);
      return 0;
    }
  }
  return fail(`未知 thread 子命令: ${sub}。运行 "hbus thread --help" 查看可用子命令。`);
}

async function runRoleCli({ rest, flags, io, print }) {
  const sub = rest[0] || 'list';
  const cwd = resolveCwd(flags);
  const fail = (msg) => {
    io.err(msg);
    return 2;
  };
  if (sub === 'list') {
    const res = await withDaemon((c) => c.call('role.list', { cwd, ...callerMeta() }));
    const lines = res.roles.map((r) => `  - ${r.id.padEnd(12)} ${r.name} [${r.source}] (${r.type || 'auto'}): ${r.role}`);
    print(res, `角色列表 (${res.roles.length}):\n${lines.join('\n')}`);
    return 0;
  }
  if (sub === 'show' || sub === 'get') {
    const id = rest[1] || flags.id;
    if (!id) return fail('请指定要查看的角色 id，例如: hbus role show reviewer');
    const res = await withDaemon((c) => c.call('role.get', { id: String(id), cwd, ...callerMeta() }));
    print(res, `# ${res.name} (${res.id}) [${res.source}]\n${res.role}\n\n${res.prompt}`);
    return 0;
  }
  if (sub === 'add' || sub === 'save' || sub === 'edit') {
    const explicitId = rest[1] || strVal(flags.id);
    let rawPrompt = strVal(flags.prompt);
    const hasPipedStdin = !rawPrompt && !flags.file && !flags.stdin && rest.length <= 2 && !process.stdin.isTTY;
    const fromDoc = !rawPrompt && Boolean(flags.file || flags.stdin || hasPipedStdin);
    if (!rawPrompt && (flags.file || flags.stdin || rest.length > 2 || hasPipedStdin)) {
      rawPrompt = await resolvePromptText(rest.slice(2), flags);
    }
    const parsed = fromDoc
      ? parseRoleMarkdown(rawPrompt, { filePath: strVal(flags.file) || null })
      : { id: '', name: '', role: '', dir: '', type: '', model: '', prompt: rawPrompt };

    const id = explicitId || parsed.id;
    if (!id) return fail('请指定角色 id（或传入以英文命名的 --file <角色.md>），例如: hbus role add auditor --file ./auditor.md');
    if (!parsed.prompt.trim()) return fail('请提供角色提示词内容（--file <角色.md>、--prompt <文本> 或 --stdin）。');
    const res = await withDaemon((c) =>
      c.call('role.save', {
        id: String(id),
        name: strVal(flags.name) || parsed.name || String(id),
        role: strVal(flags.role) || parsed.role,
        dir: strVal(flags.dir) || parsed.dir || '.',
        type: strVal(flags.cli) || parsed.type,
        model: strVal(flags.model) || parsed.model,
        prompt: parsed.prompt,
        ...callerMeta(),
      }),
    );
    print(res, `已保存角色模板: ${res.name} (${res.id})`);
    return 0;
  }
  if (sub === 'remove' || sub === 'rm') {
    const id = rest[1] || flags.id;
    if (!id) return fail('请指定要移除的角色 id。');
    const res = await withDaemon((c) => c.call('role.remove', { id: String(id), ...callerMeta() }));
    print(res, `已移除角色: ${id}`);
    return 0;
  }
  return fail(`未知 role 子命令: ${sub}。运行 "hbus role --help" 查看可用子命令。`);
}

export async function runManageCli(ctx) {
  if (ctx.cmd === 'thread') return runThreadCli(ctx);
  if (ctx.cmd === 'role') return runRoleCli(ctx);
  return null;
}
