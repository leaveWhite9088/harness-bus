import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, isRunning, readOfflineDaemonLog } from '../client/index.mjs';
import {
  authFixHint,
  formatFanoutResult,
  formatList,
  formatModels,
  formatPs,
  formatQueue,
  formatRunResult,
  formatTail,
  formatThreadDetail,
  formatTranscript,
} from './format.mjs';
import { providerHelpText, runProviderCli } from './provider.mjs';
import { installSkills, statusSkills, uninstallSkills } from './skill-install.mjs';
import { PACKAGE_NAME, checkForUpdate, maybeNotifyUpdate, writeUpdateCache } from './update.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const AGENTD_ROOT = dirname(HERE);
const MONO_ROOT = dirname(dirname(AGENTD_ROOT));

const FALLBACK_VERSION = '0.2.2';

function readCurrentVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(AGENTD_ROOT, 'package.json'), 'utf8'));
    return pkg.version || FALLBACK_VERSION;
  } catch {
    return FALLBACK_VERSION;
  }
}

const BOOL_FLAGS = new Set([
  'all',
  'api-key-stdin',
  'async',
  'check',
  'clear-anthropic',
  'clear-effort',
  'clear-model',
  'clear-openai',
  'clear-provider',
  'clear-role',
  'discover',
  'force',
  'full',
  'help',
  'json',
  'native',
  'no-open',
  'probe',
  'refresh',
  'remove',
  'reset',
  'reset-custom',
  'reset-routing',
  'stdin',
  'tail',
  'test',
  'version',
  'watch',
]);

function locateScript(relFromMono, fallbackFromAgentd = null) {
  const p1 = join(MONO_ROOT, relFromMono);
  if (existsSync(p1)) return p1;
  if (fallbackFromAgentd) {
    const p2 = join(AGENTD_ROOT, fallbackFromAgentd);
    if (existsSync(p2)) return p2;
  }
  return p1;
}

export function parseArgv(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (!BOOL_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    if (a === '-h') flags.help = true;
    else if (a === '-v') flags.version = true;
    else if (a === '-C' && argv[i + 1] !== undefined) {
      flags.cwd = argv[i + 1];
      i += 1;
    } else if (a.startsWith('-C=')) {
      flags.cwd = a.slice(3);
    } else if (a === '-n' && argv[i + 1] !== undefined) {
      flags.n = argv[i + 1];
      i += 1;
    } else positionals.push(a);
  }
  return { positionals, flags };
}

function resolveCwd(flags, { fallbackNull = false } = {}) {
  const raw = flags.cwd || process.env.HBUS_CWD;
  if (raw) return resolve(String(raw));
  return fallbackNull ? null : process.cwd();
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function resolvePromptText(positionals, flags) {
  if (flags.file) {
    return readFileSync(resolve(String(flags.file)), 'utf8');
  }
  if (flags.stdin) {
    return readStdinText();
  }
  const inline = positionals.join(' ').trim();
  if (inline) return inline;
  if (!process.stdin.isTTY) {
    const piped = (await readStdinText()).trim();
    if (piped) return piped;
  }
  return '';
}

const MANAGED_BLOCKED_COMMANDS = new Set(['ui', 'init', 'upgrade', 'update', 'uninstall', 'restart', 'stop', 'recover', 'logs']);

function callerMeta() {
  const callerAgent = process.env.HARNESS_BUS_MANAGED_AGENT || undefined;
  const callerToken = process.env.HARNESS_BUS_MANAGED_TOKEN || undefined;
  const maxDepth = process.env.HARNESS_BUS_MAX_DEPTH ? Number(process.env.HARNESS_BUS_MAX_DEPTH) : undefined;
  return {
    ...(callerAgent ? { callerAgent } : {}),
    ...(callerToken ? { callerToken } : {}),
    ...(Number.isFinite(maxDepth) ? { maxDepth } : {}),
  };
}

async function withDaemon(fn, { start = true } = {}) {
  const client = await connect({ spawnOnDemand: start });
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

function runPreflight(subArgs) {
  const bin = locateScript(join('packages', 'preflight', 'bin', 'preflight.mjs'), join('..', 'preflight', 'bin', 'preflight.mjs'));
  const r = spawnSync(process.execPath, [bin, ...subArgs], { encoding: 'utf8', env: process.env });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
  }
}

export function helpText() {
  return [
    'hbus (Harness Bus) — 本地原生 Harness 协作总线',
    '',
    '高频协作:',
    '  hbus list [-C|--cwd <dir>] [--json]             查看已就绪/未安装原生工具、推荐角色与当前目录工作线',
    '  hbus models [cli] [--refresh] [--model <id>]    查看原生工具支持的模型列表（含默认项）、推理强度与适配渠道',
    '  hbus run [选项] <任务>                          单路派活（支持 -C/--cwd --dir --thread --cli --role --topic --model --effort --provider --native --stdin --file --async --reset --sync-wait|--wait <秒> --timeout <秒> --json）',
    '  hbus fanout --targets a,b [选项] <任务>         多路并行扇出并汇总对比（支持 -C/--cwd --dir --role --model --effort --provider --spec-file --stdin --file --async --sync-wait|--wait <秒> --timeout <秒>）',
    '  hbus tail <jobId|topic> [-C <dir>] [--mode tools|summary|full] [--full]  查看运行进度与工具轨迹',
    '  hbus wait [jobId...] [--timeout <秒>] [--stall-warn <秒>]                零延迟等待任一任务完成或静默预警',
    '  hbus cancel <jobId|topic> [-C <dir>] [--remove] 取消运行中的任务，或加 --remove 一并移除所属工作线',
    '  hbus recover <topic|threadKey> [-C <dir>]       解除工作线的不稳定熔断状态，恢复派活',
    '',
    '工作线、历史与队列管理:',
    '  hbus thread <show|update|reset|probe> <topic|key> [选项]   查看、修改配置（含解绑渠道切回自带登录）、重置上下文或探活工作线',
    '  hbus transcript <topic|key> [-C <dir>] [--limit <N>] [--tail] [--after <seq>] [--json]  查看持久化完整对话历史',
    '  hbus queue <list|clear|promote> <topic|key> [jobId] [-C <dir>] [--json]                 查看、清空或置顶排队任务',
    '',
    '初始化、观测与运维:',
    '  hbus init [--all] [--targets <a,b>] [--reset-custom] [--json]  一键体检本机工具、刷新官方技能与默认选型（保留个人 custom.md）',
    '  hbus upgrade [--check] [--tag|--to <ver>] [--reset-custom] [--force]  检查或一键升级到最新 npm 版本',
    '  hbus ps [--all] [--watch] [-C <dir>] [--json]   查看活跃任务与命名工作线（默认折叠已结束临时线，加 --all 显示全部）',
    '  hbus ui [--port <port>] [--no-open]             启动本地轻量仪表盘（左树全展开 + 渠道密钥配置）',
    '  hbus provider <list|show|discover|add|update|test|remove>  管理第三方渠道（hbus provider --help 查看详细用法）',
    '  hbus role <list|show|add|save|remove>           查看或管理角色模板（hbus role --help 查看详细用法）',
    '  hbus doctor [--probe [cli]] | logs [--lines <N>] | restart | stop | uninstall [--force]',
    '',
    '环境变量:',
    '  HBUS_CWD=<目录>   设置默认工作目录，避免在同一子项目下反复传 -C / --cwd',
  ].join('\n');
}

function subHelpText(sub) {
  if (sub === 'provider') return providerHelpText();
  if (sub === 'thread') {
    return [
      'hbus thread — 工作线详情、改配与重置管理',
      '',
      '子命令:',
      '  hbus thread show <topic|key> [-C <dir>] [--json]        查看单条工作线的完整配置与状态',
      '  hbus thread update <topic|key> [-C <dir>] [选项] [--json]',
      '      修改空闲工作线配置（忙碌或排队中拒绝修改，空闲修改自动停旧进程、下次重拉生效）：',
      '      --cli <cli>                      切换底层 CLI（会重置会话）',
      '      --provider <id> | --native | --clear-provider   切换第三方渠道，或切回自带登录',
      '      --model <id> | --clear-model     设置或清空固定模型',
      '      --effort <lvl> | --clear-effort  设置或清空推理强度',
      '      --role <id> | --clear-role       设置或清空绑定角色',
      '  hbus thread reset <topic|key> [-C <dir>] [--json]       不发任务直接清空会话上下文',
      '  hbus thread probe <topic|key> [-C <dir>] [--timeout <秒>] [--json]  原地探活并刷新模型列表',
    ].join('\n');
  }
  if (sub === 'queue') {
    return [
      'hbus queue — 工作线排队队列管理',
      '',
      '子命令:',
      '  hbus queue [list] <topic|key> [-C <dir>] [--json]             查看当前运行及所有排队中任务',
      '  hbus queue clear <topic|key> [-C <dir>] [--json]              清空该工作线全部未开始排队任务',
      '  hbus queue promote <topic|key> <jobId> [-C <dir>] [--json]    将指定排队任务置顶优先执行',
    ].join('\n');
  }
  if (sub === 'transcript') {
    return [
      'hbus transcript — 查看工作线持久化完整历史对话',
      '',
      '用法:',
      '  hbus transcript <topic|key> [-C <dir>] [--limit <N>] [--tail] [--after <seq>] [--json]',
    ].join('\n');
  }
  if (sub === 'role') {
    return [
      'hbus role — 角色模板管理',
      '',
      '子命令:',
      '  hbus role list [-C <dir>] [--json]                            列出全部内置、全局与当前目录角色',
      '  hbus role show <id> [-C <dir>] [--json]                       查看单个角色详情与系统提示词',
      '  hbus role add|save <id> [--name <名称>] [--role <说明>] [--cli <cli>] [--model <m>] [--dir <d>]',
      '                          (--prompt <内容> | --file <路径> | --stdin) [--json]',
      '                                                                新增或更新用户级自定义角色',
      '  hbus role remove <id> [--json]                                删除用户级自定义角色',
    ].join('\n');
  }
  return null;
}

function targetSpecOf(raw, flags) {
  const s = String(raw ?? '').trim();
  if (s.includes('~')) return { thread: s };
  return { cwd: resolveCwd(flags), topic: s };
}

function checkTcpPortOpen(port, host = '127.0.0.1', timeoutMs = 400) {
  return new Promise((resolveOpen) => {
    const sock = net.createConnection({ port, host });
    const done = (ok) => {
      sock.destroy();
      resolveOpen(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

async function isHarnessBusDashboardListening(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { 'x-harness-bus': '1' },
      signal: AbortSignal.timeout(700),
    });
    if (!r.ok) return false;
    const data = await r.json().catch(() => null);
    return Boolean(data && (data.ok === true || data.service === 'harness-bus' || Array.isArray(data.threads)));
  } catch {
    return false;
  }
}

export async function runCli(argv = process.argv.slice(2), io = { out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`) }) {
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

  if (cmd === '__bg-update-check') {
    await checkForUpdate({ currentVersion: readCurrentVersion(), force: true, timeoutMs: 2500 });
    return 0;
  }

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

  if ((process.env.HARNESS_BUS_MANAGED_AGENT || process.env.HARNESS_BUS_MANAGED_TOKEN) && MANAGED_BLOCKED_COMMANDS.has(cmd)) {
    io.err(`受管子代理不允许执行 "hbus ${cmd}"，请由用户本人或宿主代理确认后执行。`);
    return 1;
  }

  if (cmd === 'init') {
    const pre = runPreflight(['write', '--json']);
    let preData = null;
    try {
      preData = JSON.parse(pre.stdout);
    } catch {
      preData = { rows: [], raw: pre.stdout, error: pre.stderr };
    }
    const skillRows = installSkills({
      all: Boolean(flags.all),
      resetCustom: Boolean(flags['reset-custom'] || flags['reset-routing']),
      onlyTargets: flags.targets ? String(flags.targets).split(',').map((s) => s.trim()).filter(Boolean) : null,
    });
    let hello = null;
    let daemonError = null;
    try {
      hello = await withDaemon((c) => c.call('hello', {}));
    } catch (e) {
      daemonError = e.message;
    }

    const rows = preData?.rows ?? [];
    const readyClis = rows.filter((r) => r.status && r.status !== 'missing' && r.status !== 'broken').map((r) => r.type);
    const brokenRows = rows.filter((r) => r.status === 'broken');
    const brokenClis = brokenRows.map((r) => r.type);
    const missingClis = rows.filter((r) => !r.status || r.status === 'missing').map((r) => r.type);
    const sampleCli = readyClis[1] || readyClis[0] || null;
    const icebreaker = sampleCli ? `用 hbus 查看本机可用工具，顺便让 ${sampleCli} 帮我快速扫一眼当前项目结构。` : null;

    const payload = {
      ok: !daemonError,
      readyClis,
      brokenClis,
      missingClis,
      skills: skillRows,
      daemon: hello ? { pid: hello.pid, protocol: hello.protocol } : { error: daemonError },
      icebreaker,
    };

    const nextStepLines = icebreaker
      ? [`破冰一试 —— 回到你常用的客户端，直接对它说：\n  “${icebreaker}”`]
      : [
          '下一步 —— 当前尚无已就绪的可派活原生 CLI，请先安装并登录至少一款再运行 "hbus init"：',
          '  - Codex:       npm install -g @openai/codex @agentclientprotocol/codex-acp && codex login',
          '  - Claude Code: npm install -g @anthropic-ai/claude-code @agentclientprotocol/claude-agent-acp && claude',
          '  - OpenCode:    npm install -g opencode-ai',
          '  安装或修复完成后，运行 "hbus init && hbus doctor --probe" 确认适配器实际握手通过。',
        ];

    const lines = [
      '=== Harness Bus 初始化完成 ===',
      `已就绪原生工具 (${readyClis.length}): ${readyClis.length ? readyClis.join(', ') : '(暂未检测到可用工具，请按下方指引先安装并登录至少一款支持的编码 CLI)'}`,
      ...(brokenRows.length
        ? [
            `安装不完整工具 (${brokenRows.length}): ${brokenClis.join(', ')}`,
            ...brokenRows.flatMap((r) => (r.hints ?? []).map((h) => `  ✗ ${r.type}: ${h}`)),
          ]
        : []),
      ...(missingClis.length ? [`未安装工具: ${missingClis.join(', ')}`] : []),
      '',
      '技能分发结果:',
      ...skillRows
        .filter((r) => r.installed || r.action !== 'skipped')
        .map((r) => {
          const tags = [r.action];
          if (r.playbooksAction && r.playbooksAction !== 'none') tags.push(`playbooks:${r.playbooksAction}`);
          if (r.routingAction && r.routingAction !== 'none') tags.push(`routing:${r.routingAction}`);
          if (r.customAction && r.customAction !== 'none') tags.push(`custom:${r.customAction}`);
          return `  ✓ ${r.label.padEnd(24)} [${tags.join(', ')}] -> ${r.skillFile}`;
        }),
      '',
      '模型与选型提示: 运行 "hbus models <cli>" 查看实际可用模型；官方选型表随升级自动刷新，个人偏好与覆盖请写在技能目录的 references/custom.md（最高优先级，升级不覆盖）。',
      '',
      daemonError ? `✗ 守护进程自检失败: ${daemonError}` : `✓ 守护进程就绪 (pid ${hello.pid})`,
      '',
      '如需配置第三方中转渠道，随时运行 "hbus ui" 在浏览器安全录入（也支持 "hbus provider add"）。',
      ...nextStepLines,
    ];
    print(payload, lines.join('\n'));
    return daemonError ? 1 : 0;
  }

  if (cmd === 'doctor') {
    const pre = runPreflight(['check', '--json']);
    let preData = null;
    try {
      preData = JSON.parse(pre.stdout);
    } catch {
      preData = { rows: [], raw: pre.stdout };
    }
    let healthData = null;
    if (flags.probe) {
      const targetCli = rest[0] || (flags.cli ? String(flags.cli) : null);
      const hArgs = ['health', '--json', ...(targetCli ? ['--type', targetCli] : [])];
      const hRes = runPreflight(hArgs);
      try {
        healthData = JSON.parse(hRes.stdout);
      } catch {
        healthData = { results: [], error: hRes.stderr || hRes.stdout || 'health check failed' };
      }
    }
    const skills = statusSkills();
    const running = await isRunning();
    const payload = { daemonRunning: running, preflight: preData, ...(healthData ? { health: healthData } : {}), skills };
    const cliLines = (preData?.rows ?? []).flatMap((r) => {
      const mark = r.status === 'broken' ? '✗' : r.status !== 'missing' ? '✓' : '·';
      const ver = r.packages?.[0]?.version ? ` (${r.packages[0].version})` : '';
      const rowLine = `  ${mark} ${String(r.type).padEnd(10)} ${r.status}${ver}`;
      if (r.status === 'broken' && Array.isArray(r.hints) && r.hints.length) {
        return [rowLine, ...r.hints.map((h) => `      ${h}`)];
      }
      return [rowLine];
    });
    const healthLines = healthData
      ? [
          '适配器实测握手 (--probe):',
          ...(healthData.results ?? []).map((r) => {
            if (r.skipped) return `  · ${String(r.type).padEnd(10)} skipped (${r.skipped})`;
            if (r.ok) return `  ✓ ${String(r.type).padEnd(10)} ready (${r.agent}, ${r.ms}ms)`;
            return `  ✗ ${String(r.type).padEnd(10)} failed (${r.ms}ms): ${r.error}`;
          }),
          ...(healthData.error ? [`  ✗ ${healthData.error}`] : []),
        ]
      : ['提示: 运行 "hbus doctor --probe [cli]" 可实际拉起适配器做零模型消耗的协议握手检查。'];
    const lines = [
      '=== Harness Bus Doctor ===',
      `守护进程: ${running ? '运行中' : '未启动（按需自动拉起）'}`,
      '原生 CLI 探测:',
      ...cliLines,
      ...healthLines,
      '技能安装状态:',
      ...skills.filter((s) => s.present || s.installed).map((s) => `  ${s.installed ? '✓' : '·'} ${s.label.padEnd(24)} -> ${s.skillFile}`),
      ...(process.platform === 'win32'
        ? ['', 'Windows 驻留提示: 若在会自动回收子进程树的代理沙盒内高频调用短命令，建议在独立常驻终端启动 "hbus ui" 保持守护进程长驻，避免反复冷重启。']
        : []),
    ];
    print(payload, lines.join('\n'));
    if (healthData && ((healthData.results ?? []).some((r) => !r.skipped && !r.ok) || healthData.error)) {
      return 1;
    }
    return 0;
  }

  if (cmd === 'list') {
    const cwd = resolveCwd(flags);
    const data = await withDaemon(async (c) => {
      const [th, rl, pv] = await Promise.all([
        c.call('thread.list', { cwd, ...callerMeta() }),
        c.call('role.list', { cwd, ...callerMeta() }),
        c.call('provider.list', { ...callerMeta() }),
      ]);
      const cliStatus = Array.isArray(th.clis) ? th.clis : null;
      const installedClis = cliStatus ? cliStatus.filter((x) => x.installed).map((x) => x.type) : th.types;
      const missingClis = cliStatus ? cliStatus.filter((x) => !x.installed).map((x) => x.type) : [];
      return {
        clis: th.types,
        installedClis,
        missingClis,
        ...(cliStatus ? { cliStatus } : {}),
        roles: rl.roles,
        workspaces: th.workspaces,
        providers: pv.providers,
      };
    });
    print(data, formatList(data));
    return 0;
  }

  if (cmd === 'models') {
    const cli = rest[0] || (flags.cli ? String(flags.cli) : '');
    const refresh = Boolean(flags.refresh);
    let hintMap = null;
    try {
      const data = await withDaemon(async (c) => {
        const [hello, pv] = await Promise.all([
          c.call('hello', { ...callerMeta() }),
          c.call('provider.list', { ...callerMeta() }),
        ]);
        const cliStatus = Array.isArray(hello.clis) ? hello.clis : null;
        hintMap = cliStatus ? Object.fromEntries(cliStatus.filter((x) => x.authHint).map((x) => [x.type, x.authHint])) : null;
        if (!cli) {
          const installedClis = cliStatus ? cliStatus.filter((x) => x.installed).map((x) => x.type) : (hello.types ?? []);
          const missingClis = cliStatus ? cliStatus.filter((x) => !x.installed).map((x) => x.type) : [];
          return {
            clis: hello.types ?? [],
            installedClis,
            missingClis,
            ...(cliStatus ? { cliStatus } : {}),
            providers: pv.providers ?? [],
          };
        }
        if (!(hello.types ?? []).includes(cli)) {
          throw new Error(`未知原生工具 "${cli}"；可选: ${(hello.types ?? []).join(', ')}`);
        }
        const catalog = await c.call('cli.models', { type: cli, refresh, ...callerMeta() });
        let effort = catalog?.effort ?? null;
        if (flags.model || flags.provider) {
          effort = await c
            .call('cli.effort', {
              type: cli,
              model: flags.model ? String(flags.model) : undefined,
              refresh,
              provider: flags.provider ? { id: String(flags.provider), model: flags.model ? String(flags.model) : '' } : undefined,
              ...callerMeta(),
            })
            .catch(() => effort);
        }
        return { cli, catalog, effort, providers: pv.providers ?? [], authHint: hintMap?.[cli] ?? null };
      });
      if (!cli) {
        const lines = [
          '=== 可查询模型的原生工具 ===',
          ...(data.cliStatus
            ? [
                `已就绪工具 (${data.installedClis.length}): ${data.installedClis.length ? data.installedClis.join(', ') : '(暂无)'}`,
                ...(data.missingClis.length ? [`未安装工具 (${data.missingClis.length}): ${data.missingClis.join(', ')}`] : []),
              ]
            : [`原生工具: ${data.clis.join(', ')}`]),
          '查看某一款的详细模型与推理强度: hbus models <cli> [--refresh]',
          '',
          `已配置第三方渠道 (${data.providers.length}):`,
          ...data.providers.map((p) => `  - ${p.id} [${(p.types ?? []).join(',')}]: ${(p.models ?? []).join(', ') || '(未配置)'}`),
        ];
        print(data, lines.join('\n'));
        return 0;
      }
      print(data, formatModels(data));
      return 0;
    } catch (err) {
      io.err(`模型探测失败: ${err.message}`);
      const hint = authFixHint(cli, err.message, hintMap);
      if (hint) io.err(hint);
      return 1;
    }
  }

  if (cmd === 'ps') {
    const cwd = resolveCwd(flags, { fallbackNull: true });
    const psOpts = { all: Boolean(flags.all) };
    const renderOnce = async () => {
      const running = await isRunning();
      const data = running
        ? await withDaemon((c) => c.call('thread.list', { ...(cwd ? { cwd } : {}), ...callerMeta() }), { start: false })
        : { workspaces: [], threads: [], types: [] };
      return data;
    };
    if (!flags.watch) {
      const data = await renderOnce();
      print(data, formatPs(data, psOpts));
      return 0;
    }
    const interval = Math.max(500, Number(flags.interval) || 1500);
    await new Promise((resolveDone) => {
      const tick = async () => {
        try {
          const data = await renderOnce();
          process.stdout.write('\x1b[2J\x1b[H');
          io.out(`${formatPs(data, psOpts)}\n\n(每 ${interval / 1000}s 刷新，按 Ctrl+C 退出)`);
        } catch (e) {
          io.err(`ps refresh error: ${e.message}`);
        }
      };
      void tick();
      const t = setInterval(tick, interval);
      const stop = () => {
        clearInterval(t);
        resolveDone();
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    return 0;
  }

  if (cmd === 'run') {
    const prompt = await resolvePromptText(rest, flags);
    if (!prompt) {
      io.err('缺少任务内容：请提供提示词，或使用 --stdin / --file <路径>。');
      return 2;
    }
    const cwd = resolveCwd(flags);
    const rawWait = flags['sync-wait'] !== undefined ? flags['sync-wait'] : flags.wait;
    const waitSec = rawWait !== undefined ? Number(rawWait) : 90;
    const effectiveAsync = Boolean(flags.async) || (rawWait !== undefined && Number.isFinite(waitSec) && waitSec <= 0);
    const waitMs = effectiveAsync ? undefined : (Number.isFinite(waitSec) && waitSec > 0 ? waitSec * 1000 : 90_000);
    const timeoutMs = flags.timeout ? Number(flags.timeout) * 1000 : undefined;
    const rpcTimeoutMs = Math.max(900_000, (waitMs ?? 0) + 30_000);
    try {
      const res = await withDaemon((c) =>
        c.call(
          'run',
          {
            cwd,
            ...(flags.thread ? { thread: String(flags.thread) } : {}),
            ...(flags.topic ? { topic: String(flags.topic) } : {}),
            ...(flags.cli ? { cli: String(flags.cli) } : {}),
            ...(flags.role ? { role: String(flags.role) } : {}),
            ...(flags.model ? { model: String(flags.model) } : {}),
            ...(flags.effort ? { effort: String(flags.effort) } : {}),
            ...(flags.native || flags['clear-provider'] || flags.provider === ''
              ? { provider: null }
              : flags.provider && flags.provider !== true
                ? { provider: String(flags.provider) }
                : {}),
            ...(flags.dir ? { dir: String(flags.dir) } : {}),
            ...(flags.reset ? { reset: true } : {}),
            ...(effectiveAsync ? { async: true } : {}),
            ...(waitMs ? { waitMs } : {}),
            ...(timeoutMs ? { timeoutMs } : {}),
            prompt,
            ...callerMeta(),
          },
          { timeoutMs: rpcTimeoutMs },
        ),
      );
      print(res, formatRunResult(res));
      return 0;
    } catch (err) {
      io.err(`执行失败: ${err.message}`);
      const hint = authFixHint(flags.cli, err.message);
      if (hint) io.err(hint);
      return 1;
    }
  }

  if (cmd === 'fanout') {
    const cwd = resolveCwd(flags);
    const prompt = await resolvePromptText(rest, flags);
    let targets = [];
    if (flags['spec-file']) {
      targets = JSON.parse(readFileSync(resolve(String(flags['spec-file'])), 'utf8'));
    } else if (flags.targets) {
      targets = String(flags.targets)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((cli) => ({
          cli,
          ...(flags.role ? { role: String(flags.role) } : {}),
          ...(flags.model ? { model: String(flags.model) } : {}),
          ...(flags.effort ? { effort: String(flags.effort) } : {}),
          ...(flags.provider ? { provider: String(flags.provider) } : {}),
          ...(flags.dir ? { dir: String(flags.dir) } : {}),
        }));
    }
    if (!targets.length) {
      io.err('缺少并行目标：请指定 --targets claude,codex 或 --spec-file <json>。');
      return 2;
    }
    const rawWait = flags['sync-wait'] !== undefined ? flags['sync-wait'] : flags.wait;
    const waitSec = rawWait !== undefined ? Number(rawWait) : 180;
    const effectiveAsync = Boolean(flags.async) || (rawWait !== undefined && Number.isFinite(waitSec) && waitSec <= 0);
    const waitMs = effectiveAsync ? undefined : (Number.isFinite(waitSec) && waitSec > 0 ? waitSec * 1000 : 180_000);
    const timeoutMs = flags.timeout ? Number(flags.timeout) * 1000 : undefined;
    const rpcTimeoutMs = Math.max(900_000, (waitMs ?? 0) + 30_000);
    const res = await withDaemon((c) =>
      c.call(
        'fanout',
        {
          cwd,
          ...(flags.dir ? { dir: String(flags.dir) } : {}),
          prompt: prompt || undefined,
          targets,
          ...(effectiveAsync ? { async: true } : {}),
          ...(timeoutMs ? { timeoutMs } : {}),
          ...(waitMs ? { waitMs } : {}),
          ...callerMeta(),
        },
        { timeoutMs: rpcTimeoutMs },
      ),
    );
    print(res, formatFanoutResult(res));
    return res.failed > 0 && res.succeeded === 0 && res.running === 0 ? 1 : 0;
  }

  if (cmd === 'tail') {
    const target = rest[0] || flags.job || flags.topic || flags.thread;
    if (!target) {
      io.err('请指定 jobId、工作线主题名或 thread key。');
      return 2;
    }
    const mode = String(flags.mode || (flags.full ? 'full' : 'summary'));
    const cwd = resolveCwd(flags);
    const snap = await withDaemon(async (c) => {
      // Real jobIds always include '~' (workspace~thread-ts-rand), so check jobId first before thread key.
      const byJob = await c.call('tail', { jobId: target, mode, ...callerMeta() });
      if (byJob) return byJob;
      if (String(target).includes('~')) {
        try {
          return await c.call('tail', { thread: target, mode, ...callerMeta() });
        } catch {
          return null;
        }
      }
      return c.call('tail', { cwd, topic: target, mode, ...callerMeta() }).catch(() => null);
    });
    print(snap, formatTail(snap, mode, { full: Boolean(flags.full) }));
    return snap ? 0 : 1;
  }

  if (cmd === 'wait') {
    const jobIds = rest.length ? rest : null;
    const timeoutMs = (Number(flags.timeout) || 60) * 1000;
    const stallWarnMs = flags['stall-warn'] !== undefined ? Number(flags['stall-warn']) * 1000 : 120_000;
    const rpcTimeoutMs = Math.max(900_000, timeoutMs + 30_000);
    const res = await withDaemon((c) => c.call('wait', { jobIds, timeoutMs, stallWarnMs, ...callerMeta() }, { timeoutMs: rpcTimeoutMs }));
    const waitHint = res.reason === 'error' ? (res.authHint || authFixHint(res.cli, res.error)) : null;
    const summary =
      res.reason === 'done'
        ? `任务完成: ${res.jobId}\n${formatTail(res.snapshot, 'summary')}`
        : res.reason === 'error'
          ? `任务失败: ${res.jobId} — ${res.error}${waitHint && !String(res.error ?? '').includes(waitHint) ? `\n${waitHint}` : ''}\n${formatTail(res.snapshot, 'tools')}`
          : res.reason === 'stall'
            ? `静默预警: ${res.jobId} 长时间无进展\n${formatTail(res.snapshot, 'tools')}`
            : res.reason === 'empty'
              ? '当前没有在运行的目标任务。'
              : `等待超时，仍有 ${(res.active ?? []).length} 个任务在后台运行。`;
    print(res, summary);
    return res.reason === 'error' ? 1 : 0;
  }

  if (cmd === 'cancel') {
    const target = rest[0] || flags.topic || flags.thread;
    if (!target) {
      io.err('请指定要取消的任务或工作线名称。');
      return 2;
    }
    const cwd = resolveCwd(flags);
    const res = await withDaemon(async (c) => {
      if (flags.remove) {
        if (String(target).includes('~')) {
          try {
            return await c.call('thread.remove', { thread: target, ...callerMeta() });
          } catch (err) {
            if (!/unknown thread/i.test(err?.message ?? '')) throw err;
            return c.call('thread.remove', { jobId: target, ...callerMeta() });
          }
        }
        try {
          return await c.call('thread.remove', { cwd, topic: target, ...callerMeta() });
        } catch (err) {
          if (!/thread key|unknown thread/i.test(err?.message ?? '')) throw err;
          return c.call('thread.remove', { jobId: target, ...callerMeta() });
        }
      }
      // Try cancelling by exact jobId first (covers real jobIds with '~', waitingJobs, and cross-cwd tasks).
      try {
        return await c.call('thread.cancel', { jobId: target, ...callerMeta() });
      } catch (err) {
        if (!/unknown job/i.test(err?.message ?? '')) throw err;
      }
      if (String(target).includes('~')) return c.call('thread.cancel', { thread: target, ...callerMeta() });
      const byTopic = await c.call('thread.list', { cwd, ...callerMeta() });
      const found = (byTopic.threads ?? []).find(
        (t) => t.topic === target || t.id === target || t.activity?.jobId === target || (t.waitingJobs ?? []).some((w) => w.jobId === target),
      );
      if (!found) throw new Error(`未找到匹配的工作线或任务: ${target}`);
      const isJob = found.activity?.jobId === target || (found.waitingJobs ?? []).some((w) => w.jobId === target);
      return c.call('thread.cancel', { thread: found.key, jobId: isJob ? target : undefined, ...callerMeta() });
    });
    print(res, flags.remove ? `已移除工作线: ${res?.removed || target}` : `已发送取消信号: ${target}`);
    return 0;
  }

  if (cmd === 'recover') {
    const target = rest[0] || flags.topic || flags.thread;
    if (!target) {
      io.err('请指定要解除熔断的工作线主题名或 thread key。');
      return 2;
    }
    const cwd = resolveCwd(flags);
    const res = await withDaemon((c) =>
      c.call('thread.recover', String(target).includes('~') ? { thread: target, ...callerMeta() } : { cwd, topic: target, ...callerMeta() }),
    );
    print(res, `已恢复工作线: ${res?.agent || target}（已清除不稳定熔断状态）`);
    return 0;
  }

  if (cmd === 'provider') {
    return runProviderCli({ rest, flags, io, print, withDaemon, callerMeta, readStdin: readStdinText });
  }

  if (cmd === 'thread') {
    const sub = rest[0] || '';
    const target = rest[1] || flags.thread || flags.topic;
    if (!sub) {
      io.out(subHelpText('thread'));
      return 0;
    }
    if (sub === 'show' || sub === 'get') {
      if (!target) {
        io.err('请指定要查看的工作线主题名或 thread key，例如: hbus thread show api-fix');
        return 2;
      }
      const res = await withDaemon((c) => c.call('thread.get', { ...targetSpecOf(target, flags), ...callerMeta() }));
      print(res, formatThreadDetail(res));
      return 0;
    }
    if (sub === 'update' || sub === 'edit' || sub === 'set') {
      if (!target) {
        io.err('请指定要修改的工作线主题名或 thread key，例如: hbus thread update api-fix --native');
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
      print(res, `已更新工作线配置:\n${formatThreadDetail(res)}`);
      return 0;
    }
    if (sub === 'reset' || sub === 'new') {
      if (!target) {
        io.err('请指定要重置上下文的工作线主题名或 thread key。');
        return 2;
      }
      const res = await withDaemon((c) => c.call('thread.new', { ...targetSpecOf(target, flags), ...callerMeta() }));
      print(res, `已重置工作线上下文: ${res.thread} (新会话: ${res.sessionId || '将在下次派活时建立'})`);
      return 0;
    }
    if (sub === 'probe') {
      if (!target) {
        io.err('请指定要探活的工作线主题名或 thread key。');
        return 2;
      }
      const timeoutMs = flags.timeout ? Number(flags.timeout) * 1000 : undefined;
      const res = await withDaemon((c) =>
        c.call('thread.probe', { ...targetSpecOf(target, flags), ...(timeoutMs ? { timeoutMs } : {}), ...callerMeta() }),
      );
      print(res, `探活完成: ${res?.agent || target}${res?.ok === false ? ` (失败: ${res.error || 'unknown'})` : ' (正常)'}`);
      return res?.ok === false ? 1 : 0;
    }
    io.err(`未知 thread 子命令: ${sub}。运行 "hbus thread --help" 查看可用子命令。`);
    return 2;
  }

  if (cmd === 'transcript') {
    const target = rest[0] || flags.thread || flags.topic;
    if (!target) {
      io.err('请指定要查看对话历史的工作线主题名或 thread key。');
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

  if (cmd === 'queue') {
    const knownSubs = new Set(['list', 'show', 'clear', 'promote']);
    const hasSub = knownSubs.has(rest[0]);
    const sub = hasSub ? rest[0] : 'list';
    const target = hasSub ? (rest[1] || flags.thread || flags.topic) : (rest[0] || flags.thread || flags.topic);
    if (!target) {
      io.err('请指定要查看或管理排队的工作线主题名或 thread key，例如: hbus queue list api-fix');
      return 2;
    }
    if (sub === 'list' || sub === 'show') {
      const res = await withDaemon((c) => c.call('thread.queue', { ...targetSpecOf(target, flags), ...callerMeta() }));
      print(res, formatQueue(res));
      return 0;
    }
    if (sub === 'clear') {
      const res = await withDaemon((c) => c.call('thread.queue.clear', { ...targetSpecOf(target, flags), ...callerMeta() }));
      print(res, `已清空工作线 ${res.thread} 的排队任务 (共清除 ${res.removed?.cleared ?? 0} 条)。`);
      return 0;
    }
    if (sub === 'promote') {
      const jobId = rest[2] || flags.job || flags.jobId;
      if (!jobId) {
        io.err('请指定要置顶的排队 jobId，例如: hbus queue promote api-fix <jobId>');
        return 2;
      }
      const res = await withDaemon((c) =>
        c.call('thread.promote', { ...targetSpecOf(target, flags), jobId: String(jobId), ...callerMeta() }),
      );
      print(res, res.moved ? `已将任务 ${jobId} 置顶优先执行。` : `未移动任务 ${jobId}（可能不在队列中或已在队首）。`);
      return 0;
    }
  }

  if (cmd === 'role') {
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
      const id = rest[1] || (flags.id && flags.id !== true ? String(flags.id) : '');
      if (!id) {
        io.err('请指定角色 id，例如: hbus role add auditor --name 审计员 --prompt "负责安全审计"');
        return 2;
      }
      let promptText = flags.prompt && flags.prompt !== true ? String(flags.prompt) : '';
      if (!promptText && (flags.file || flags.stdin || rest.length > 2)) {
        promptText = await resolvePromptText(rest.slice(2), flags);
      }
      if (!promptText.trim()) {
        io.err('请提供角色提示词内容（--prompt <文本>、--file <路径> 或 --stdin）。');
        return 2;
      }
      const spec = {
        id: String(id),
        name: flags.name && flags.name !== true ? String(flags.name) : String(id),
        role: flags.role && flags.role !== true ? String(flags.role) : '',
        dir: flags.dir && flags.dir !== true ? String(flags.dir) : '.',
        type: flags.cli && flags.cli !== true ? String(flags.cli) : '',
        model: flags.model && flags.model !== true ? String(flags.model) : '',
        prompt: promptText,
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

  if (cmd === 'ui') {
    const rawPort = flags.port !== undefined && flags.port !== true ? flags.port : process.env.BACKEND_PORT ?? 8787;
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      io.err(`无效端口号: "${rawPort}"，请指定 1-65535 之间的整数，例如: hbus ui --port 8788`);
      return 2;
    }
    const serverScript = locateScript(join('packages', 'backend', 'src', 'server.mjs'), join('..', 'backend', 'src', 'server.mjs'));
    if (!existsSync(serverScript)) {
      io.err(`找不到本地网关入口: ${serverScript}`);
      return 1;
    }
    const url = `http://127.0.0.1:${port}`;
    if (await isHarnessBusDashboardListening(port)) {
      io.out(`Harness Bus 本地仪表盘已在运行: ${url}`);
      if (!flags['no-open']) openBrowser(url);
      return 0;
    }
    const child = spawn(process.execPath, [serverScript], {
      env: { ...process.env, BACKEND_PORT: String(port), SERVE_WEB_DIST: '1' },
      stdio: 'inherit',
    });
    let exitedEarly = null;
    const exitPromise = new Promise((resolveCode) => {
      child.once('exit', (code) => {
        exitedEarly = code ?? 1;
        resolveCode(exitedEarly);
      });
    });
    let ready = false;
    const deadline = Date.now() + 5000;
    while (exitedEarly === null && Date.now() < deadline) {
      if (await checkTcpPortOpen(port)) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    if (exitedEarly !== null) return exitedEarly;
    if (ready) {
      io.out(`Harness Bus 本地仪表盘已启动: ${url}  (按 Ctrl+C 停止)`);
      if (!flags['no-open']) openBrowser(url);
    }
    return exitPromise;
  }

  if (cmd === 'logs') {
    const lines = Number(flags.lines || flags.n || 80);
    if (!(await isRunning())) {
      const off = readOfflineDaemonLog(lines);
      const payload = { running: false, ...off };
      const body = off.lines.length
        ? `(守护进程当前未运行，以下为本地日志文件 ${off.file} 末尾 ${off.lines.length} 行)\n${off.lines.join('\n')}`
        : `(守护进程当前未运行，且本地暂无日志内容: ${off.file})`;
      print(payload, body);
      return 0;
    }
    const res = await withDaemon((c) => c.call('logs', { lines, ...callerMeta() }), { start: false });
    print(res, res.lines.length ? res.lines.join('\n') : `(暂无日志: ${res.file})`);
    return 0;
  }

  if (cmd === 'restart') {
    const script = join(AGENTD_ROOT, 'scripts', 'restart-daemon.mjs');
    const r = spawnSync(process.execPath, [script], { stdio: 'inherit', env: process.env });
    return r.status ?? 0;
  }

  if (cmd === 'stop') {
    const running = await isRunning();
    if (!running) {
      io.out('守护进程当前未运行。');
      return 0;
    }
    const res = await withDaemon((c) => c.call('daemon.shutdown', { ...callerMeta() }), { start: false });
    print(res, `守护进程正在停止 (pid ${res.pid})。`);
    return 0;
  }

  if (cmd === 'upgrade' || cmd === 'update') {
    const currentVersion = readCurrentVersion();
    if (flags.check) {
      const checkRes = await checkForUpdate({ currentVersion, force: true, timeoutMs: 4000 });
      if (!checkRes.ok) {
        print(checkRes, `无法连接 npm 仓库检查更新 (${checkRes.error})；当前本地版本: ${currentVersion}`);
        return 1;
      }
      print(
        checkRes,
        checkRes.hasUpdate
          ? `发现新版本 ${checkRes.latest}（当前 ${currentVersion}）。运行 "hbus upgrade" 即可一键升级并刷新技能（保留个人选型手册）。`
          : `当前已是最新版本 (${currentVersion})。`,
      );
      return 0;
    }

    const isSourceCheckout = existsSync(join(MONO_ROOT, 'scripts', 'build-release.mjs'));
    if (isSourceCheckout && !flags.force) {
      const payload = { ok: true, skipped: 'source-checkout', current: currentVersion };
      print(payload, `当前在源码仓库中运行 (${currentVersion})，请通过 git pull 与本地构建更新；如需强制执行 npm 全局安装，请加 --force。`);
      return 0;
    }

    const daemonWasRunning = await isRunning();
    if (daemonWasRunning && !flags.force) {
      try {
        const list = await withDaemon((c) => c.call('thread.list', { ...callerMeta() }), { start: false });
        const busy = (list.threads ?? []).filter((t) => t.busy || (t.waiting ?? 0) > 0);
        if (busy.length) {
          const names = busy.map((t) => `${t.topic || t.id}(${t.type})`).join(', ');
          io.err(`当前仍有 ${busy.length} 条工作线正在运行或排队: ${names}\n为避免中断任务已暂停升级，请等待完成后重试，或加 --force 强制升级。`);
          return 1;
        }
      } catch {
      }
    }

    const explicitTarget = typeof flags.tag === 'string' ? flags.tag : typeof flags.to === 'string' ? flags.to : null;
    let target = explicitTarget || 'latest';
    if (!explicitTarget) {
      const checkRes = await checkForUpdate({ currentVersion, force: true, timeoutMs: 4000 });
      if (checkRes.ok && !checkRes.hasUpdate && !flags.force) {
        const skillRows = installSkills({ resetCustom: Boolean(flags['reset-custom'] || flags['reset-routing']) });
        print(
          { ok: true, upgraded: false, current: currentVersion, latest: checkRes.latest, skills: skillRows },
          `当前已是最新版本 (${currentVersion})，已同步官方主技能、默认路由表与实战手册（个人 custom.md 已保留）。`,
        );
        return 0;
      }
      if (checkRes.ok && checkRes.latest) target = checkRes.latest;
    }

    if (!/^[0-9A-Za-z._-]+$/.test(target)) {
      io.err(`非法版本号或标签: ${target}`);
      return 2;
    }

    io.out(`正在从 npm 安装 ${PACKAGE_NAME}@${target} ...`);
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const inst = spawnSync(npmBin, ['install', '-g', `${PACKAGE_NAME}@${target}`], {
      stdio: 'inherit',
      shell: process.platform === 'win32',
      env: process.env,
    });
    if (inst.status !== 0) {
      io.err(`npm 全局安装失败（退出码 ${inst.status ?? 1}），请检查网络或权限后重试。`);
      return inst.status ?? 1;
    }

    if (target !== 'latest') {
      try {
        writeUpdateCache({ checkedAt: Date.now(), latest: target });
      } catch {
      }
    }

    const hbusBin = process.platform === 'win32' ? 'hbus.cmd' : 'hbus';
    const wantResetCustom = Boolean(flags['reset-custom'] || flags['reset-routing']);
    // Restart the old daemon first so the upgraded hbus init connects to the matching protocol version.
    if (daemonWasRunning) {
      spawnSync(hbusBin, ['restart'], {
        stdio: 'inherit',
        shell: process.platform === 'win32',
        env: { ...process.env, HBUS_NO_UPDATE_CHECK: '1' },
      });
    }

    const initArgs = ['init', ...(wantResetCustom ? ['--reset-custom'] : [])];
    const initRun = spawnSync(hbusBin, initArgs, {
      stdio: 'inherit',
      shell: process.platform === 'win32',
      env: { ...process.env, HBUS_NO_UPDATE_CHECK: '1' },
    });
    // Only fall back to in-process installSkills if the newly installed binary itself could not be spawned;
    // never overwrite upgraded skills with the old process's bundled copies on daemon/protocol errors.
    if (initRun.error) {
      installSkills({ resetCustom: wantResetCustom });
    }

    io.out(
      `✓ Harness Bus 已升级至 ${target}，官方技能与默认选型/实战手册已刷新，${wantResetCustom ? '个人 custom.md 已重置。' : '个人 custom.md 已保留。'}`,
    );
    return 0;
  }

  if (cmd === 'uninstall') {
    const removed = uninstallSkills({
      onlyTargets: flags.targets ? String(flags.targets).split(',').map((s) => s.trim()).filter(Boolean) : null,
      purgeCustom: Boolean(flags.force),
    });
    let stopped = false;
    if (await isRunning()) {
      try {
        await withDaemon((c) => c.call('daemon.shutdown', { ...callerMeta() }), { start: false });
        stopped = true;
      } catch {
      }
    }
    const payload = { skills: removed, daemonStopped: stopped };
    const lines = [
      '=== Harness Bus 无痕清理完成 ===',
      ...removed
        .filter((r) => r.removed)
        .map((r) =>
          r.customPreserved
            ? `  ✓ 已移除官方技能: ${r.label}（已保留个人偏好 ${r.customFile}；如需一并删除请加 --force）`
            : `  ✓ 已移除技能: ${r.label} -> ${r.skillFile}`,
        ),
      ...(removed.every((r) => !r.removed) ? ['  · 未发现已分发的技能文件'] : []),
      stopped ? '  ✓ 已停止后台守护进程' : '  · 后台守护进程未运行或存在忙碌任务',
    ];
    print(payload, lines.join('\n'));
    return 0;
  }

  io.err(`未知子命令: "${cmd}"。运行 "hbus --help" 查看可用命令。`);
  return 2;
}
