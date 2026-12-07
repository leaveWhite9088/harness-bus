import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENTD_ROOT, callerMeta, isManagedCliEnv, managedBlockedLabel, parseArgv, readStdinText, withDaemon } from './common.mjs';
import { runDispatchCli } from './dispatch.mjs';
import { helpText, subHelpText } from './help.mjs';
import { runLifecycleCli } from './lifecycle.mjs';
import { runManageCli } from './manage.mjs';
import { runProviderCli } from './provider.mjs';
import { PACKAGE_NAME, maybeNotifyUpdate } from './update.mjs';

export { helpText, parseArgv };

const FALLBACK_VERSION = '0.2.2';

function readCurrentVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(AGENTD_ROOT, 'package.json'), 'utf8'));
    return pkg.version || FALLBACK_VERSION;
  } catch {
    return FALLBACK_VERSION;
  }
}

export async function runCli(
  argv = process.argv.slice(2),
  io = { out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`) },
) {
  const { positionals, flags } = parseArgv(argv);
  const cmd = positionals[0];
  const asJson = Boolean(flags.json);
  const code = await dispatchCli(positionals, flags, io);
  if (code === 0 && !asJson && cmd) {
    const notice = maybeNotifyUpdate({ currentVersion: readCurrentVersion(), command: cmd, asJson });
    if (notice) io.out(`\n${notice}`);
  }
  return code;
}

async function dispatchCli(positionals, flags, io) {
  const cmd = positionals[0];
  const rest = positionals.slice(1);
  const asJson = Boolean(flags.json);
  const print = (val, formatted) => io.out(asJson ? JSON.stringify(val, null, 2) : formatted);

  if (flags.version || cmd === 'version') {
    io.out(`${PACKAGE_NAME} ${readCurrentVersion()}`);
    return 0;
  }

  if (!cmd || flags.help || cmd === 'help') {
    const topic = cmd === 'help' ? rest[0] : cmd;
    const sub = topic ? subHelpText(topic) : null;
    io.out(sub || helpText());
    return 0;
  }

  if (isManagedCliEnv()) {
    const blocked = managedBlockedLabel(cmd, rest);
    if (blocked) {
      io.err(`受管子代理不允许执行 "${blocked}"，请由用户本人或宿主代理确认后执行。`);
      return 1;
    }
  }

  if (cmd === 'provider') {
    return runProviderCli({ rest, flags, io, print, withDaemon, callerMeta, readStdin: readStdinText });
  }

  const ctx = { cmd, rest, flags, io, print, readCurrentVersion };
  for (const handler of [runDispatchCli, runManageCli, runLifecycleCli]) {
    const result = await handler(ctx);
    if (result !== null) return result;
  }

  io.err(`未知子命令: "${cmd}"。运行 "hbus --help" 查看可用命令。`);
  return 2;
}
