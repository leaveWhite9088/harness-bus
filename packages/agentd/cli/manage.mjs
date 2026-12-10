import { basename, extname } from 'node:path';
import { callerMeta, resolveCwd, resolvePromptText, targetSpecOf, withDaemon } from './common.mjs';
import { formatQueue, formatThreadDetail, formatTranscript } from './format.mjs';
import { subHelpText } from './help.mjs';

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
  if (!sub) {
    io.out(subHelpText('thread'));
    return 0;
  }
  if (sub === 'show' || sub === 'get') {
    if (!target) {
      io.err('请指定要查看的会话主题名或 thread key，例如: hbus thread show api-fix');
      return 2;
    }
    const res = await withDaemon((c) => c.call('thread.get', { ...targetSpecOf(target, flags), ...callerMeta() }));
    print(res, formatThreadDetail(res));
    return 0;
  }
  if (sub === 'update' || sub === 'edit' || sub === 'set') {
    if (!target) {
      io.err('请指定要修改的会话主题名或 thread key，例如: hbus thread update api-fix --native');
      return 2;
    }
    const patch = { ...targetSpecOf(target, flags), ...callerMeta() };
    let touched = false;
    if (flags.cli && flags.cli !== true) {
      patch.type = String(flags.cli);
      touched = true;
    }
    if (flags['clear-role'] || flags.role === '') {
      patch.role = null;
      touched = true;
    } else if (flags.role && flags.role !== true) {
      patch.role = String(flags.role);
      touched = true;
    }
    if (flags.native || flags['clear-provider'] || flags.provider === '') {
      patch.provider = null;
      patch.native = true;
      touched = true;
    } else if (flags.provider && flags.provider !== true) {
      patch.provider = String(flags.provider);
      touched = true;
    }
    if (flags['clear-model'] || flags.model === '') {
      patch.model = null;
      touched = true;
    } else if (flags.model && flags.model !== true) {
      patch.model = String(flags.model);
      touched = true;
    }
    if (flags['clear-effort'] || flags.effort === '') {
      patch.effort = null;
      touched = true;
    } else if (flags.effort && flags.effort !== true) {
      patch.effort = String(flags.effort);
      touched = true;
    }
    if (!touched) {
      io.err('未指定任何修改项。可使用 --cli / --provider / --native / --model / --effort / --role 或对应 --clear-* 选项。');
      return 2;
    }
    const res = await withDaemon((c) => c.call('thread.update', patch));
    print(res, `已更新会话配置:\n${formatThreadDetail(res)}`);
    return 0;
  }
  if (sub === 'reset' || sub === 'new') {
    if (!target) {
      io.err('请指定要重置上下文的会话主题名或 thread key。');
      return 2;
    }
    const res = await withDaemon((c) => c.call('thread.new', { ...targetSpecOf(target, flags), ...callerMeta() }));
    print(res, `已重置会话上下文: ${res.thread} (新上下文编号: ${res.sessionId || '将在下次派活时建立'})`);
    return 0;
  }
  if (sub === 'probe') {
    if (!target) {
      io.err('请指定要探活的会话主题名或 thread key。');
      return 2;
    }
    const timeoutMs = flags.timeout ? Number(flags.timeout) * 1000 : undefined;
    const res = await withDaemon((c) =>
      c.call('thread.probe', { ...targetSpecOf(target, flags), ...(timeoutMs ? { timeoutMs } : {}), ...callerMeta() }),
    );
    print(res, `探活完成: ${res?.agent || target}${res?.ok === false ? ` (失败: ${res.error || 'unknown'})` : ' (正常)'}`);
    return res?.ok === false ? 1 : 0;
  }
  if (sub === 'recover') {
    if (!target) {
      io.err('请指定要解除熔断的会话主题名或 thread key，例如: hbus thread recover api-fix');
      return 2;
    }
    const res = await withDaemon((c) => c.call('thread.recover', { ...targetSpecOf(target, flags), ...callerMeta() }));
    print(res, `已恢复会话: ${res?.agent || target}（已清除不稳定熔断状态）`);
    return 0;
  }
  if (sub === 'transcript') {
    if (!target) {
      io.err('请指定要查看对话历史的会话主题名或 thread key，例如: hbus thread transcript api-fix --tail');
      return 2;
    }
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
    const knownSubs = new Set(['list', 'show', 'clear', 'promote']);
    const hasQSub = knownSubs.has(qRest[0]);
    const qSub = hasQSub ? qRest[0] : 'list';
    const explicitTarget = flags.thread || flags.topic || null;
    const qTarget = explicitTarget || (hasQSub ? qRest[1] : qRest[0]);
    if (!qTarget) {
      io.err('请指定要查看或管理排队的会话主题名或 thread key，例如: hbus thread queue list api-fix');
      return 2;
    }
    if (qSub === 'list' || qSub === 'show') {
      const res = await withDaemon((c) => c.call('thread.queue', { ...targetSpecOf(qTarget, flags), ...callerMeta() }));
      print(res, formatQueue(res));
      return 0;
    }
    if (qSub === 'clear') {
      const res = await withDaemon((c) => c.call('thread.queue.clear', { ...targetSpecOf(qTarget, flags), ...callerMeta() }));
      print(res, `已清空会话 ${res.thread} 的排队任务 (共清除 ${res.removed?.cleared ?? 0} 条)。`);
      return 0;
    }
    if (qSub === 'promote') {
      const jobId = (explicitTarget ? qRest[1] : qRest[2]) || flags.job || flags.jobId;
      if (!jobId) {
        io.err('请指定要置顶的排队 jobId，例如: hbus thread queue promote api-fix <jobId>');
        return 2;
      }
      const res = await withDaemon((c) =>
        c.call('thread.promote', { ...targetSpecOf(qTarget, flags), jobId: String(jobId), ...callerMeta() }),
      );
      print(res, res.moved ? `已将任务 ${jobId} 置顶优先执行。` : `未移动任务 ${jobId}（可能不在队列中或已在队首）。`);
      return 0;
    }
  }
  io.err(`未知 thread 子命令: ${sub}。运行 "hbus thread --help" 查看可用子命令。`);
  return 2;
}

async function runRoleCli({ rest, flags, io, print }) {
  const sub = rest[0] || 'list';
  const cwd = resolveCwd(flags);
  if (sub === 'list') {
    const res = await withDaemon((c) => c.call('role.list', { cwd, ...callerMeta() }));
    const lines = res.roles.map((r) => `  - ${r.id.padEnd(12)} ${r.name} [${r.source}] (${r.type || 'auto'}): ${r.role}`);
    print(res, `角色列表 (${res.roles.length}):\n${lines.join('\n')}`);
    return 0;
  }
  if (sub === 'show' || sub === 'get') {
    const id = rest[1] || flags.id;
    if (!id) {
      io.err('请指定要查看的角色 id，例如: hbus role show reviewer');
      return 2;
    }
    const res = await withDaemon((c) => c.call('role.get', { id: String(id), cwd, ...callerMeta() }));
    print(res, `# ${res.name} (${res.id}) [${res.source}]\n${res.role}\n\n${res.prompt}`);
    return 0;
  }
  if (sub === 'add' || sub === 'save' || sub === 'edit') {
    const explicitId = rest[1] || (flags.id && flags.id !== true ? String(flags.id) : '');
    let rawPrompt = flags.prompt && flags.prompt !== true ? String(flags.prompt) : '';
    const hasPipedStdin = !rawPrompt && !flags.file && !flags.stdin && rest.length <= 2 && !process.stdin.isTTY;
    const fromDoc = !rawPrompt && Boolean(flags.file || flags.stdin || hasPipedStdin);
    if (!rawPrompt && (flags.file || flags.stdin || rest.length > 2 || hasPipedStdin)) {
      rawPrompt = await resolvePromptText(rest.slice(2), flags);
    }
    const parsed = fromDoc
      ? parseRoleMarkdown(rawPrompt, { filePath: flags.file && flags.file !== true ? String(flags.file) : null })
      : { id: '', name: '', role: '', dir: '', type: '', model: '', prompt: rawPrompt };

    const id = explicitId || parsed.id;
    if (!id) {
      io.err('请指定角色 id（或传入以英文命名的 --file <角色.md>），例如: hbus role add auditor --file ./auditor.md');
      return 2;
    }
    if (!parsed.prompt.trim()) {
      io.err('请提供角色提示词内容（--file <角色.md>、--prompt <文本> 或 --stdin）。');
      return 2;
    }
    const spec = {
      id: String(id),
      name: flags.name && flags.name !== true ? String(flags.name) : parsed.name || String(id),
      role: flags.role && flags.role !== true ? String(flags.role) : parsed.role,
      dir: flags.dir && flags.dir !== true ? String(flags.dir) : parsed.dir || '.',
      type: flags.cli && flags.cli !== true ? String(flags.cli) : parsed.type,
      model: flags.model && flags.model !== true ? String(flags.model) : parsed.model,
      prompt: parsed.prompt,
      ...callerMeta(),
    };
    const res = await withDaemon((c) => c.call('role.save', spec));
    print(res, `已保存角色模板: ${res.name} (${res.id})`);
    return 0;
  }
  if (sub === 'remove' || sub === 'rm') {
    const id = rest[1] || flags.id;
    if (!id) {
      io.err('请指定要移除的角色 id。');
      return 2;
    }
    const res = await withDaemon((c) => c.call('role.remove', { id: String(id), ...callerMeta() }));
    print(res, `已移除角色: ${id}`);
    return 0;
  }
  io.err(`未知 role 子命令: ${sub}。运行 "hbus role --help" 查看可用子命令。`);
  return 2;
}

export async function runManageCli(ctx) {
  if (ctx.cmd === 'thread') return runThreadCli(ctx);
  if (ctx.cmd === 'role') return runRoleCli(ctx);
  return null;
}
