import '../lib/isolate.mjs';
import { chmodSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const { CLIS_FILE, candidateNodeModuleRoots, cliAvailability, currentInstall, enrichAuthError, formatAuthHint, idleRunMs } = await import('../../core/env/index.mjs');
const { aliveCount, ensureProcessSlot, pool } = await import('../../core/pool/index.mjs');
const { formatList } = await import('../../cli/format.mjs');
const { rejectsMatch, withEnv, withTmp } = await import('../lib/helpers.mjs');
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== pool LRU eviction & live CLI auto-discovery ===\n');

// 1. Pool LRU idle process eviction under maxProcesses
await withEnv({ AGENTD_MAX_PROCESSES: '2' }, async () => {
  const makeFake = (name, lastActive, child = { pid: Math.floor(Math.random() * 10000) + 1 }) => ({
    name, child, lastActive, busy: false, inUse: false, inflight: 0, stopping: false, _shuttingDown: false, _initializing: false, shutdownCount: 0,
    async shutdown() { this.shutdownCount += 1; this.child = null; },
  });
  const [a1, a2, a3, a4, a5] = [
    makeFake('ws~t1', 1000),
    makeFake('ws~t2', 2000),
    makeFake('ws~t3', 3000, null),
    makeFake('ws~t4', 4000, null),
    makeFake('ws~t5', 5000, null),
  ];
  for (const a of [a1, a2, a3, a4, a5]) pool.set(a.name, a);

  try {
    let spawned3 = false;
    await ensureProcessSlot(a3, () => { a3.child = { pid: 3003 }; spawned3 = true; });
    check(
      'ensureProcessSlot evicts least-recently-used idle process when hitting maxProcesses',
      spawned3 && a1.shutdownCount === 1 && a1.child === null && Boolean(a2.child) && Boolean(a3.child) && aliveCount() === 2,
      JSON.stringify({ spawned3, a1: a1.shutdownCount, alive: aliveCount() }),
    );

    a2.busy = true;
    a2.inUse = true;
    a3.lastActive = 9000;
    let spawned4 = false;
    await ensureProcessSlot(a4, () => { a4.child = { pid: 4004 }; spawned4 = true; });
    check(
      'ensureProcessSlot skips busy process even if older and evicts idle process instead',
      spawned4 && a2.shutdownCount === 0 && Boolean(a2.child) && a3.shutdownCount === 1 && a3.child === null && Boolean(a4.child),
      JSON.stringify({ spawned4, a2: a2.shutdownCount, a3: a3.shutdownCount }),
    );

    a4._initializing = true;
    const blockedAllBusy = await rejectsMatch(() => ensureProcessSlot(a5, () => { a5.child = { pid: 5005 }; }), /active agent processes are busy/);
    check(
      'ensureProcessSlot never evicts busy or initializing processes and throws clear error when all slots are active',
      blockedAllBusy && a2.shutdownCount === 0 && a4.shutdownCount === 0 && a5.child === null,
      JSON.stringify({ blockedAllBusy, a2: a2.shutdownCount, a4: a4.shutdownCount }),
    );
  } finally {
    for (const a of [a1, a2, a3, a4, a5]) pool.delete(a.name);
  }
});

// 2. Cross-platform candidateNodeModuleRoots
{
  const winRoots = candidateNodeModuleRoots({
    node: 'C:/Program Files/nodejs/node.exe',
    env: { APPDATA: 'C:/Users/u/AppData/Roaming', USERPROFILE: 'C:/Users/u', NPM_CONFIG_PREFIX: 'D:/npm-global' },
    platform: 'win32',
    ownToolsDir: 'C:/Users/u/.harness-bus/global/tools',
  }).map((p) => p.replace(/\\/g, '/'));
  check(
    'candidateNodeModuleRoots covers Windows tools, NPM_CONFIG_PREFIX, APPDATA/npm, and node sibling',
    ['/tools/node_modules', '/npm-global/node_modules', '/Roaming/npm/node_modules', '/nodejs/node_modules'].every((s) => winRoots.some((p) => p.endsWith(s))),
    JSON.stringify(winRoots),
  );

  const macRoots = candidateNodeModuleRoots({
    node: '/Users/u/.nvm/versions/node/v22.0.0/bin/node',
    env: { HOME: '/Users/u', NPM_CONFIG_PREFIX: '/Users/u/.custom-npm' },
    platform: 'darwin',
    ownToolsDir: '/Users/u/.harness-bus/global/tools',
  }).map((p) => p.replace(/\\/g, '/'));
  check(
    'candidateNodeModuleRoots covers POSIX nvm lib/node_modules, Homebrew, /usr/local, and custom prefix',
    ['/v22.0.0/lib/node_modules', '/.custom-npm/lib/node_modules'].every((s) => macRoots.some((p) => p.endsWith(s))) &&
      macRoots.includes('/opt/homebrew/lib/node_modules') &&
      macRoots.includes('/usr/local/lib/node_modules'),
    JSON.stringify(macRoots),
  );

  const pathRoots = candidateNodeModuleRoots({
    node: '/usr/bin/node',
    env: { HOME: '/home/dev', PATH: '/opt/custom-prefix/bin:/usr/bin' },
    platform: 'linux',
    ownToolsDir: null,
  }).map((p) => p.replace(/\\/g, '/'));
  check(
    'candidateNodeModuleRoots derives a custom npm prefix from PATH, so the daemon sees the same CLIs as preflight',
    pathRoots.some((p) => p.endsWith('/opt/custom-prefix/lib/node_modules')),
    JSON.stringify(pathRoots),
  );

  const winPathRoots = candidateNodeModuleRoots({
    node: '/usr/bin/node',
    env: { HOME: '/home/dev', PATH: '/opt/win-prefix;/usr/bin' },
    platform: 'win32',
    ownToolsDir: null,
  }).map((p) => p.replace(/\\/g, '/'));
  check(
    'candidateNodeModuleRoots splits a win32 PATH on ";" and derives <prefix>/node_modules from it',
    winPathRoots.some((p) => p.endsWith('/opt/win-prefix/node_modules')),
    JSON.stringify(winPathRoots),
  );

  const nativeHint = formatAuthHint('mcode', 'HTTP 401', {});
  const channelHint = formatAuthHint('mcode', 'HTTP 401', { providerId: 'm4-relay' });
  const noDeviceHint = formatAuthHint('claude', 'HTTP 401', {});
  check(
    'formatAuthHint points native login failures at the headless device-login handoff, and never nags on third-party channel failures',
    nativeHint.includes('hbus auth login mcode') &&
      !channelHint.includes('hbus auth login') &&
      !noDeviceHint.includes('hbus auth login'),
    JSON.stringify({ nativeHint, channelHint, noDeviceHint }),
  );
}

// 3. Live CLI discovery, transient manifest read recovery & broken optional platform-dep recovery without restart
await withTmp('hbus-live-discovery-', async (tmpRoot) => {
  const nmDir = join(tmpRoot, 'node_modules');
  const binDir = join(tmpRoot, 'bin');
  mkdirSync(nmDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  await withEnv({ AGENTD_NODE_MODULES: nmDir, AGENTD_BIN_PATH: binDir, GROK_BIN: undefined, AGY_BIN: undefined, STEP_BIN: undefined, CODEX_PATH: undefined, CODEX_BINARY_PATH: undefined }, () => {
    const before = Object.fromEntries(cliAvailability(currentInstall()).map((c) => [c.type, c]));
    check(
      'cliAvailability reports uninstalled CLIs cleanly when directories are empty',
      before.qoder?.installed === false && before.grok?.installed === false && before.stepcode?.installed === false && Boolean(before.qoder?.authHint) && Boolean(before.stepcode?.authHint),
      JSON.stringify({ qoder: before.qoder, grok: before.grok, stepcode: before.stepcode }),
    );

    const qoderPkg = join(nmDir, '@qoder-ai', 'qodercli');
    mkdirSync(qoderPkg, { recursive: true });
    writeFileSync(join(qoderPkg, 'package.json'), JSON.stringify({ name: '@qoder-ai/qodercli', version: '1.1.105' }), 'utf8');
    const grokBin = join(binDir, process.platform === 'win32' ? 'grok.exe' : 'grok');
    const stepBin = join(binDir, process.platform === 'win32' ? 'step.cmd' : 'step');
    writeFileSync(grokBin, '', 'utf8');
    writeFileSync(stepBin, process.platform === 'win32' ? '@echo off\r\necho step 0.1.9\r\n' : '#!/bin/sh\necho "step 0.1.9"\n', 'utf8');
    if (process.platform !== 'win32') {
      chmodSync(grokBin, 0o755);
      chmodSync(stepBin, 0o755);
    }

    const after = Object.fromEntries(cliAvailability(currentInstall()).map((c) => [c.type, c]));
    check(
      'newly installed npm CLI and standalone binaries are discovered live without restart or clis.json',
      after.qoder?.installed === true && after.grok?.installed === true && after.stepcode?.installed === true && after.codex?.installed === false,
      JSON.stringify({ qoder: after.qoder?.installed, grok: after.grok?.installed, stepcode: after.stepcode?.installed, codex: after.codex?.installed }),
    );

    // D-1 Plan B: broken npm install missing host platform optional dep is skipped, surfaces brokenHint in list, and recovers live once repaired
    const hostOptPkg = `@openai/codex-${process.platform}-${process.arch}`;
    const mkPkg = (name, meta) => {
      const d = join(nmDir, ...name.split('/'));
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'package.json'), JSON.stringify({ name, ...meta }), 'utf8');
    };
    mkPkg('@agentclientprotocol/codex-acp', { version: '0.10.0', dependencies: { '@openai/codex': '0.172.0' } });
    mkPkg('@openai/codex', { version: '0.172.0', optionalDependencies: { [hostOptPkg]: '0.172.0' } });

    const brokenInst = currentInstall();
    const brokenDir = brokenInst.dir('@agentclientprotocol/codex-acp');
    const brokenMeta = brokenInst.broken('@agentclientprotocol/codex-acp');
    const brokenAvail = cliAvailability(brokenInst).find((c) => c.type === 'codex');
    const listOut = formatList({ cliStatus: [brokenAvail] });
    mkPkg(hostOptPkg, { version: '0.172.0' });
    const fixedAvail = cliAvailability(currentInstall()).find((c) => c.type === 'codex');
    check(
      'D-1 Plan B: runtime skips broken platform-dep package, surfaces brokenHint in list, and auto-recovers live when repaired',
      brokenDir === null &&
        brokenMeta?.missingPlatformDeps?.includes(hostOptPkg) &&
        brokenAvail?.installed === false &&
        brokenAvail?.broken === true &&
        listOut.includes('安装不完整工具') &&
        listOut.includes(hostOptPkg) &&
        fixedAvail?.installed === true &&
        fixedAvail?.broken === false,
      JSON.stringify({ brokenDir, brokenMeta, brokenAvail, fixedAvail }),
    );
  });

  // Regression: transient corrupt/locked clis.json read must NOT poison mtime cache with null
  const manifestPkg = join(tmpRoot, 'manifest-pkg');
  mkdirSync(manifestPkg, { recursive: true });
  writeFileSync(join(manifestPkg, 'package.json'), JSON.stringify({ name: 'fake-manifest-pkg', version: '1.0.0' }), 'utf8');
  mkdirSync(dirname(CLIS_FILE), { recursive: true });
  try {
    writeFileSync(CLIS_FILE, '{"packages":', 'utf8');
    const fixedTime = statSync(CLIS_FILE).mtime;
    const beforeDir = await withEnv({ AGENTD_NODE_MODULES: join(tmpRoot, 'empty-nm') }, () => currentInstall().dir('fake-manifest-pkg'));
    writeFileSync(CLIS_FILE, JSON.stringify({ packages: { 'fake-manifest-pkg': { dir: manifestPkg } } }), 'utf8');
    utimesSync(CLIS_FILE, fixedTime, fixedTime);
    const afterDir = await withEnv({ AGENTD_NODE_MODULES: join(tmpRoot, 'empty-nm') }, () => currentInstall().dir('fake-manifest-pkg'));
    check(
      'transient clis.json read/parse failure does not poison manifest cache for the same mtime',
      beforeDir === null && afterDir === manifestPkg,
      JSON.stringify({ beforeDir, afterDir, expected: manifestPkg }),
    );
  } finally {
    rmSync(CLIS_FILE, { force: true });
  }
});

// 4. Per-driver auth error hints
{
  const qoderErr = enrichAuthError('qoder', new Error('Authentication required'));
  const qoderErrAgain = enrichAuthError('qoder', qoderErr);
  check('enrichAuthError attaches driver-specific login command once without duplicating', qoderErr.message.includes('qodercli login') && qoderErrAgain.message.split('登录提示（').length === 2, qoderErrAgain.message);
  const grokHint = formatAuthHint('grok', 'HTTP 401 Unauthorized');
  check('formatAuthHint resolves grok-specific login command', Boolean(grokHint?.includes('grok login')), String(grokHint));
  const stepHint = formatAuthHint('stepcode', 'HTTP 401 Unauthorized');
  check('formatAuthHint resolves stepcode-specific login command', Boolean(stepHint?.includes('step login')), String(stepHint));
  const noKeyErrs = [['stepcode', 'step login'], ['pi', '~/.pi/agent']].map(([type, login]) => [
    enrichAuthError(type, new Error(`${type} prompt failed: No API key found for the selected model.`)).message,
    login,
  ]);
  check('a missing API key on Pi-based CLIs is a login problem', noKeyErrs.every(([msg, login]) => msg.includes('登录提示（') && msg.includes(login)), JSON.stringify(noKeyErrs));
  const nonAuthErr = enrichAuthError('codex', new Error('ENOENT: file not found'));
  check('enrichAuthError leaves non-auth errors untouched', nonAuthErr.message === 'ENOENT: file not found', nonAuthErr.message);

  const provErr = enrichAuthError('kimi', new Error('HTTP 401 Invalid API key'), { providerId: 'm4-relay' });
  const provErrAgain = enrichAuthError('kimi', provErr, { providerId: 'm4-relay' });
  const nativeWithChannel = formatAuthHint('kimi', 'HTTP 401 Unauthorized', { channels: ['m4-relay'] });
  check(
    'route-scoped auth error hints separate provider channel failures from native official login failures',
    provErr.message.includes('渠道鉴权提示（kimi / 渠道 m4-relay）') &&
      provErr.message.includes('hbus provider test m4-relay') &&
      !provErr.message.includes('登录 Kimi 账号') &&
      provErrAgain.message.split('渠道鉴权提示（').length === 2 &&
      Boolean(nativeWithChannel?.includes('原生自带登录') && nativeWithChannel.includes('--provider m4-relay')),
    `${provErr.message}\n---\n${nativeWithChannel}`,
  );
}

// 5. Default idle timeout adapts for deep reasoning tiers (8 min default, 10 min for high/xhigh/max)
await withEnv({ AGENTD_IDLE_RUN_MS: undefined }, () => {
  check(
    'idleRunMs defaults to 8 min and relaxes to 10 min for high/xhigh/max reasoning effort',
    idleRunMs() === 480_000 && idleRunMs('medium') === 480_000 && idleRunMs('high') === 600_000 && idleRunMs('max') === 600_000,
    JSON.stringify({ def: idleRunMs(), med: idleRunMs('medium'), high: idleRunMs('high'), max: idleRunMs('max') }),
  );
});
await withEnv({ AGENTD_IDLE_RUN_MS: '90000' }, () => {
  check('AGENTD_IDLE_RUN_MS explicitly overrides default idle timeout', idleRunMs('high') === 90_000, String(idleRunMs('high')));
});

console.log(process.exitCode ? '\n=> ✗ LIFECYCLE & DISCOVERY TESTS BROKEN' : '\n=> ✓ LIFECYCLE & DISCOVERY TESTS OK');
process.exit(process.exitCode ?? 0);
