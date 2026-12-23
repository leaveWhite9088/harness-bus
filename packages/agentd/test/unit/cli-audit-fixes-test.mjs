import '../lib/isolate.mjs';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROTOCOL, connect } from '../../client/index.mjs';
import { atomicWriteText, maxPositionals, parseArgv, winCmdSpec } from '../../cli/common.mjs';
import { formatDoctorCliLines, isDaemonStale, parseGitVersion, probeGitWorktreeSupport } from '../../cli/doctor.mjs';
import { formatPs } from '../../cli/format.mjs';
import { runCli } from '../../cli/index.mjs';
import { buildInitOnboarding, hasActiveDeviceLogin } from '../../cli/init.mjs';
import { installSkills, PLAYBOOKS_SOURCE } from '../../cli/skill-install.mjs';
import { pool } from '../../core/pool/index.mjs';
import { initThreads, listWorkspaces, removeThread, resetThreadsForTest, resolveThread } from '../../core/threads/index.mjs';
import { boot } from '../../daemon/agentd.mjs';
import { parseJson, runHbus, withEnv, withTmp, writeBinWrapper } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

async function captureCli(argv) {
  const out = [];
  const err = [];
  const code = await runCli(argv, { out: (s) => out.push(String(s)), err: (s) => err.push(String(s)) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

console.log('\n=== CLI & client audit fixes, foolproof UX & split regressions ===\n');

// 1. P1-1: hasActiveDeviceLogin real `state` schema, isDaemonStale protocol check, summarizePendingTools multi-category merge
{
  check(
    'hasActiveDeviceLogin inspects real a.state (starting/waiting) and ignores legacy broken a.status',
    hasActiveDeviceLogin({ attempts: [{ cli: 'codex', state: 'waiting' }] }) === true &&
      hasActiveDeviceLogin({ attempts: [{ cli: 'codex', state: 'starting' }] }) === true &&
      hasActiveDeviceLogin({ attempt: { cli: 'codex', state: 'waiting' } }) === true &&
      hasActiveDeviceLogin({ attempts: [{ cli: 'codex', state: 'succeeded' }] }) === false &&
      hasActiveDeviceLogin({ attempts: [{ cli: 'codex', status: 'waiting' }] }) === false,
  );

  check(
    'isDaemonStale flags protocol mismatch even when daemon version matches or exceeds current CLI',
    isDaemonStale({ protocol: PROTOCOL + 1, version: '9.9.9', types: [] }, '0.2.12') === true &&
      isDaemonStale({ protocol: PROTOCOL - 1, version: '0.2.12', types: [] }, '0.2.12') === true &&
      isDaemonStale({ version: '0.2.12', types: [] }, '0.2.12') === true,
  );

  const combinedOb = buildInitOnboarding({
    ready: [],
    auth: {
      results: [
        { type: 'claude', label: 'Claude Code', installed: false, readiness: 'not-installed', supportsProvider: true },
        { type: 'codex', label: 'Codex', installed: true, readiness: 'unconfigured', supportsProvider: true, login: 'codex login' },
        { type: 'kimi', label: 'Kimi Code', installed: true, readiness: 'unknown', supportsProvider: true },
      ],
    },
    rows: [
      {
        type: 'claude',
        label: 'Claude Code',
        status: 'missing',
        adapter: '@agentclientprotocol/claude-agent-acp',
        native: { name: 'claude', installed: true, required: true },
        packages: [{ name: '@agentclientprotocol/claude-agent-acp', status: 'missing' }],
      },
      { type: 'dsh', label: 'DeepSeek Harness', status: 'broken', packages: [{ name: 'dsh', status: 'broken' }] },
      { type: 'codex', label: 'Codex', status: 'ok', packages: [] },
      { type: 'kimi', label: 'Kimi Code', status: 'ok', packages: [] },
    ],
    adapterRows: [
      {
        type: 'claude',
        label: 'Claude Code',
        status: 'missing',
        adapter: '@agentclientprotocol/claude-agent-acp',
        native: { name: 'claude', installed: true, required: true },
        packages: [{ name: '@agentclientprotocol/claude-agent-acp', status: 'missing' }],
      },
    ],
    providers: [],
    nativeReady: () => false,
  });
  check(
    'summarizePendingTools combines adapter, broken, unconfigured, and unknown categories in askConfigure instead of dropping later ones',
    combinedOb.mode === 'configure' &&
      Boolean(combinedOb.askConfigure?.includes('Claude Code')) &&
      Boolean(combinedOb.askConfigure?.includes('DeepSeek Harness')) &&
      Boolean(combinedOb.askConfigure?.includes('Codex')) &&
      Boolean(combinedOb.askConfigure?.includes('Kimi Code')),
    JSON.stringify(combinedOb),
  );
}

// 2. P1-1 live protocol-mismatch recovery in hbus init & daemonError non-misleading heading
await withTmp('hbus-init-proto-', async (tmp) => {
  const mockScript = join(tmp, 'mock-proto-daemon.mjs');
  writeFileSync(
    mockScript,
    `import net from 'node:net';
const cfg = JSON.parse(process.argv[2] || '{}');
const srv = net.createServer((sock) => {
  sock.on('error', () => {});
  let buf = '';
  let sockHello = 0;
  sock.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    for (;;) {
      const idx = buf.indexOf('\\n');
      if (idx < 0) break;
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const req = JSON.parse(line);
      const reply = (payload) => {
        if (!sock.destroyed && sock.writable) sock.write(JSON.stringify({ id: req.id, ...payload }) + '\\n');
      };
      if (req.op === 'hello') {
        sockHello += 1;
        if (cfg.failSecondHelloOnConn && sockHello === 2) {
          reply({ ok: false, error: 'transient hello failure' });
          continue;
        }
        reply({ ok: true, result: { protocol: cfg.protocol ?? 999, version: '0.1.0', epoch: 'old', pid: process.pid, startedAt: '2026-01-01T00:00:00Z', threads: [], types: [], clis: [] } });
      } else if (req.op === 'auth.login.status') {
        reply({ ok: true, result: { attempts: cfg.loginWaiting ? [{ cli: 'codex', state: 'waiting' }] : [] } });
      } else if (req.op === 'daemon.shutdown') {
        if (cfg.refuseShutdown) {
          reply({ ok: false, error: 'still busy' });
        } else {
          reply({ ok: true, result: { stopping: true, pid: process.pid } });
          setTimeout(() => { try { srv.close(); } catch {} process.exit(0); }, 80);
        }
      } else {
        reply({ ok: false, error: 'unsupported ' + req.op });
      }
    }
  });
});
srv.listen(0, '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ port: srv.address().port, pid: process.pid }) + '\\n');
});
`,
  );

  const spawnMock = (cfg) =>
    new Promise((resolveMock, rejectMock) => {
      const child = spawn(process.execPath, [mockScript, JSON.stringify(cfg)], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (chunk) => {
        out += chunk.toString('utf8');
        const idx = out.indexOf('\n');
        if (idx >= 0) resolveMock({ child, ...JSON.parse(out.slice(0, idx)) });
      });
      child.once('error', rejectMock);
      child.once('exit', (code) => {
        if (!out.includes('\n')) rejectMock(new Error(`mock exited early: ${code}`));
      });
    });

  const dataDir = join(tmp, 'data-recover');
  const home = join(tmp, 'home');
  const emptyNm = join(tmp, 'empty-nm');
  mkdirSync(home, { recursive: true });
  mkdirSync(emptyNm, { recursive: true });
  const baseEnv = { HOME: home, USERPROFILE: home, AGENTD_NODE_MODULES: emptyNm, AGENTD_BIN_PATH: '', AGENTD_PIPE: '' };

  const protoMock = await spawnMock({ protocol: PROTOCOL + 50 });
  const envRecover = { ...baseEnv, AGENTD_PORT: String(protoMock.port) };
  try {
    const res = runHbus(['init', '--targets', 'shared', '--json'], { dataDir, env: envRecover });
    const parsed = parseJson(res.stdout);
    check(
      'hbus init auto-restarts protocol-mismatched idle daemon instead of aborting with exit 1',
      res.status === 0 &&
        parsed?.ok === true &&
        parsed?.daemon?.refreshed === true &&
        parsed?.daemon?.protocol === PROTOCOL &&
        parsed?.daemon?.pid !== protoMock.pid,
      JSON.stringify({ status: res.status, stderr: res.stderr, daemon: parsed?.daemon }),
    );
  } finally {
    if (protoMock.child.exitCode === null) protoMock.child.kill();
    runHbus(['stop'], { dataDir, env: envRecover });
  }

  const busyDataDir = join(tmp, 'data-daemon-err');
  const busyProtoMock = await spawnMock({ protocol: PROTOCOL + 50, refuseShutdown: true });
  const envBusy = { ...baseEnv, AGENTD_PORT: String(busyProtoMock.port) };
  try {
    const errRes = runHbus(['init', '--targets', 'shared'], { dataDir: busyDataDir, env: envBusy });
    check(
      'hbus init does not print misleading "已就绪原生工具 (0)" when daemon self-check fails',
      errRes.status === 1 &&
        errRes.stdout.includes('守护进程自检失败') &&
        !errRes.stdout.includes('已就绪原生工具 (0)'),
      errRes.stdout,
    );
  } finally {
    busyProtoMock.child.kill();
    await new Promise((r) => busyProtoMock.child.once('exit', r));
  }

  const loginMismatchDir = join(tmp, 'data-proto-login');
  const loginMismatchMock = await spawnMock({ protocol: PROTOCOL + 50, loginWaiting: true, failSecondHelloOnConn: true });
  const envLoginMismatch = { ...baseEnv, AGENTD_PORT: String(loginMismatchMock.port) };
  try {
    const loginTextRes = runHbus(['init', '--targets', 'shared'], { dataDir: loginMismatchDir, env: envLoginMismatch });
    const loginJsonRes = runHbus(['init', '--targets', 'shared', '--json'], { dataDir: loginMismatchDir, env: envLoginMismatch });
    const loginJson = parseJson(loginJsonRes.stdout);
    check(
      'hbus init safely falls back to protocol-mismatch pid/version without crashing when active device login blocks restart and second hello fails',
      loginTextRes.status === 0 &&
        loginTextRes.stdout.includes(`pid ${loginMismatchMock.pid}`) &&
        loginJsonRes.status === 0 &&
        loginJson?.daemon?.stale === true &&
        loginJson?.daemon?.pid === loginMismatchMock.pid &&
        loginJson?.daemon?.protocol === PROTOCOL + 50 &&
        loginMismatchMock.child.exitCode === null,
      JSON.stringify({ textStatus: loginTextRes.status, jsonStatus: loginJsonRes.status, daemon: loginJson?.daemon, stderr: loginJsonRes.stderr }),
    );
  } finally {
    loginMismatchMock.child.kill();
    await new Promise((r) => loginMismatchMock.child.once('exit', r));
  }
});

// 3. Boolean coercion, winCmdSpec slash normalization, prototype-safe maxPositionals, atomicWriteText cleanup
{
  const pBools = parseArgv(['uninstall', '--force=no', '--json=off']);
  const pTruthy = parseArgv(['uninstall', '--force=yes', '--json=on']);
  const pBad = parseArgv(['uninstall', '--force=maybe']);
  const badRun = await captureCli(['uninstall', '--force=maybe']);
  const badJsonRun = await captureCli(['uninstall', '--force=maybe', '--json']);
  check(
    'parseArgv coerces true/false/1/0/yes/no/on/off and rejects invalid booleans like --force=maybe with exit 2',
    pBools.flags.force === false &&
      pBools.flags.json === false &&
      pTruthy.flags.force === true &&
      pTruthy.flags.json === true &&
      pBad.invalidBoolFlags.length === 1 &&
      badRun.code === 2 &&
      badRun.err.includes('--force') &&
      badJsonRun.code === 2 &&
      parseJson(badJsonRun.out)?.ok === false,
    JSON.stringify({ pBools, pTruthy, badRun, badJsonRun }),
  );

  const slashSpec = winCmdSpec('C:/Program Files/nodejs/npm.cmd', ['view', 'pkg'], 'win32');
  check(
    'winCmdSpec normalizes forward slashes to backslashes for Windows .cmd/.bat paths',
    slashSpec.windowsVerbatimArguments === true &&
      slashSpec.args[3].includes('C:\\Program Files\\nodejs\\npm.cmd') &&
      !slashSpec.args[3].includes('C:/Program'),
    JSON.stringify(slashSpec),
  );

  const protoQueueArity = maxPositionals('thread', ['queue', 'toString']);
  const protoSubArity = maxPositionals('thread', ['toString']);
  check(
    'maxPositionals guards Object.prototype keys in queue and subcommand lookup',
    protoQueueArity === 2 && protoSubArity === undefined,
    JSON.stringify({ protoQueueArity, protoSubArity }),
  );

  await withTmp('hbus-atomic-', (tmp) => {
    const dirTarget = join(tmp, 'occupied-dir');
    mkdirSync(dirTarget, { recursive: true });
    let threw = false;
    try {
      atomicWriteText(dirTarget, 'hello');
    } catch {
      threw = true;
    }
    const okFile = join(tmp, 'ok.txt');
    atomicWriteText(okFile, 'content-ok');
    const leftovers = existsSync(tmp) ? readFileSync(okFile, 'utf8') : '';
    check(
      'atomicWriteText writes cleanly and cleans up temp files on failure',
      threw && leftovers === 'content-ok',
    );
  });

  const updateSrc = readFileSync(join(ROOT, 'cli', 'update.mjs'), 'utf8');
  check(
    'cli/update.mjs uses winCmdSpec instead of shell:true',
    updateSrc.includes('winCmdSpec(') && !updateSrc.includes('shell:'),
  );
}

// 4. Strict numeric validation, missing --file, silent prompt discard, fanout --spec-file validation
await withTmp('hbus-validation-', async (tmp) => {
  const promptFile = join(tmp, 'prompt.txt');
  writeFileSync(promptFile, 'real prompt body', 'utf8');
  const nullSpec = join(tmp, 'null-spec.json');
  writeFileSync(nullSpec, JSON.stringify([null]), 'utf8');
  const numSpec = join(tmp, 'num-spec.json');
  writeFileSync(numSpec, JSON.stringify([123]), 'utf8');
  const arrSpec = join(tmp, 'arr-spec.json');
  writeFileSync(arrSpec, JSON.stringify([[]]), 'utf8');
  const missingFile = join(tmp, 'does-not-exist.txt');

  const invalidCases = [
    ['run --timeout 30s', ['run', '--timeout', '30s', 'hi']],
    ['run --timeout 0', ['run', '--timeout', '0', 'hi']],
    ['run --sync-wait abc', ['run', '--sync-wait', 'abc', 'hi']],
    ['run --wait -1', ['run', '--wait', '-1', 'hi']],
    ['fanout --timeout 5m', ['fanout', '--targets', 'codex', '--timeout', '5m', 'hi']],
    ['wait --timeout 30s', ['wait', '--timeout', '30s']],
    ['wait --timeout -1', ['wait', '--timeout', '-1']],
    ['wait --stall-warn 2m', ['wait', '--stall-warn', '2m']],
    ['ps --interval 5s', ['ps', '--interval', '5s']],
    ['ps --interval 0', ['ps', '--interval', '0']],
    ['logs -n abc', ['logs', '-n', 'abc']],
    ['logs --lines 0', ['logs', '--lines', '0']],
    ['stats --days 7d', ['stats', '--days', '7d']],
    ['stats --limit -2', ['stats', '--limit', '-2']],
    ['thread probe --timeout 30s', ['thread', 'probe', 'api', '--timeout', '30s']],
    ['thread transcript --limit abc', ['thread', 'transcript', 'api', '--limit', 'abc']],
    ['thread transcript --after -1', ['thread', 'transcript', 'api', '--after', '-1']],
    ['ui --port 0x50', ['ui', '--port', '0x50', '--no-open']],
    ['fanout --spec-file [null]', ['fanout', '--spec-file', nullSpec, 'hi']],
    ['fanout --spec-file [123]', ['fanout', '--spec-file', numSpec, 'hi']],
    ['fanout --spec-file [[]]', ['fanout', '--spec-file', arrSpec, 'hi']],
    ['run missing --file', ['run', '--file', missingFile]],
    ['fanout missing --file', ['fanout', '--targets', 'codex', '--file', missingFile]],
    ['role add missing --file', ['role', 'add', 'demo', '--file', missingFile]],
    ['run --file + positional prompt', ['run', '--file', promptFile, 'inspect this']],
    ['run --stdin + positional prompt', ['run', '--stdin', 'inspect this']],
    ['run --file + --stdin', ['run', '--file', promptFile, '--stdin']],
    ['role add --prompt + --file', ['role', 'add', 'demo', '--prompt', 'hello', '--file', promptFile]],
    ['thread isolation show --reset', ['thread', 'isolation', 'show', '--reset']],
    ['thread isolation show --symlink-dirs', ['thread', 'isolation', 'show', '--symlink-dirs', 'node_modules']],
    ['thread isolation (default show) --setup', ['thread', 'isolation', '--setup', 'echo hi']],
    ['thread isolation reset --setup', ['thread', 'isolation', 'reset', '--setup', 'echo hi']],
    ['thread isolation set --reset', ['thread', 'isolation', 'set', '--reset']],
    ['thread isolation set --setup + --clear-setup', ['thread', 'isolation', 'set', '--setup', 'echo hi', '--clear-setup']],
    ['run --provider + --native', ['run', '--provider', 'p1', '--native', 'hi']],
    ['fanout --provider + --native', ['fanout', '--targets', 'codex', '--provider', 'p1', '--native', 'hi']],
    ['thread update --provider + --native', ['thread', 'update', 'api', '--provider', 'p1', '--native']],
    ['thread update --model + --clear-model', ['thread', 'update', 'api', '--model', 'm1', '--clear-model']],
    ['thread update --role + --clear-role', ['thread', 'update', 'api', '--role', 'coder', '--clear-role']],
    ['thread update --effort + --clear-effort', ['thread', 'update', 'api', '--effort', 'high', '--clear-effort']],
    ['thread update --title + --clear-title', ['thread', 'update', 'api', '--title', 't', '--clear-title']],
    ['provider update --openai + --clear-openai', ['provider', 'update', 'p1', '--openai', 'https://a.test/v1', '--clear-openai']],
    ['provider update --anthropic + --clear-anthropic', ['provider', 'update', 'p1', '--anthropic', 'https://a.test/a', '--clear-anthropic']],
    ['provider update --base-url + --clear-openai', ['provider', 'update', 'p1', '--base-url', 'https://a.test/v1', '--clear-openai']],
    ['provider update --url + --clear-anthropic', ['provider', 'update', 'p1', '--url', 'https://a.test/anthropic', '--clear-anthropic']],
    ['provider update --base-url --protocol anthropic + --clear-anthropic', ['provider', 'update', 'p1', '--base-url', 'https://a.test/v1', '--protocol', 'anthropic', '--clear-anthropic']],
    ['provider add --protocol anthropic + --openai', ['provider', 'add', 'p1', '--protocol', 'anthropic', '--openai', 'https://a.test/v1', '--api-key', 'sk-test-123', '--models', 'm1']],
    ['provider add --protocol openai + --anthropic', ['provider', 'add', 'p1', '--protocol', 'openai', '--anthropic', 'https://a.test/a', '--api-key', 'sk-test-123', '--models', 'm1']],
    ['provider (default list) --openai', ['provider', '--openai', 'https://a.test/v1']],
    ['provider list --api-key', ['provider', 'list', '--api-key', 'sk-test-123']],
    ['provider list --discover', ['provider', 'list', '--discover']],
    ['provider list --models', ['provider', 'list', '--models', 'm1']],
    ['role (default list) --file', ['role', '--file', promptFile]],
    ['role list --prompt', ['role', 'list', '--prompt', 'hello']],
    ['doctor --cli bogus', ['doctor', '--cli', 'nonexistent-cli-xyz']],
  ];

  const failures = [];
  for (const [label, argv] of invalidCases) {
    const r = await captureCli(argv);
    if (r.code !== 2) failures.push({ label, code: r.code, err: r.err.slice(0, 160), out: r.out.slice(0, 160) });
  }
  const fileConflictMsg = (await captureCli(['run', '--file', promptFile, 'inspect this'])).err;
  check(
    `all ${invalidCases.length} invalid numeric/conflict/mismatch/missing-file cases reject cleanly with exit 2`,
    failures.length === 0 && fileConflictMsg.includes('提示词正文'),
    JSON.stringify(failures.slice(0, 5)),
  );
});

// 5. Subcommand suggestions, --json structured help (thread / provider help), defensive formatPs({ active: true })
{
  const suggestions = [
    ['worktree', 'hbus thread'],
    ['diff', 'hbus thread diff'],
    ['absorb', 'hbus thread absorb'],
    ['discard', 'hbus thread discard'],
    ['isolation', 'hbus thread isolation'],
    ['queue', 'hbus thread queue'],
    ['transcript', 'hbus thread transcript'],
    ['status', 'hbus ps'],
    ['login', 'hbus auth login'],
    ['threads', 'hbus ps'],
    ['providers', 'hbus provider list'],
    ['roles', 'hbus role list'],
    ['model', 'hbus models'],
    ['log', 'hbus logs'],
  ];
  const badSug = [];
  for (const [cmd, expected] of suggestions) {
    const r = await captureCli([cmd]);
    if (r.code !== 2 || !r.err.includes('未知子命令') || !r.err.includes(expected)) {
      badSug.push({ cmd, code: r.code, err: r.err });
    }
  }
  check('intuitive subcommand suggestion map guides all 14 aliases with exit 2', badSug.length === 0, JSON.stringify(badSug));

  const thJson = await captureCli(['thread', '--json']);
  const provHelpJson = await captureCli(['provider', 'help', '--json']);
  const thParsed = parseJson(thJson.out);
  const provParsed = parseJson(provHelpJson.out);
  check(
    'hbus thread --json and hbus provider help --json emit valid structured JSON instead of raw text',
    thJson.code === 0 &&
      thParsed?.ok === true &&
      thParsed?.command === 'thread' &&
      Array.isArray(thParsed?.subcommands) &&
      provHelpJson.code === 0 &&
      provParsed?.ok === true &&
      provParsed?.command === 'provider' &&
      Array.isArray(provParsed?.subcommands),
    JSON.stringify({ thJson, provHelpJson }),
  );

  const mixedPs = formatPs(
    {
      workspaces: [
        {
          id: 'ws',
          label: 'demo',
          threads: [
            { id: 't-busy', topic: 'busy-one', type: 'codex', busy: true, waiting: 0, alive: true, activity: { phase: 'tool', elapsedMs: 1000, idleMs: 100 } },
            { id: 't-idle', topic: 'idle-one', type: 'codex', busy: false, waiting: 0, alive: true },
          ],
        },
      ],
    },
    { active: true },
  );
  check(
    'formatPs({ active: true }) defensively excludes inactive threads',
    mixedPs.includes('busy-one') && !mixedPs.includes('idle-one'),
    mixedPs,
  );
}

// 6. Git worktree check in hbus doctor + doctor --cli filtering
{
  for (const [state, label] of [['unconfigured', '未配置'], ['offline', '离线'], ['online', '在线']]) {
    const serviceStatus = { state, detail: 'instance check', ...(state === 'online' ? { version: '1.2.3' } : {}) };
    const [line] = formatDoctorCliLines([{ type: 'omicos', kind: 'service', status: state, serviceStatus, packages: [] }]);
    check(`doctor identifies a read-only service as ${state} without login or install advice`,
      line.includes(`只读服务${label}`) && line.includes(serviceStatus.detail) && !/安装|登录|npm/.test(line) &&
      (state !== 'online' || line.includes('1.2.3')), line);
  }
  const vOld = parseGitVersion('git version 2.39.5 (Apple Git-154)');
  const vMin = parseGitVersion('git version 2.40.0');
  const vWin = parseGitVersion('git version 2.44.0.windows.1');
  const vNew = parseGitVersion('git version 3.1.2');
  const localGit = probeGitWorktreeSupport();
  check(
    'parseGitVersion and probeGitWorktreeSupport accurately evaluate Git 2.40+ worktree requirement',
    vOld?.supportsWorktree === false &&
      vOld?.version === '2.39.5' &&
      vMin?.supportsWorktree === true &&
      vWin?.supportsWorktree === true &&
      vNew?.supportsWorktree === true &&
      typeof localGit.installed === 'boolean' &&
      typeof localGit.supportsWorktree === 'boolean',
    JSON.stringify({ vOld, vMin, vWin, vNew, localGit }),
  );

  await withTmp('hbus-doc-git-', (tmp) => {
    const emptyNm = join(tmp, 'empty-nm');
    mkdirSync(emptyNm, { recursive: true });
    const env = { AGENTD_NODE_MODULES: emptyNm, AGENTD_BIN_PATH: '', AGENTD_PIPE: '', AGENTD_PORT: '' };
    const docFiltered = runHbus(['doctor', '--cli', 'codex', '--json'], { dataDir: join(tmp, 'd'), env });
    const docParsed = parseJson(docFiltered.stdout);
    const docText = runHbus(['doctor', '--cli', 'codex'], { dataDir: join(tmp, 'd'), env });
    check(
      'hbus doctor exposes git worktree readiness and honors --cli filter without --probe',
      docFiltered.status === 0 &&
        docParsed?.preflight?.rows?.length === 1 &&
        docParsed.preflight.rows[0].type === 'codex' &&
        typeof docParsed?.git?.installed === 'boolean' &&
        typeof docParsed?.git?.supportsWorktree === 'boolean' &&
        docText.status === 0 &&
        docText.stdout.includes('Git 工作树隔离:'),
      JSON.stringify({ status: docFiltered.status, rows: docParsed?.preflight?.rows?.length, git: docParsed?.git }),
    );
  });
}

// 7. skill-install symlink-safe legacy migration, accurate present flag, and uninstall second-run custom.md hint
await withTmp('hbus-skill-audit-', (tmp) => {
  const symHome = join(tmp, 'sym-home');
  const cfgSkills = join(symHome, '.gemini', 'config', 'skills', 'harness-bus');
  mkdirSync(join(symHome, '.gemini', 'config'), { recursive: true });
  mkdirSync(join(symHome, '.gemini', 'antigravity', 'skills'), { recursive: true });
  let linked = false;
  try {
    symlinkSync(join(symHome, '.gemini', 'config', 'skills'), join(symHome, '.gemini', 'antigravity', 'skills', 'link-check'), process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch {
  }
  const allRows = installSkills({ homeDir: symHome, env: {}, all: true });
  const undetectedInstalled = allRows.find((r) => r.id === 'codex');
  check(
    'installSkills({ all: true }) reports accurate present=false for undetected targets',
    Boolean(undetectedInstalled && undetectedInstalled.installed === true && undetectedInstalled.present === false),
    JSON.stringify(undetectedInstalled),
  );

  if (linked) {
    const symHome2 = join(tmp, 'sym-home2');
    mkdirSync(join(symHome2, '.gemini', 'config', 'skills', 'harness-bus', 'references'), { recursive: true });
    mkdirSync(join(symHome2, '.gemini', 'antigravity', 'skills'), { recursive: true });
    writeFileSync(join(symHome2, '.gemini', 'config', 'skills', 'harness-bus', 'references', 'custom.md'), '# Keep me\n', 'utf8');
    symlinkSync(
      join(symHome2, '.gemini', 'config', 'skills', 'harness-bus'),
      join(symHome2, '.gemini', 'antigravity', 'skills', 'harness-bus'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const agyRow = installSkills({ homeDir: symHome2, env: {}, onlyTargets: ['agy'] })[0];
    check(
      'migrateLegacySkill skips migration when legacyDir resolves to the same canonical path as skillDir',
      !agyRow.legacyAction &&
        existsSync(join(symHome2, '.gemini', 'config', 'skills', 'harness-bus', 'SKILL.md')) &&
        readFileSync(join(symHome2, '.gemini', 'config', 'skills', 'harness-bus', 'references', 'custom.md'), 'utf8') === '# Keep me\n',
      JSON.stringify({ agyRow, cfgSkills }),
    );
  }

  const unHome = join(tmp, 'un-home');
  mkdirSync(join(unHome, '.claude'), { recursive: true });
  installSkills({ homeDir: unHome, env: {}, onlyTargets: ['claude'] });
  writeFileSync(join(unHome, '.claude', 'skills', 'harness-bus', 'references', 'custom.md'), '# My Custom Preference\n', 'utf8');
  const unEnv = { HOME: unHome, USERPROFILE: unHome, AGENTD_PIPE: '', AGENTD_PORT: '' };
  const firstUn = runHbus(['uninstall', '--targets', 'claude'], { dataDir: join(tmp, 'un-data'), env: unEnv });
  const secondUn = runHbus(['uninstall', '--targets', 'claude'], { dataDir: join(tmp, 'un-data'), env: unEnv });
  check(
    'hbus uninstall second run explicitly reports preserved custom.md and --force option',
    firstUn.status === 0 &&
      secondUn.status === 0 &&
      secondUn.stdout.includes('custom.md') &&
      secondUn.stdout.includes('--force'),
    secondUn.stdout,
  );
});

// 8. client/connection.mjs silent stderr by default + AGENTD_DEBUG=1 opt-in + fail-fast when daemon crashes on boot
await withTmp('hbus-client-fastfail-', async (tmp) => {
  const crashDaemon = join(tmp, 'crash-daemon.mjs');
  writeFileSync(crashDaemon, 'process.exit(42);\n', 'utf8');
  const deadSock = net.createServer();
  await new Promise((r) => deadSock.listen(0, '127.0.0.1', r));
  const freePort = deadSock.address().port;
  await new Promise((r) => deadSock.close(r));

  const t0 = Date.now();
  let errMsg = '';
  try {
    await connect({
      spawnOnDemand: true,
      attempts: 40,
      delayMs: 150,
      endpoint: { host: '127.0.0.1', port: freePort },
      daemonPath: crashDaemon,
    });
  } catch (err) {
    errMsg = err?.message ?? String(err);
  }
  const elapsed = Date.now() - t0;
  check(
    'client connect() fails fast with hbus logs hint when spawned daemon exits non-zero immediately',
    elapsed < 3000 && errMsg.includes('code 42') && errMsg.includes('hbus logs'),
    JSON.stringify({ elapsed, errMsg }),
  );

  const quietDir = join(tmp, 'quiet-spawn');
  const debugDir = join(tmp, 'debug-spawn');
  const quietRes = runHbus(['list', '--json'], { dataDir: quietDir, env: { AGENTD_PIPE: '', AGENTD_PORT: '' } });
  runHbus(['stop'], { dataDir: quietDir, env: { AGENTD_PIPE: '', AGENTD_PORT: '' } });
  const debugRes = runHbus(['list', '--json'], { dataDir: debugDir, env: { AGENTD_DEBUG: '1', AGENTD_PIPE: '', AGENTD_PORT: '' } });
  runHbus(['stop'], { dataDir: debugDir, env: { AGENTD_PIPE: '', AGENTD_PORT: '' } });
  check(
    'client suppresses [agentd-client] stderr noise by default and emits it only with AGENTD_DEBUG=1',
    quietRes.status === 0 &&
      !quietRes.stderr.includes('[agentd-client]') &&
      debugRes.status === 0 &&
      debugRes.stderr.includes('[agentd-client] starting agentd in the background'),
    JSON.stringify({ quietStderr: quietRes.stderr, debugStderr: debugRes.stderr }),
  );
});

// 9. hbus upgrade --json captures npm diagnostics & surfaces non-zero restart warning
await withTmp('hbus-upgrade-diag-', async (tmp) => {
  const binDir = join(tmp, 'fake-bin');
  mkdirSync(binDir, { recursive: true });
  const fakeNpmScript = join(tmp, 'fake-npm.mjs');
  writeFileSync(
    fakeNpmScript,
    `if (process.env.FAKE_NPM_FAIL === '1') {
  process.stderr.write('npm ERR! EACCES permission denied\\n');
  process.exit(23);
}
process.exit(0);
`,
  );
  const fakeHbusScript = join(tmp, 'fake-hbus.mjs');
  writeFileSync(
    fakeHbusScript,
    `const sub = process.argv[2];
if (sub === 'restart') {
  if (process.env.FAKE_RESTART_STDOUT_ONLY === '1') {
    process.stdout.write('[restart] refused: still working on ws~busy\\n');
  } else {
    process.stderr.write('daemon busy cannot restart\\n');
  }
  process.exit(7);
}
process.exit(0);
`,
  );
  writeBinWrapper(binDir, 'npm', fakeNpmScript);
  writeBinWrapper(binDir, 'hbus', fakeHbusScript);
  const pathSep = process.platform === 'win32' ? ';' : ':';
  const fakePath = `${binDir}${pathSep}${process.env.PATH || ''}`;

  const failNpm = runHbus(['upgrade', '--force', '--to', '9.9.9', '--json'], {
    dataDir: join(tmp, 'd1'),
    env: { PATH: fakePath, FAKE_NPM_FAIL: '1', AGENTD_PIPE: '', AGENTD_PORT: '' },
  });
  const failNpmJson = parseJson(failNpm.stdout);
  check(
    'hbus upgrade --json pipes npm stderr/stdout into JSON payload on failure',
    failNpm.status === 23 &&
      failNpmJson?.ok === false &&
      failNpmJson?.npmExitCode === 23 &&
      Boolean(failNpmJson?.stderr?.includes('EACCES permission denied')),
    JSON.stringify({ status: failNpm.status, stdout: failNpm.stdout, stderr: failNpm.stderr }),
  );

  const mockSrv = net.createServer((sock) => {
    sock.on('error', () => {});
  });
  await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
  try {
    const port = mockSrv.address().port;
    const staleRestart = runHbus(['upgrade', '--force', '--to', '9.9.9', '--json'], {
      dataDir: join(tmp, 'd2'),
      env: { PATH: fakePath, FAKE_NPM_FAIL: '0', AGENTD_PORT: String(port), AGENTD_PIPE: '' },
    });
    const staleJson = parseJson(staleRestart.stdout);
    const staleRestartStdout = runHbus(['upgrade', '--force', '--to', '9.9.9', '--json'], {
      dataDir: join(tmp, 'd3'),
      env: { PATH: fakePath, FAKE_NPM_FAIL: '0', FAKE_RESTART_STDOUT_ONLY: '1', AGENTD_PORT: String(port), AGENTD_PIPE: '' },
    });
    const staleStdoutJson = parseJson(staleRestartStdout.stdout);
    check(
      'hbus upgrade surfaces daemonStale=true, warning, and non-zero exit when running daemon fails to restart (capturing both stderr and stdout refusal logs)',
      staleRestart.status === 7 &&
        staleJson?.ok === false &&
        staleJson?.upgraded === true &&
        staleJson?.daemonStale === true &&
        staleJson?.restartExitCode === 7 &&
        Boolean(staleJson?.restartStderr?.includes('daemon busy cannot restart')) &&
        staleRestartStdout.status === 7 &&
        staleStdoutJson?.daemonStale === true &&
        Boolean(staleStdoutJson?.restartStderr?.includes('[restart] refused: still working on ws~busy')),
      JSON.stringify({ status: staleRestart.status, stdout: staleRestart.stdout, stdoutOnly: staleRestartStdout.stdout }),
    );
  } finally {
    await new Promise((r) => mockSrv.close(r));
  }
});

// 10. Docs alignment: playbooks.md documents cautions and isolate in role frontmatter
{
  const playbooks = readFileSync(PLAYBOOKS_SOURCE, 'utf8');
  const line = playbooks.split('\n').find((l) => l.includes('自定义角色由代理一键代配')) ?? '';
  check(
    'playbooks.md documents cautions and isolate in custom role frontmatter field list',
    line.includes('`cautions`') && line.includes('`isolate`'),
    line,
  );
}

// 11. Live in-process daemon E2E: ps --all ignoring HBUS_CWD, hbus thread remove <jobId>, auth login claude hides doctor hint
await withTmp('hbus-live-ux-', async (tmp) => {
  const wsA = join(tmp, 'ws-a');
  const wsB = join(tmp, 'ws-b');
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  resetThreadsForTest();
  initThreads();

  const { lifecycle } = boot();
  for (let i = 0; i < 40; i += 1) {
    try {
      const c = await connect({ spawnOnDemand: false });
      c.close();
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  try {
    const thA = await resolveThread({ cwd: wsA, topic: 'alpha-topic', cli: 'codex', role: 'reviewer' });
    const thB = await resolveThread({ cwd: wsB, topic: 'beta-topic', cli: 'codex', role: 'reviewer' });
    const agentA = pool.get(thA.key);
    const run = agentA.runs.begin('job-rm-by-id-1', { sessionId: 's1', model: 'm1', providerId: null });
    agentA.runs.finish(run, () => ({ durationMs: 10, outcome: 'done' }));

    const psScoped = await withEnv({ HBUS_CWD: wsA }, () => captureCli(['ps', '--json']));
    const psAll = await withEnv({ HBUS_CWD: wsA }, () => captureCli(['ps', '--all', '--json']));
    const psScopedText = await withEnv({ HBUS_CWD: wsA }, () => captureCli(['ps']));
    const scopedTopics = (parseJson(psScoped.out)?.threads ?? []).map((t) => t.topic);
    const allTopics = (parseJson(psAll.out)?.threads ?? []).map((t) => t.topic);
    check(
      'hbus ps --all ignores HBUS_CWD to show all workspaces while scoped ps displays active cwd filter',
      psScoped.code === 0 &&
        scopedTopics.includes('alpha-topic') &&
        !scopedTopics.includes('beta-topic') &&
        psAll.code === 0 &&
        allTopics.includes('alpha-topic') &&
        allTopics.includes('beta-topic') &&
        psScopedText.out.includes(wsA),
      JSON.stringify({ scopedTopics, allTopics }),
    );

    const ambiguous = await captureCli(['thread', 'remove', '-C', wsA, '--topic', 'alpha-topic', '--thread', thB.key, '--force', '--json']);
    const promote = await captureCli(['thread', 'queue', 'promote', '-C', wsA, '--topic', 'alpha-topic', '--jobId', 'not-waiting', '--json']);
    const promoted = parseJson(promote.out);
    check(
      'conflicting session targets never remove either thread, but queue promotion accepts a topic and a job id',
      ambiguous.code === 2 && parseJson(ambiguous.out)?.error?.message?.includes('参数冲突') &&
        pool.has(thA.key) && pool.has(thB.key) &&
        promote.code === 0 && promoted?.thread === thA.key && promoted?.jobId === 'not-waiting',
      JSON.stringify({ ambiguous, promote }),
    );

    const rmByJob = await captureCli(['thread', 'remove', 'job-rm-by-id-1', '--json']);
    const rmByJobJson = parseJson(rmByJob.out);
    const remainingTopics = listWorkspaces().flatMap((w) => w.threads.map((t) => t.topic));
    check(
      'hbus thread remove <jobId> resolves and removes the owning thread cleanly',
      rmByJob.code === 0 &&
        rmByJobJson?.removed === thA.key &&
        !remainingTopics.includes('alpha-topic') &&
        remainingTopics.includes('beta-topic'),
      JSON.stringify({ code: rmByJob.code, out: rmByJob.out, err: rmByJob.err, remainingTopics }),
    );

    const unsupLogin = await captureCli(['auth', 'login', 'claude']);
    check(
      'hbus auth login <unsupported-cli> does not append misleading hbus doctor --json install guidance',
      unsupLogin.code === 1 &&
        unsupLogin.err.includes('暂不支持无头设备码登录') &&
        !unsupLogin.err.includes('hbus doctor --json'),
      unsupLogin.err,
    );

    await removeThread(thB.key);
  } finally {
    console.log(process.exitCode ? '\n=> ✗ CLI AUDIT FIXES FAILED' : '\n=> ✓ CLI AUDIT FIXES OK');
    await lifecycle.shutdown(process.exitCode ?? 0);
  }
});
