import '../lib/isolate.mjs';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDriver } from '@harness-bus/drivers';
import { buildInitOnboarding } from '../../cli/lifecycle.mjs';
import { parseJson, runHbus, withTmp, writeBinWrapper } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

await withTmp('hbus-setup-', async (home) => {
  const modules = join(home, 'node_modules');
  const bin = join(home, 'bin');
  const dataDir = join(home, 'data');
  const env = {
    HOME: home, USERPROFILE: home, AGENTD_NODE_MODULES: modules, AGENTD_BIN_PATH: bin, AGENTD_PIPE: '', AGENTD_PORT: '',
    CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_BIN: '', CLAUDE_BIN: '', CODEX_API_KEY: '', OPENAI_API_KEY: '',
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '',
    AGENTD_PROVIDERS_FILE: join(home, 'providers.json'), AGENTD_CLIS_FILE: join(home, 'clis.json'),
  };
  for (const path of [modules, bin, env.CODEX_HOME]) mkdirSync(path, { recursive: true });
  const hbus = (...args) => {
    const res = runHbus(args, { dataDir, env });
    if (res.status !== 0) throw new Error(`${args.join(' ')}: ${res.stderr}`);
    return res.stdout;
  };
  const init = () => parseJson(hbus('init', '--targets', 'shared', '--json'));
  const addAdapter = (type) => {
    const pkg = getDriver(type).packages.find((p) => p.role === 'adapter');
    const path = join(modules, pkg.name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'package.json'), JSON.stringify(pkg));
    return pkg.name + '@' + pkg.version;
  };
  const script = join(home, 'status.mjs');
  writeFileSync(script, `const cmd = process.argv.slice(2).join(' ');
if (cmd === 'login status') console.log(process.env.TEST_CODEX_STATUS);
else if (cmd === 'auth status') {
  if (process.env.TEST_CLAUDE_LOGIN === 'unknown') console.log('unrecognized');
  else console.log(JSON.stringify({ loggedIn: process.env.TEST_CLAUDE_LOGIN === 'yes' }));
} else process.exit(1);`);
  for (const name of ['codex', 'claude']) writeBinWrapper(bin, name, script);
  try {
    const doctor = hbus('doctor');
    const partial = hbus('init', '--targets', 'shared');
    const auth = hbus('auth', 'codex');
    const codex = addAdapter('codex');
    check('auth distinguishes a missing adapter from a missing native command',
      auth.includes('原生命令已安装，缺少 ACP 适配器') && auth.includes('npm install -g ' + codex) && !auth.includes('未安装'), auth);
    addAdapter('claude');
    for (const out of [doctor, partial]) {
      check('native commands only need their missing adapters',
        ['codex', 'claude'].every((type) => out.includes('hbus doctor --fix --cli ' + type + ' --yes')) &&
        (out.match(/原生命令已安装，缺少 ACP 适配器/g) ?? []).length === 2 && !out.includes('@anthropic-ai/claude-code'));
    }
    env.TEST_CODEX_STATUS = 'Not logged in';
    const loggedOut = init();
    check('installed adapters with explicit logout never suggest a first task and guide agent to ask user',
      !loggedOut.readyClis.length && loggedOut.icebreaker === null &&
      loggedOut.onboarding?.mode === 'configure' &&
      Boolean(loggedOut.onboarding?.askConfigure?.includes('Codex')) &&
      Boolean(loggedOut.onboarding?.askConfigure?.includes('尚未登录')) &&
      ['codex', 'claude'].every((type) => loggedOut.auth.results.find((r) => r.type === type)?.readiness === 'unconfigured'));
    env.TEST_CODEX_STATUS = 'unrecognized';
    writeFileSync(join(env.CODEX_HOME, 'auth.json'), JSON.stringify({ accessToken: 'sk-test-file-only' }));
    const mixedInit = init();
    const docAfterUnknown = parseJson(hbus('doctor', '--json'));
    for (const result of [mixedInit, docAfterUnknown]) {
      const row = result.auth.results.find((r) => r.type === 'codex');
      check('init and doctor leave file-only credentials unverified', row.readiness === 'unknown' && !row.checks.some((c) => c.id === 'file'));
    }
    check('mixed unconfigured + unknown onboarding separates unknown tools from explicit logout',
      mixedInit.onboarding?.mode === 'configure' &&
      Boolean(mixedInit.onboarding?.askConfigure?.includes('Claude Code')) &&
      Boolean(mixedInit.onboarding?.askConfigure?.includes('Codex')) &&
      Boolean(mixedInit.onboarding?.askConfigure?.includes('无法从本地线索确认登录状态')),
      JSON.stringify(mixedInit.onboarding));
    env.TEST_CLAUDE_LOGIN = 'unknown';
    const unknownOnly = init();
    check('unknown-only onboarding never claims tools are logged out and suggests trial run',
      unknownOnly.onboarding?.mode === 'configure' &&
      Boolean(unknownOnly.onboarding?.askConfigure?.includes('无法从本地线索确认登录状态')) &&
      Boolean(unknownOnly.onboarding?.askConfigure?.includes('直接试跑验证')) &&
      !unknownOnly.onboarding?.askConfigure?.includes('尚未登录'),
      JSON.stringify(unknownOnly.onboarding));
    env.TEST_CLAUDE_LOGIN = '';
    writeFileSync(env.AGENTD_PROVIDERS_FILE, JSON.stringify({ schema: 1, providers: {
      relay: { id: 'relay', types: ['codex'], models: ['test'], endpoints: { openai: 'https://relay.example.test/v1' }, apiKey: 'sk-test-setup-provider' },
    } }));
    const channel = init();
    check('single channel-ready tool produces natural-language icebreaker naming tool and model without CLI flags and prioritizes installed pending tools',
      channel.readyClis.join() === 'codex' &&
      channel.onboarding?.mode === 'single' &&
      channel.icebreaker.includes('Codex（test）') &&
      !/hbus\s+run|--cli|--provider/.test(channel.icebreaker) &&
      Boolean(channel.onboarding?.askExpand?.includes('Claude Code')) &&
      Boolean(channel.onboarding?.askExpand?.includes('优先引导激活本机已有工具')) &&
      !JSON.stringify(channel).includes('sk-test-'),
      JSON.stringify({ icebreaker: channel.icebreaker, onboarding: channel.onboarding }));
    env.TEST_CLAUDE_LOGIN = 'yes';
    const both = init();
    check('two ready tools produce multi-tool natural-language icebreaker putting native CLI first without CLI flags',
      both.readyClis.includes('claude') &&
      both.onboarding?.mode === 'multi' &&
      both.icebreaker.includes('Claude Code') &&
      both.icebreaker.includes('Codex（test）') &&
      both.icebreaker.indexOf('Claude Code') < both.icebreaker.indexOf('Codex（test）') &&
      !/hbus\s+run|--cli|--native|--provider/.test(both.icebreaker),
      JSON.stringify({ icebreaker: both.icebreaker, onboarding: both.onboarding }));

    const pidBeforeUninstall = both.daemon?.pid;
    const uninstallRes = parseJson(hbus('uninstall', '--targets', 'shared', '--json'));
    const afterReinit = init();
    await new Promise((r) => setTimeout(r, 350));
    const docAfterReinit = parseJson(hbus('doctor', '--json'));
    check(
      'uninstall waits for daemon exit so immediate re-init starts a fresh live daemon',
      uninstallRes.daemonStopped === true &&
        uninstallRes.daemonExited === true &&
        Boolean(pidBeforeUninstall) &&
        Boolean(afterReinit.daemon?.pid) &&
        afterReinit.daemon.pid !== pidBeforeUninstall &&
        Boolean(afterReinit.daemon?.version) &&
        docAfterReinit.daemonRunning === true &&
        !docAfterReinit.daemonStale,
      JSON.stringify({ uninstallRes, pidBeforeUninstall, afterReinit: afterReinit.daemon, docAfterReinit: { daemonRunning: docAfterReinit.daemonRunning, daemonStale: docAfterReinit.daemonStale } }),
    );
  } finally {
    const stopRes = parseJson(hbus('stop', '--json'));
    const offlineDoc = parseJson(hbus('doctor', '--json'));
    check(
      'stop waits for daemon exit and offline doctor reports boolean daemonRunning=false',
      stopRes.exited === true && offlineDoc.daemonRunning === false,
      JSON.stringify({ stopRes, daemonRunning: offlineDoc.daemonRunning }),
    );
  }

  const daemonErrOnboarding = buildInitOnboarding({
    ready: [],
    auth: { results: [{ type: 'codex', label: 'Codex', installed: true, readiness: 'authenticated', supportsProvider: true }] },
    rows: [{ type: 'codex', label: 'Codex', status: 'ok', packages: [] }],
    adapterRows: [],
    providers: [],
    nativeReady: () => true,
    daemonError: 'connect ECONNREFUSED',
  });
  check(
    'buildInitOnboarding never falls back to install mode when daemon handshake failed',
    daemonErrOnboarding.mode === 'error' &&
      !daemonErrOnboarding.askInstall &&
      daemonErrOnboarding.textLines.length === 0,
    JSON.stringify(daemonErrOnboarding),
  );

  const brokenAdapterRow = {
    type: 'claude',
    label: 'Claude Code',
    status: 'missing',
    adapter: '@agentclientprotocol/claude-agent-acp',
    native: { name: 'claude', installed: false, required: true },
    packages: [
      { name: '@agentclientprotocol/claude-agent-acp', status: 'broken' },
      { name: '@anthropic-ai/claude-code', status: 'missing' },
    ],
  };
  const brokenAdapterOnboarding = buildInitOnboarding({
    ready: [],
    auth: { results: [{ type: 'claude', label: 'Claude Code', installed: false, readiness: 'missing', supportsProvider: true }] },
    rows: [brokenAdapterRow],
    adapterRows: [brokenAdapterRow],
    providers: [],
    nativeReady: () => false,
  });
  check(
    'buildInitOnboarding catches broken adapter package even when native CLI is absent and overall row status is missing',
    brokenAdapterOnboarding.mode === 'configure' &&
      Boolean(brokenAdapterOnboarding.askConfigure?.includes('Claude Code')) &&
      Boolean(brokenAdapterOnboarding.askConfigure?.includes('安装不完整')),
    JSON.stringify(brokenAdapterOnboarding),
  );

  const nativeOnlyUnconfigured = buildInitOnboarding({
    ready: [],
    auth: { results: [{ type: 'doubao', label: 'Doubao CLI', installed: true, readiness: 'unconfigured', supportsProvider: false }] },
    rows: [{ type: 'doubao', label: 'Doubao CLI', status: 'ok', packages: [] }],
    adapterRows: [],
    providers: [],
    nativeReady: () => false,
  });
  const nativeOnlyUnknown = buildInitOnboarding({
    ready: [],
    auth: { results: [{ type: 'agy', label: 'Antigravity', installed: true, readiness: 'unknown', supportsProvider: false }] },
    rows: [{ type: 'agy', label: 'Antigravity', status: 'ok', packages: [] }],
    adapterRows: [],
    providers: [],
    nativeReady: () => false,
  });
  const nativeOnlyMixed = buildInitOnboarding({
    ready: [],
    auth: {
      results: [
        { type: 'doubao', label: 'Doubao CLI', installed: true, readiness: 'unconfigured', supportsProvider: false },
        { type: 'agy', label: 'Antigravity', installed: true, readiness: 'unknown', supportsProvider: false },
      ],
    },
    rows: [
      { type: 'doubao', label: 'Doubao CLI', status: 'ok', packages: [] },
      { type: 'agy', label: 'Antigravity', status: 'ok', packages: [] },
    ],
    adapterRows: [],
    providers: [],
    nativeReady: () => false,
  });
  check(
    'buildInitOnboarding does not ask for third-party API keys when only native-login CLIs need auth',
    nativeOnlyUnconfigured.mode === 'configure' &&
      !nativeOnlyUnconfigured.askConfigure?.includes('第三方接口') &&
      nativeOnlyUnknown.mode === 'configure' &&
      !nativeOnlyUnknown.askConfigure?.includes('第三方接口') &&
      nativeOnlyMixed.mode === 'configure' &&
      !nativeOnlyMixed.askConfigure?.includes('第三方接口'),
    JSON.stringify({ nativeOnlyUnconfigured, nativeOnlyUnknown, nativeOnlyMixed }),
  );

  const singleWithMissingAdapter = buildInitOnboarding({
    ready: [{ type: 'codex', label: 'Codex', channels: [] }],
    auth: {
      results: [
        { type: 'codex', label: 'Codex', installed: true, readiness: 'authenticated', supportsProvider: true },
        { type: 'claude', label: 'Claude Code', installed: false, readiness: 'missing', supportsProvider: true },
      ],
    },
    rows: [
      { type: 'codex', label: 'Codex', status: 'ok', packages: [] },
      {
        type: 'claude',
        label: 'Claude Code',
        status: 'missing',
        adapter: '@agentclientprotocol/claude-agent-acp',
        native: { name: 'claude', installed: true, required: true },
        packages: [{ name: '@agentclientprotocol/claude-agent-acp', status: 'missing' }],
      },
      { type: 'dsh', label: 'DeepSeek Harness', status: 'missing', packages: [] },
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
    nativeReady: () => true,
  });
  check(
    'single ready tool with already-installed pending adapter prioritizes activating it and warns against self-dispatch',
    singleWithMissingAdapter.mode === 'single' &&
      Boolean(singleWithMissingAdapter.askExpand?.includes('Claude Code')) &&
      Boolean(singleWithMissingAdapter.askExpand?.includes('轻量连接组件')) &&
      singleWithMissingAdapter.textLines.some((line) => line.includes('自己调自己')),
    JSON.stringify(singleWithMissingAdapter),
  );

  const currentVersion = parseJson(hbus('init', '--targets', 'shared', '--json')).daemon?.version;
  hbus('stop');
  const mockDaemonScript = join(home, 'mock-stale-daemon.mjs');
  writeFileSync(
    mockDaemonScript,
    `import net from 'node:net';
const cfg = JSON.parse(process.argv[2] || '{}');
const srv = net.createServer((sock) => {
  sock.on('error', () => {});
  let buf = '';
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
        const res = { protocol: 3, epoch: 'mock', pid: process.pid, startedAt: '2026-01-01T00:00:00Z', threads: [], types: cfg.types ?? [], clis: [] };
        if (cfg.version !== undefined) res.version = cfg.version;
        reply({ ok: true, result: res });
      } else if (req.op === 'provider.list') {
        reply({ ok: true, result: { providers: [] } });
      } else if (req.op === 'auth.login.status') {
        reply({ ok: true, result: { attempts: cfg.loginWaiting ? [{ cli: 'codex', state: 'waiting' }] : [] } });
      } else if (req.op === 'thread.orphans') {
        if (cfg.failOrphans) reply({ ok: false, error: 'unknown op: thread.orphans' });
        else reply({ ok: true, result: { orphans: [], pruned: [], errors: [] } });
      } else if (req.op === 'cli.auth') {
        reply({ ok: true, result: { pid: process.pid, startedAt: '2026-01-01T00:00:00Z', clis: [] } });
      } else if (req.op === 'daemon.shutdown') {
        if (cfg.busy) {
          reply({ ok: false, error: 'not stopping: still working on ws~busy' });
        } else {
          reply({ ok: true, result: { stopping: true, pid: process.pid } });
          setTimeout(() => {
            try { srv.close(); } catch {}
            process.exit(0);
          }, 100);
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

  const spawnStaleMock = (cfg = {}) =>
    new Promise((resolveMock, rejectMock) => {
      const child = spawn(process.execPath, [mockDaemonScript, JSON.stringify(cfg)], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (chunk) => {
        out += chunk.toString('utf8');
        const idx = out.indexOf('\n');
        if (idx >= 0) {
          const info = JSON.parse(out.slice(0, idx));
          resolveMock({ child, ...info });
        }
      });
      child.once('error', rejectMock);
      child.once('exit', (code) => {
        if (!out.includes('\n')) rejectMock(new Error(`mock daemon exited early: ${code}`));
      });
    });

  const allTypes = ['mcode', 'dsh', 'opencode', 'claude', 'codex', 'pi', 'kimi', 'agy', 'qoder', 'grok', 'stepcode', 'doubao', 'codebuddy'];
  const mkStaleDir = (name) => {
    const dir = join(home, `stale-${name}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  const busyDataDir = mkStaleDir('busy');
  const busyMock = await spawnStaleMock({ version: '0.1.0', types: allTypes, busy: true, failOrphans: true });
  try {
    const busyEnv = { ...env, AGENTD_PORT: String(busyMock.port), AGENTD_PIPE: '' };
    const staleDoc = parseJson(runHbus(['doctor', '--json'], { dataDir: busyDataDir, env: busyEnv }).stdout);
    const busyInitRes = runHbus(['init', '--targets', 'shared', '--json'], { dataDir: busyDataDir, env: busyEnv });
    const busyInit = parseJson(busyInitRes.stdout);
    check(
      'doctor preserves stale version diagnosis even when thread.orphans fails and init preserves busy old daemon',
      busyInitRes.status === 0 &&
        staleDoc.daemonRunning === true &&
        staleDoc.daemonStale === true &&
        staleDoc.daemonVersion === '0.1.0' &&
        busyInit.daemon?.stale === true &&
        !busyInit.daemon?.refreshed,
      JSON.stringify({ staleDoc: { daemonRunning: staleDoc.daemonRunning, daemonStale: staleDoc.daemonStale, daemonVersion: staleDoc.daemonVersion }, daemon: busyInit.daemon }),
    );
  } finally {
    busyMock.child.kill();
    await new Promise((r) => busyMock.child.once('exit', r));
  }

  const loginDataDir = mkStaleDir('login');
  const loginMock = await spawnStaleMock({ types: allTypes, loginWaiting: true });
  try {
    const loginEnv = { ...env, AGENTD_PORT: String(loginMock.port), AGENTD_PIPE: '' };
    const loginInit = parseJson(runHbus(['init', '--targets', 'shared', '--json'], { dataDir: loginDataDir, env: loginEnv }).stdout);
    check(
      'init never interrupts an active device login on a legacy daemon lacking hello.version',
      loginInit.daemon?.stale === true && !loginInit.daemon?.refreshed && loginMock.child.exitCode === null,
      JSON.stringify({ daemon: loginInit.daemon, exitCode: loginMock.child.exitCode }),
    );
  } finally {
    loginMock.child.kill();
    await new Promise((r) => loginMock.child.once('exit', r));
  }

  const newerDataDir = mkStaleDir('newer');
  const newerMock = await spawnStaleMock({ version: '9.9.9', types: allTypes });
  try {
    const newerEnv = { ...env, AGENTD_PORT: String(newerMock.port), AGENTD_PIPE: '' };
    const newerDoc = parseJson(runHbus(['doctor', '--json'], { dataDir: newerDataDir, env: newerEnv }).stdout);
    const newerInit = parseJson(runHbus(['init', '--targets', 'shared', '--json'], { dataDir: newerDataDir, env: newerEnv }).stdout);
    check(
      'doctor and init never downgrade a newer running daemon',
      !newerDoc.daemonStale &&
        !newerInit.daemon?.stale &&
        !newerInit.daemon?.refreshed &&
        newerInit.daemon?.pid === newerMock.pid &&
        newerMock.child.exitCode === null,
      JSON.stringify({ newerDoc: { daemonStale: newerDoc.daemonStale, daemonVersion: newerDoc.daemonVersion }, daemon: newerInit.daemon }),
    );
  } finally {
    newerMock.child.kill();
    await new Promise((r) => newerMock.child.once('exit', r));
  }

  const refreshDataDir = mkStaleDir('refresh');
  const missingDriverMock = await spawnStaleMock({ version: currentVersion, types: allTypes.filter((t) => t !== 'doubao') });
  const refreshEnv = { ...env, AGENTD_PORT: String(missingDriverMock.port), AGENTD_PIPE: '' };
  try {
    const refreshRes = runHbus(['init', '--targets', 'shared', '--json'], { dataDir: refreshDataDir, env: refreshEnv });
    const refreshed = parseJson(refreshRes.stdout);
    check(
      'init refreshes idle same-version daemon missing a catalog driver and boots fresh current daemon',
      refreshRes.status === 0 &&
        refreshed.daemon?.refreshed === true &&
        !refreshed.daemon?.stale &&
        refreshed.daemon?.version === currentVersion &&
        refreshed.daemon.pid !== missingDriverMock.pid,
      JSON.stringify({ status: refreshRes.status, stderr: refreshRes.stderr, daemon: refreshed.daemon }),
    );
  } finally {
    if (missingDriverMock.child.exitCode === null) missingDriverMock.child.kill();
    runHbus(['stop'], { dataDir: refreshDataDir, env: refreshEnv });
  }
});
