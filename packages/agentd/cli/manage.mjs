import { existsSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { COMMAND_SPECS, callerMeta, findDisallowedSubFlags, parseNumberFlag, resolveCwd, resolvePromptText, strVal, targetSpecOf, withDaemon } from './common.mjs';
import { formatIsolationConfig, formatQueue, formatThreadAbsorb, formatThreadDetail, formatThreadDiff, formatThreadHandoff, formatTranscript } from './format.mjs';
import { subHelpText } from './help.mjs';

const ROLE_FM_KEYS = new Set(['id', 'name', 'role', 'description', 'cautions', 'dir', 'type', 'cli', 'model', 'isolate']);

const ISOLATION_SET_FLAGS = [
  'symlink-dirs',
  'clear-symlink-dirs',
  'setup',
  'clear-setup',
  'cleanup',
  'clear-cleanup',
  'hook-timeout',
  'cooldown-hours',
  'ttl-days',
];
const ISOLATION_WRITE_FLAGS = ['reset', ...ISOLATION_SET_FLAGS];

const THREAD_SUB_FLAGS = {
  show: new Set(['cwd', 'thread', 'topic']),
  get: new Set(['cwd', 'thread', 'topic']),
  update: new Set(['cwd', 'thread', 'topic', 'title', 'clear-title', 'cli', 'role', 'clear-role', 'provider', 'native', 'clear-provider', 'model', 'clear-model', 'effort', 'clear-effort']),
  edit: new Set(['cwd', 'thread', 'topic', 'title', 'clear-title', 'cli', 'role', 'clear-role', 'provider', 'native', 'clear-provider', 'model', 'clear-model', 'effort', 'clear-effort']),
  set: new Set(['cwd', 'thread', 'topic', 'title', 'clear-title', 'cli', 'role', 'clear-role', 'provider', 'native', 'clear-provider', 'model', 'clear-model', 'effort', 'clear-effort']),
  reset: new Set(['cwd', 'thread', 'topic']),
  new: new Set(['cwd', 'thread', 'topic']),
  handoff: new Set(['cwd', 'thread', 'topic', 'mode', 'reason', 'cli', 'role', 'clear-role', 'provider', 'native', 'clear-provider', 'model', 'clear-model', 'effort', 'clear-effort', 'timeout']),
  probe: new Set(['cwd', 'thread', 'topic', 'timeout']),
  recover: new Set(['cwd', 'thread', 'topic']),
  diff: new Set(['cwd', 'thread', 'topic', 'full']),
  absorb: new Set(['cwd', 'thread', 'topic']),
  discard: new Set(['cwd', 'thread', 'topic', 'force']),
  remove: new Set(['cwd', 'thread', 'topic', 'job', 'jobId', 'force']),
  isolation: new Set(['cwd', ...ISOLATION_WRITE_FLAGS]),
  transcript: new Set(['cwd', 'thread', 'topic', 'all', 'limit', 'n', 'tail', 'after']),
  queue: new Set(['cwd', 'thread', 'topic', 'job', 'jobId']),
};

const ROLE_SUB_FLAGS = {
  list: new Set(['cwd']),
  show: new Set(['cwd', 'id']),
  get: new Set(['cwd', 'id']),
  remove: new Set(['cwd', 'id']),
  rm: new Set(['cwd', 'id']),
  add: new Set(['cwd', 'id', 'name', 'role', 'cautions', 'cli', 'model', 'dir', 'prompt', 'file', 'stdin']),
  save: new Set(['cwd', 'id', 'name', 'role', 'cautions', 'cli', 'model', 'dir', 'prompt', 'file', 'stdin']),
  edit: new Set(['cwd', 'id', 'name', 'role', 'cautions', 'cli', 'model', 'dir', 'prompt', 'file', 'stdin']),
};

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
      if (key === 'cautions') meta.cautions = val;
      else if (val) meta[key] = val;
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
    cautions: Object.hasOwn(meta, 'cautions') ? meta.cautions : undefined,
    dir: meta.dir || '',
    type: meta.type || meta.cli || '',
    model: meta.model || '',
    ...(Object.hasOwn(meta, 'isolate')
      ? { isolate: ['true', '1', 'yes'].includes(String(meta.isolate).trim().toLowerCase()) ? true : null }
      : {}),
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
    const text = subHelpText('thread');
    print({ ok: true, command: 'thread', subcommands: Object.keys(COMMAND_SPECS.thread.subcommands), help: text }, text);
    return 0;
  }
  if (Object.hasOwn(THREAD_SUB_FLAGS, sub)) {
    const bad = findDisallowedSubFlags(flags, THREAD_SUB_FLAGS[sub]);
    if (bad.length) {
      return fail(`子命令 "hbus thread ${sub}" 不支持参数: ${bad.map((k) => `--${k}`).join(', ')}。运行 "hbus thread --help" 查看用法。`);
    }
  }
  if (sub === 'show' || sub === 'get') {
    if (!target) return fail('请指定要查看的会话主题名或 thread key，例如: hbus thread show api-fix');
    const res = await withDaemon((c) => c.call('thread.get', { ...targetSpecOf(target, flags), ...callerMeta() }));
    print(res, formatThreadDetail(res));
    return 0;
  }
  if (sub === 'update' || sub === 'edit' || sub === 'set') {
    if (!target) return fail('请指定要修改的会话主题名或 thread key，例如: hbus thread update api-fix --native');
    const conflicts = [
      [strVal(flags.provider) && (flags.native || flags['clear-provider']), `--provider 与 ${flags.native ? '--native' : '--clear-provider'}`],
      [flags.title !== undefined && flags['clear-title'], '--title 与 --clear-title'],
      [flags.role !== undefined && flags['clear-role'], '--role 与 --clear-role'],
      [flags.model !== undefined && flags['clear-model'], '--model 与 --clear-model'],
      [flags.effort !== undefined && flags['clear-effort'], '--effort 与 --clear-effort'],
    ];
    for (const [hit, pair] of conflicts) {
      if (hit) return fail(`参数冲突：不能同时指定 ${pair}。`);
    }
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
    setField('title', flags['clear-title'], flags.title);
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
    if (!touched) return fail('未指定任何修改项。可使用 --title / --cli / --provider / --native / --model / --effort / --role 或对应 --clear-* 选项。');
    const res = await withDaemon((c) => c.call('thread.update', patch));
    const detail = formatThreadDetail(res);
    print(res, `已更新会话配置:\n${detail}${res?.directWriteNotice ? `\n${res.directWriteNotice}` : ''}`);
    return 0;
  }
  if (sub === 'reset' || sub === 'new') {
    if (!target) return fail('请指定要重置上下文的会话主题名或 thread key。');
    const res = await withDaemon((c) => c.call('thread.new', { ...targetSpecOf(target, flags), ...callerMeta() }));
    print(res, `已重置会话上下文: ${res.thread} (新上下文编号: ${res.sessionId || '将在下次派活时建立'})`);
    return 0;
  }
  if (sub === 'handoff') {
    if (!target) return fail('请指定要执行内部无痕交接的会话主题名或 thread key，例如: hbus thread handoff api-fix');
    if (strVal(flags.provider) && (flags.native || flags['clear-provider'])) {
      return fail(`参数冲突：不能同时指定 --provider 与 ${flags.native ? '--native' : '--clear-provider'}。`);
    }
    const parsedTimeout = parseNumberFlag(flags.timeout, '--timeout');
    if (!parsedTimeout.ok) return fail(parsedTimeout.error);
    const timeoutMs = parsedTimeout.value !== undefined ? parsedTimeout.value * 1000 : undefined;
    const rpcTimeoutMs = Math.max(180_000, (timeoutMs ?? 35_000) + 30_000);
    const patch = {
      ...(strVal(flags.mode) ? { mode: strVal(flags.mode) } : {}),
      ...(strVal(flags.reason) ? { reason: strVal(flags.reason) } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
      ...(strVal(flags.cli) ? { type: strVal(flags.cli) } : {}),
      ...(flags['clear-role'] ? { role: null } : strVal(flags.role) ? { role: strVal(flags.role) } : {}),
      ...(flags['clear-model'] ? { model: null } : strVal(flags.model) ? { model: strVal(flags.model) } : {}),
      ...(flags['clear-effort'] ? { effort: null } : strVal(flags.effort) ? { effort: strVal(flags.effort) } : {}),
      ...(flags.native || flags['clear-provider']
        ? { provider: null, native: true }
        : strVal(flags.provider)
          ? { provider: strVal(flags.provider) }
          : {}),
    };
    const res = await withDaemon(
      (c) => c.call('thread.handoff', { ...targetSpecOf(target, flags), ...patch, ...callerMeta() }, { timeoutMs: rpcTimeoutMs }),
    );
    print(res, formatThreadHandoff(res));
    return 0;
  }
  if (sub === 'probe') {
    if (!target) return fail('请指定要探活的会话主题名或 thread key。');
    const parsedTimeout = parseNumberFlag(flags.timeout, '--timeout');
    if (!parsedTimeout.ok) return fail(parsedTimeout.error);
    const timeoutMs = parsedTimeout.value !== undefined ? parsedTimeout.value * 1000 : undefined;
    const rpcTimeoutMs = Math.max(900_000, (timeoutMs ?? 0) + 30_000);
    const res = await withDaemon((c) =>
      c.call('thread.probe', { ...targetSpecOf(target, flags), ...(timeoutMs ? { timeoutMs } : {}), ...callerMeta() }, { timeoutMs: rpcTimeoutMs }),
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
    const warnings = (res.warnings ?? []).filter(Boolean);
    const head =
      res.tornDown === false
        ? `已放弃隔离房间，但拆房未彻底完成: ${res.topic || res.thread}（主目录未受影响）`
        : `已放弃并拆除隔离房间: ${res.topic || res.thread}（主目录未受影响；下次唤醒同会话将按最新主目录代码自动原地重建）`;
    print(res, [head, ...warnings.map((w) => `警告: ${w}`)].join('\n'));
    return 0;
  }
  if (sub === 'remove') {
    const explicitJob = strVal(flags.job || flags.jobId).trim();
    const explicitTopic = strVal(flags.topic).trim();
    const explicitThread = strVal(flags.thread).trim();
    const positional = String(rest[1] ?? '').trim();
    const label = positional || explicitJob || explicitTopic || explicitThread;
    if (!label) return fail('请指定要移除的会话主题名、thread key 或 jobId，例如: hbus thread remove api-fix');
    let removeSpec;
    if (explicitJob) {
      removeSpec = { jobId: explicitJob, cwd: resolveCwd(flags) };
    } else if (explicitTopic || explicitThread) {
      removeSpec = targetSpecOf(label, flags);
    } else {
      removeSpec = { target: positional, cwd: resolveCwd(flags) };
    }
    const res = await withDaemon((c) =>
      c.call('thread.remove', { ...removeSpec, ...(flags.force ? { force: true } : {}), ...callerMeta() }),
    );
    print(res, `已移除会话: ${res?.removed || label}`);
    return 0;
  }
  if (sub === 'isolation') {
    const action = rest[1] || 'show';
    if (!['show', 'get', 'set', 'reset'].includes(action)) {
      return fail(`未知 thread isolation 操作: ${action}（支持 show / set / reset）`);
    }
    const cwd = resolveCwd(flags);
    if (action === 'show' || action === 'get') {
      const writePassed = ISOLATION_WRITE_FLAGS.filter((k) => flags[k] !== undefined);
      if (writePassed.length) {
        return fail(
          `子命令 "hbus thread isolation ${action}" 仅用于只读查看，不支持修改参数: ${writePassed.map((k) => `--${k}`).join(', ')}；如需修改请用 "hbus thread isolation set ..." 或重置请用 "hbus thread isolation reset"。`,
        );
      }
      const res = await withDaemon((c) => c.call('thread.isolation', { cwd, ...callerMeta() }));
      print(res, formatIsolationConfig(res));
      return 0;
    }
    if (action === 'reset') {
      const setPassed = ISOLATION_SET_FLAGS.filter((k) => flags[k] !== undefined);
      if (setPassed.length) {
        return fail(`子命令 "hbus thread isolation reset" 不支持同时传入修改参数: ${setPassed.map((k) => `--${k}`).join(', ')}。`);
      }
      const res = await withDaemon((c) => c.call('thread.isolation', { cwd, reset: true, ...callerMeta() }));
      print(res, `已重置当前工作区私有隔离配置:\n${formatIsolationConfig(res)}`);
      return 0;
    }
    if (flags.reset) {
      return fail('参数冲突："hbus thread isolation set" 不支持 --reset，重置请运行 "hbus thread isolation reset"。');
    }
    const isoConflicts = [
      [flags['symlink-dirs'] !== undefined && flags['clear-symlink-dirs'], '--symlink-dirs 与 --clear-symlink-dirs'],
      [flags.setup !== undefined && flags['clear-setup'], '--setup 与 --clear-setup'],
      [flags.cleanup !== undefined && flags['clear-cleanup'], '--cleanup 与 --clear-cleanup'],
    ];
    for (const [hit, pair] of isoConflicts) {
      if (hit) return fail(`参数冲突：不能同时指定 ${pair}。`);
    }
    const patch = { cwd, ...callerMeta() };
    let hasPatch = false;
    if (flags['clear-symlink-dirs']) {
      patch.symlinkDirs = [];
      hasPatch = true;
    } else if (strVal(flags['symlink-dirs'])) {
      patch.symlinkDirs = [
        ...new Set(
          String(flags['symlink-dirs'])
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ];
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
    if (flags['hook-timeout'] !== undefined) {
      const p = parseNumberFlag(flags['hook-timeout'], '--hook-timeout', { integer: true });
      if (!p.ok) return fail(p.error);
      patch.hookTimeoutSec = p.value;
      hasPatch = true;
    }
    if (flags['cooldown-hours'] !== undefined) {
      const p = parseNumberFlag(flags['cooldown-hours'], '--cooldown-hours', { integer: true });
      if (!p.ok) return fail(p.error);
      patch.cooldownHours = p.value;
      hasPatch = true;
    }
    if (flags['ttl-days'] !== undefined) {
      const p = parseNumberFlag(flags['ttl-days'], '--ttl-days', { integer: true });
      if (!p.ok) return fail(p.error);
      patch.ttlDays = p.value;
      hasPatch = true;
    }
    if (!hasPatch) {
      return fail('未指定任何隔离配置项。可用 --symlink-dirs / --setup / --cleanup / --hook-timeout / --cooldown-hours / --ttl-days 或对应 --clear-* 选项。');
    }
    patch.set = true;
    const res = await withDaemon((c) => c.call('thread.isolation', patch));
    const missingLinks =
      res?.workspaceRoot && Array.isArray(res?.config?.symlinkDirs)
        ? res.config.symlinkDirs.filter((d) => !existsSync(resolve(res.workspaceRoot, d)))
        : [];
    const missingNote = missingLinks.length
      ? `\n提示: 以下快捷链接目录当前在主目录中尚未存在（建房时将自动跳过）: ${missingLinks.join(', ')}`
      : '';
    print(res, `已保存当前工作区私有隔离配置:\n${formatIsolationConfig(res)}${missingNote}`);
    return 0;
  }
  if (sub === 'transcript') {
    if (!target) return fail('请指定要查看对话历史的会话主题名或 thread key，例如: hbus thread transcript api-fix --tail');
    if (flags.all && flags.tail) {
      return fail('参数冲突：--all 不能与 --tail 同时使用。');
    }
    const parsedAfter = parseNumberFlag(flags.after, '--after', { integer: true, allowZero: true });
    if (!parsedAfter.ok) return fail(parsedAfter.error);
    const parsedLimit = parseNumberFlag(flags.limit, '--limit', { integer: true });
    if (!parsedLimit.ok) return fail(parsedLimit.error);
    const parsedN = parseNumberFlag(flags.n, '-n', { integer: true });
    if (!parsedN.ok) return fail(parsedN.error);
    const afterSeq = parsedAfter.value;
    const baseSpec = { ...targetSpecOf(target, flags), ...callerMeta() };
    let res;
    if (flags.all) {
      res = await withDaemon(async (c) => {
        const PAGE_LIMIT = 1000;
        const MAX_PAGES = 200;
        let cursor = afterSeq !== undefined && afterSeq > 0 ? afterSeq : 0;
        const entries = [];
        let lastPage = null;
        for (let pageNo = 0; pageNo < MAX_PAGES; pageNo += 1) {
          const page = await c.call('thread.transcript', {
            ...baseSpec,
            limit: PAGE_LIMIT,
            ...(cursor > 0 ? { afterSeq: cursor } : {}),
          });
          lastPage = page;
          const batch = Array.isArray(page?.entries) ? page.entries : [];
          entries.push(...batch);
          const lastSeq = batch.length ? Number(batch.at(-1)?.seq) : NaN;
          if (!page?.hasMore || !batch.length || !Number.isFinite(lastSeq) || lastSeq <= cursor) break;
          cursor = lastSeq;
        }
        return {
          ...(lastPage ?? { recorded: false, total: 0, hasMore: false }),
          entries,
          hasMore: Boolean(lastPage?.hasMore && (entries.length < Number(lastPage?.total ?? 0))),
        };
      });
    } else {
      const limit = parsedLimit.value ?? parsedN.value ?? 50;
      res = await withDaemon((c) =>
        c.call('thread.transcript', {
          ...baseSpec,
          limit,
          ...(flags.tail ? { tail: true } : {}),
          ...(afterSeq !== undefined ? { afterSeq } : {}),
        }),
      );
    }
    print(res, formatTranscript(res, String(target)));
    if (res?.hasMore) {
      const shown = Array.isArray(res.entries) ? res.entries.length : 0;
      const total = res.total ?? shown;
      const lastSeq = Array.isArray(res.entries) && res.entries.length ? res.entries.at(-1)?.seq : null;
      const afterPart = lastSeq != null ? `，或使用 "--after ${lastSeq}" 续拉后续条目` : '';
      io.err(`提示: 对话历史已截断（当前仅返回 ${shown} / 共 ${total} 条）；导出全量请加 "--all"${afterPart}。`);
    }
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
  if (Object.hasOwn(ROLE_SUB_FLAGS, sub)) {
    const bad = findDisallowedSubFlags(flags, ROLE_SUB_FLAGS[sub]);
    if (bad.length) {
      const hint = sub === 'list' ? '；如需新增或导入角色请使用 "hbus role add ..."' : '';
      return fail(`子命令 "hbus role ${sub}" 不支持参数: ${bad.map((k) => `--${k}`).join(', ')}${hint}。运行 "hbus role --help" 查看用法。`);
    }
  }
  if (sub === 'list') {
    const res = await withDaemon((c) => c.call('role.list', { cwd, ...callerMeta() }));
    const lines = res.roles.flatMap((r) => {
      const isoTag = r.defaultIsolate || r.isolate === true ? ' [默认隔离]' : '';
      const head = `  - ${r.id.padEnd(12)} ${r.name} [${r.source}] (${r.type || 'auto'})${isoTag}: ${r.role}`;
      return r.cautions ? [head, `      派活注意: ${r.cautions}`] : [head];
    });
    print(res, `角色列表 (${res.roles.length}):\n${lines.join('\n')}`);
    return 0;
  }
  if (sub === 'show' || sub === 'get') {
    const id = rest[1] || flags.id;
    if (!id) return fail('请指定要查看的角色 id，例如: hbus role show reviewer');
    const res = await withDaemon((c) => c.call('role.get', { id: String(id), cwd, ...callerMeta() }));
    const isoLine = `\n隔离模式: ${res.defaultIsolate || res.isolate === true ? '默认进入 Git 隔离工作树' : '默认直通主目录'}`;
    const cautionLine = res.cautions ? `\n派活注意: ${res.cautions}` : '';
    print(res, `# ${res.name} (${res.id}) [${res.source}]\n${res.role}${isoLine}${cautionLine}\n\n${res.prompt}`);
    return 0;
  }
  if (sub === 'add' || sub === 'save' || sub === 'edit') {
    const flagId = strVal(flags.id).trim();
    const explicitId = flagId || String(rest[1] ?? '').trim();
    const promptPositionals = flagId ? rest.slice(1) : rest.slice(2);
    let rawPrompt = strVal(flags.prompt);
    if (flags.prompt !== undefined && (strVal(flags.file) || flags.stdin || promptPositionals.length > 0)) {
      return fail('参数冲突：--prompt 不能与 --file、--stdin 或位置提示词同时使用。');
    }
    const hasPipedStdin = !rawPrompt && !flags.file && !flags.stdin && promptPositionals.length === 0 && !process.stdin.isTTY;
    const fromDoc = !rawPrompt && Boolean(flags.file || flags.stdin || hasPipedStdin);
    if (!rawPrompt && (flags.file || flags.stdin || promptPositionals.length > 0 || hasPipedStdin)) {
      const promptRes = await resolvePromptText(promptPositionals, flags);
      if (!promptRes.ok) return fail(promptRes.error);
      rawPrompt = promptRes.text;
    }
    const parsed = fromDoc
      ? parseRoleMarkdown(rawPrompt, { filePath: strVal(flags.file) || null })
      : { id: '', name: '', role: '', cautions: undefined, dir: '', type: '', model: '', prompt: rawPrompt };

    const id = explicitId || parsed.id;
    if (!id) return fail('请指定角色 id（或传入以英文命名的 --file <角色.md>），例如: hbus role add auditor --file ./auditor.md');
    if (!parsed.prompt.trim()) return fail('请提供角色提示词内容（--file <角色.md>、--prompt <文本> 或 --stdin）。');
    const cautions = flags.cautions !== undefined ? strVal(flags.cautions) : parsed.cautions;
    const res = await withDaemon((c) =>
      c.call('role.save', {
        id: String(id),
        name: strVal(flags.name) || parsed.name || String(id),
        role: strVal(flags.role) || parsed.role,
        ...(cautions !== undefined ? { cautions } : {}),
        dir: strVal(flags.dir) || parsed.dir || '.',
        type: strVal(flags.cli) || parsed.type,
        model: strVal(flags.model) || parsed.model,
        ...(parsed.isolate !== undefined ? { isolate: parsed.isolate } : {}),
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
