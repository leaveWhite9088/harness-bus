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
import { PACKAGE_NAME, maybeNotifyUpdate } from './update.mjs';

export { helpText, parseArgv };

const FALLBACK_VERSION = '0.2.12';

function readCurrentVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(AGENTD_ROOT, 'package.json'), 'utf8'));
    return pkg.version || FALLBACK_VERSION;
  } catch {
    return FALLBACK_VERSION;
  }
}

const NON_TTY_UPDATE_NOTICE_COMMANDS = new Set(['list', 'doctor', 'init', 'ps', 'stats', 'auth']);

export async function runCli(
  argv = process.argv.slice(2),
  io = { out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`) },
) {
  const { positionals, flags, unknownShortFlags } = parseArgv(argv);
  const cmd = positionals[0];
  const asJson = Boolean(flags.json);
  let wroteOut = false;
  const trackedIo = { ...io, out: (s) => { wroteOut = true; io.out(s); } };
  let code;
  try {
    code = await dispatchCli(positionals, flags, unknownShortFlags, trackedIo);
  } catch (err) {
    if (!asJson) throw err;
    if (!wroteOut) trackedIo.out(JSON.stringify({ ok: false, error: { message: err?.message ?? String(err) } }, null, 2));
    else io.err(err?.message ?? String(err));
    return 1;
  }
  if (code === 0 && !asJson && cmd && cmd !== 'help' && cmd !== 'version' && !flags.help && !flags.version) {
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

async function dispatchCli(positionals, flags, unknownShortFlags, io) {
  const asJson = Boolean(flags.json);
  if (!asJson) return dispatchCliInner(positionals, flags, unknownShortFlags, io);
  const errors = [];
  let wroteOut = false;
  const tracked = {
    ...io,
    out: (s) => {
      wroteOut = true;
      io.out(s);
    },
    err: (s) => errors.push(String(s)),
  };
  const code = await dispatchCliInner(positionals, flags, unknownShortFlags, tracked);
  if (code !== 0 && !wroteOut && errors.length) {
    io.out(JSON.stringify({ ok: false, error: { message: errors.join('\n') } }, null, 2));
  } else if (errors.length) {
    for (const line of errors) io.err(line);
  }
  return code;
}

async function dispatchCliInner(positionals, flags, unknownShortFlags, io) {
  const cmd = positionals[0];
  const rest = positionals.slice(1);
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

  const positionalLimit = cmd ? maxPositionals(cmd, rest, flags) : undefined;
  if (positionalLimit !== undefined && rest.length > positionalLimit) {
    const extra = String(rest[positionalLimit]);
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

  const ctx = { cmd, rest, flags, io, print, readCurrentVersion };
  for (const handler of [runProviderCli, runAuthCli, runDispatchCli, runManageCli, runLifecycleCli]) {
    const result = await handler(ctx);
    if (result !== null) return result;
  }

  io.err(`未知子命令: "${cmd}"。运行 "hbus --help" 查看可用命令。`);
  return 2;
}
