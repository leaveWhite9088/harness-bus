import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runAuthCli } from './auth.mjs';
import {
  AGENTD_ROOT,
  KNOWN_FLAGS,
  TOP_LEVEL_COMMANDS,
  allowedFlagsFor,
  findMissingValueFlag,
  isManagedCliEnv,
  managedBlockedLabel,
  maxPositionals,
  parseArgv,
} from './common.mjs';
import { runDispatchCli } from './dispatch.mjs';
import { helpText, subHelpText } from './help.mjs';
import { runLifecycleCli } from './lifecycle.mjs';
import { runManageCli } from './manage.mjs';
import { runProviderCli } from './provider.mjs';
import { runToolCli } from './tool.mjs';
import { PACKAGE_NAME, maybeNotifyUpdate } from './update.mjs';

export { helpText, parseArgv };

const FALLBACK_VERSION = '0.2.15';

function readCurrentVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(AGENTD_ROOT, 'package.json'), 'utf8'));
    return pkg.version || FALLBACK_VERSION;
  } catch {
    return FALLBACK_VERSION;
  }
}

const NON_TTY_UPDATE_NOTICE_COMMANDS = new Set(['list', 'doctor', 'init', 'ps', 'stats', 'auth']);

const COMMAND_SUGGESTIONS = Object.assign(Object.create(null), {
  worktree: 'hbus thread diff / absorb / discard / isolation',
  diff: 'hbus thread diff <topic|key>',
  absorb: 'hbus thread absorb <topic|key>',
  discard: 'hbus thread discard <topic|key>',
  isolation: 'hbus thread isolation [show|set|reset]',
  queue: 'hbus thread queue [list|clear|promote] <topic|key>',
  transcript: 'hbus thread transcript <topic|key>',
  recover: 'hbus thread recover <topic|key>',
  handoff: 'hbus thread handoff <topic|key>',
  status: 'hbus ps（查看会话状态）或 hbus auth（查看登录状态）',
  login: 'hbus auth login <cli>',
  threads: 'hbus ps（查看会话列表）或 hbus thread --help',
  providers: 'hbus provider list',
  roles: 'hbus role list',
  tools: 'hbus tool list',
  model: 'hbus models [cli]',
  log: 'hbus logs',
});

export async function runCli(
  argv = process.argv.slice(2),
  io = { out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`) },
) {
  const parsed = parseArgv(argv);
  const { positionals, flags } = parsed;
  const cmd = positionals[0];
  const asJson = Boolean(flags.json);
  let wroteOut = false;
  const trackedIo = { ...io, out: (s) => { wroteOut = true; io.out(s); } };
  let code;
  try {
    code = await dispatchCli(parsed, trackedIo);
  } catch (err) {
    if (!asJson) throw err;
    if (!wroteOut) trackedIo.out(JSON.stringify({ ok: false, error: { message: err?.message ?? String(err) } }, null, 2));
    else io.err(err?.message ?? String(err));
    return 1;
  }
  if (code === 0 && !flags.fix && !asJson && cmd && cmd !== 'help' && cmd !== 'version' && !flags.help && !flags.version) {
    const emitNotice = Boolean(process.stderr.isTTY || NON_TTY_UPDATE_NOTICE_COMMANDS.has(cmd));
    const notice = maybeNotifyUpdate({ currentVersion: readCurrentVersion(), command: cmd, asJson, emitNotice });
    if (notice) io.err(`\n${notice}`);
  }
  return code;
}

function flagLabel(name) {
  return TOP_LEVEL_COMMANDS.has(name) ? `--${name}（如需执行该命令请写成 "hbus ${name}"）` : `--${name}`;
}

function positionalHint(name) {
  return TOP_LEVEL_COMMANDS.has(name) ? `如需执行该命令请写成 "hbus ${name}"；` : '';
}

function targetFlagError(cmd, rest, flags, conflictingTarget) {
  if (conflictingTarget) return `参数冲突：--${conflictingTarget} 只能指定一个值。`;
  const thread = ['topic', 'thread'].filter((k) => flags[k] !== undefined);
  const job = ['job', 'jobId'].filter((k) => flags[k] !== undefined);
  const queue = cmd === 'thread' && rest[0] === 'queue';
  if (queue && job.length && rest[1] !== 'promote') {
    return rest[1] === 'clear'
      ? `清空队列会移除全部排队任务，不支持 --${job[0]}。只取消一个任务请用 "hbus cancel <jobId>"。`
      : `查看队列不支持 --${job[0]}。查看单个任务请用 "hbus tail <jobId>"。`;
  }
  const groups = queue ? [thread, job] : [[...thread, ...job]];
  const conflict = groups.find((group) => group.length > 1);
  return conflict ? `参数冲突：不能同时指定 ${conflict.map((k) => `--${k}`).join(' 和 ')}。` : null;
}

function showHelpTopic(topic, io) {
  const sub = topic ? subHelpText(topic) : null;
  if (topic && !sub) {
    io.err(`未知帮助主题: "${topic}"。以下是全部命令：`);
    io.out(helpText());
    return 2;
  }
  io.out(sub || helpText());
  return 0;
}

async function dispatchCli(parsed, io) {
  if (!parsed.flags.json) return dispatchCliInner(parsed, { ...io, liveErr: io.err });
  const errors = [];
  let wroteOut = false;
  const tracked = {
    ...io,
    out: (s) => {
      wroteOut = true;
      io.out(s);
    },
    err: (s) => {
      if (wroteOut) io.err(String(s));
      else errors.push(String(s));
    },
    liveErr: (s) => io.err(String(s)),
  };
  const code = await dispatchCliInner(parsed, tracked);
  if (code !== 0 && !wroteOut && errors.length) {
    io.out(JSON.stringify({ ok: false, error: { message: errors.join('\n') } }, null, 2));
  } else if (errors.length) {
    for (const line of errors) io.err(line);
  }
  return code;
}

async function dispatchCliInner({ positionals, afterDash = [], dashIndex = null, flags, unknownShortFlags, invalidBoolFlags, conflictingTarget }, io) {
  const cmd = positionals[0];
  const rest = positionals.slice(1);
  const restBeforeDash = dashIndex !== null ? positionals.slice(1, dashIndex) : rest;
  const asJson = Boolean(flags.json);
  const print = (val, formatted) => io.out(asJson ? JSON.stringify(val, null, 2) : formatted);

  if (flags.help || (!cmd && !flags.version && !Object.keys(flags).length && !unknownShortFlags.length)) {
    const topic = cmd === 'help' ? rest[0] || 'help' : cmd;
    if (cmd === 'help') return showHelpTopic(topic, io);
    io.out((topic && subHelpText(topic)) || helpText());
    return 0;
  }

  if (unknownShortFlags.length) {
    io.err(`未知短参数: ${unknownShortFlags.join(', ')}。运行 "hbus --help" 查看可用参数。`);
    return 2;
  }

  const unknownFlags = Object.keys(flags).filter((k) => !KNOWN_FLAGS.has(k));
  if (unknownFlags.length) {
    io.err(`未知参数: ${unknownFlags.map(flagLabel).join(', ')}。运行 "hbus --help" 查看可用参数。`);
    return 2;
  }

  if (cmd) {
    const allowed = allowedFlagsFor(cmd);
    if (allowed) {
      const disallowed = Object.keys(flags).filter((k) => !allowed.has(k));
      if (disallowed.length) {
        io.err(`命令 "hbus ${cmd}" 不支持参数: ${disallowed.map(flagLabel).join(', ')}。运行 "hbus ${cmd} --help" 查看可用参数。`);
        return 2;
      }
    }
  }

  if (invalidBoolFlags?.length) {
    const first = invalidBoolFlags[0];
    io.err(`布尔参数 --${first.key} 取值无效: "${first.value}"（仅支持 true/false/1/0/yes/no/on/off）。`);
    return 2;
  }

  if (cmd === 'help') {
    if (rest.length > 1) {
      io.err(`未知参数: "${rest[1]}"。hbus help 最多接受 1 个位置参数；运行 "hbus help --help" 查看用法。`);
      return 2;
    }
    return showHelpTopic(rest[0] || null, io);
  }

  const missingFlag = findMissingValueFlag(flags);
  if (missingFlag) {
    io.err(`参数 --${missingFlag} 缺少取值。`);
    return 2;
  }

  const targetError = targetFlagError(cmd, rest, flags, conflictingTarget);
  if (targetError) {
    io.err(targetError);
    return 2;
  }

  const positionalLimit = cmd ? maxPositionals(cmd, restBeforeDash, flags) : undefined;
  const checkedRest = cmd === 'tool' && (restBeforeDash[0] === 'add' || restBeforeDash[0] === 'save') ? restBeforeDash : rest;
  if (positionalLimit !== undefined && checkedRest.length > positionalLimit) {
    const extra = String(checkedRest[positionalLimit]);
    if (cmd === 'doctor') {
      const tail = flags.probe
        ? 'hbus doctor --probe 最多接受一个 CLI 名称。'
        : 'hbus doctor 不接受位置参数（探测单个 CLI 请用 "hbus doctor --probe <cli>"）。';
      io.err(`未知参数: "${extra}"。${positionalHint(extra)}${tail}`);
    } else if (positionalLimit === 0) {
      io.err(`未知参数: "${extra}"。${positionalHint(extra)}hbus ${cmd} 不接受位置参数；运行 "hbus ${cmd} --help" 查看用法。`);
    } else {
      io.err(`未知参数: "${extra}"。${positionalHint(extra)}hbus ${cmd} 最多接受 ${positionalLimit} 个位置参数；运行 "hbus ${cmd} --help" 查看用法。`);
    }
    return 2;
  }

  if (flags.version || cmd === 'version') {
    io.out(`${PACKAGE_NAME} ${readCurrentVersion()}`);
    return 0;
  }

  if (!cmd) {
    if (Object.keys(flags).length > 0) {
      io.err('缺少子命令；运行 "hbus --help" 查看可用命令。');
      return 2;
    }
    io.out(helpText());
    return 0;
  }

  if (isManagedCliEnv()) {
    const blocked = managedBlockedLabel(cmd, rest);
    if (blocked) {
      io.err(`受管子代理不允许执行 "${blocked}"，请由用户本人或宿主代理确认后执行。`);
      return 1;
    }
  }

  const ctx = { cmd, rest: checkedRest, afterDash, flags, io, print, readCurrentVersion };
  for (const handler of [runProviderCli, runToolCli, runAuthCli, runDispatchCli, runManageCli, runLifecycleCli]) {
    const result = await handler(ctx);
    if (result !== null) return result;
  }

  const suggestion = COMMAND_SUGGESTIONS[cmd];
  io.err(
    suggestion
      ? `未知子命令: "${cmd}"。你是想运行 "${suggestion}" 吗？（运行 "hbus --help" 查看全部命令）`
      : `未知子命令: "${cmd}"。运行 "hbus --help" 查看可用命令。`,
  );
  return 2;
}
