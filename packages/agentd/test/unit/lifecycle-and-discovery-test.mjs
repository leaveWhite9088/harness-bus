import '../lib/isolate.mjs';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { candidateNodeModuleRoots, cliAvailability, currentInstall, enrichAuthError, formatAuthHint, idleRunMs } = await import('../../core/env/index.mjs');
const { aliveCount, ensureProcessSlot, pool } = await import('../../core/pool/index.mjs');
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== pool LRU eviction & live CLI auto-discovery ===\n');

// 1. Pool LRU idle process eviction under maxProcesses
{
  const prevMax = process.env.AGENTD_MAX_PROCESSES;
  process.env.AGENTD_MAX_PROCESSES = '2';
  const makeFake = (name, { lastActive, busy = false, inUse = false, inflight = 0, initializing = false } = {}) => {
    const obj = {
      name,
      child: { pid: Math.floor(Math.random() * 10000) + 1 },
      lastActive,
      busy,
      inUse,
      inflight,
      stopping: false,
      _shuttingDown: false,
      _initializing: initializing,
      shutdownCount: 0,
      async shutdown() {
        this.shutdownCount += 1;
        this.child = null;
      },
    };
    return obj;
  };

  const a1 = makeFake('ws~t1', { lastActive: 1000 });
  const a2 = makeFake('ws~t2', { lastActive: 2000 });
  const a3 = makeFake('ws~t3', { lastActive: 3000 });
  a3.child = null;
  const a4 = makeFake('ws~t4', { lastActive: 4000 });
  a4.child = null;
  const a5 = makeFake('ws~t5', { lastActive: 5000 });
  a5.child = null;

  pool.set(a1.name, a1);
  pool.set(a2.name, a2);
  pool.set(a3.name, a3);
  pool.set(a4.name, a4);
  pool.set(a5.name, a5);

  try {
    // 1a. Evicts least-recently-used idle process (a1), keeps a2, spawns a3
    let spawned3 = false;
    await ensureProcessSlot(a3, () => {
      a3.child = { pid: 3003 };
      spawned3 = true;
    });
    check(
      'ensureProcessSlot evicts least-recently-used idle process when hitting maxProcesses',
      spawned3 && a1.shutdownCount === 1 && a1.child === null && Boolean(a2.child) && Boolean(a3.child) && aliveCount() === 2,
      JSON.stringify({ a1: a1.shutdownCount, a2: Boolean(a2.child), a3: Boolean(a3.child), alive: aliveCount() }),
    );

    // 1b. Never evicts a busy process even when it is older; evicts newer idle a3 instead
    a2.busy = true;
    a2.inUse = true;
    a3.lastActive = 9000;
    let spawned4 = false;
    await ensureProcessSlot(a4, () => {
      a4.child = { pid: 4004 };
      spawned4 = true;
    });
    check(
      'ensureProcessSlot skips busy process even if older and evicts idle process instead',
      spawned4 && a2.shutdownCount === 0 && Boolean(a2.child) && a3.shutdownCount === 1 && a3.child === null && Boolean(a4.child),
      JSON.stringify({ a2: a2.shutdownCount, a3: a3.shutdownCount, a4: Boolean(a4.child) }),
    );

    // 1c. Never evicts an initializing process; throws clear error when all alive slots are active
    a4._initializing = true;
    let blockedAllBusy = false;
    try {
      await ensureProcessSlot(a5, () => {
        a5.child = { pid: 5005 };
      });
    } catch (err) {
      blockedAllBusy = /active agent processes are busy/.test(err.message);
    }
    check(
      'ensureProcessSlot never evicts busy or initializing processes and throws clear error when all slots are active',
      blockedAllBusy && a2.shutdownCount === 0 && a4.shutdownCount === 0 && a5.child === null,
    );
  } finally {
    pool.delete(a1.name);
    pool.delete(a2.name);
    pool.delete(a3.name);
    pool.delete(a4.name);
    pool.delete(a5.name);
    if (prevMax === undefined) delete process.env.AGENTD_MAX_PROCESSES;
    else process.env.AGENTD_MAX_PROCESSES = prevMax;
  }
}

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
    winRoots.some((p) => p.endsWith('/tools/node_modules')) &&
      winRoots.some((p) => p.endsWith('/npm-global/node_modules')) &&
      winRoots.some((p) => p.endsWith('/Roaming/npm/node_modules')) &&
      winRoots.some((p) => p.endsWith('/nodejs/node_modules')),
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
    macRoots.some((p) => p.endsWith('/v22.0.0/lib/node_modules')) &&
      macRoots.some((p) => p.endsWith('/.custom-npm/lib/node_modules')) &&
      macRoots.includes('/opt/homebrew/lib/node_modules') &&
      macRoots.includes('/usr/local/lib/node_modules'),
    JSON.stringify(macRoots),
  );
}

// 3. Live CLI discovery without clis.json manifest or daemon restart
{
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hbus-live-discovery-'));
  const nmDir = join(tmpRoot, 'node_modules');
  const binDir = join(tmpRoot, 'bin');
  mkdirSync(nmDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const prevNm = process.env.AGENTD_NODE_MODULES;
  const prevBin = process.env.AGENTD_BIN_PATH;
  const prevGrok = process.env.GROK_BIN;
  const prevAgy = process.env.AGY_BIN;
  process.env.AGENTD_NODE_MODULES = nmDir;
  process.env.AGENTD_BIN_PATH = binDir;
  delete process.env.GROK_BIN;
  delete process.env.AGY_BIN;

  try {
    const before = Object.fromEntries(cliAvailability(currentInstall()).map((c) => [c.type, c]));
    check(
      'cliAvailability reports uninstalled CLIs cleanly when directories are empty',
      before.qoder?.installed === false && before.grok?.installed === false && Boolean(before.qoder?.authHint),
      JSON.stringify({ qoder: before.qoder, grok: before.grok }),
    );

    // Simulate user newly installing qoder npm package and grok binary while daemon is running
    const qoderPkg = join(nmDir, '@qoder-ai', 'qodercli');
    mkdirSync(qoderPkg, { recursive: true });
    writeFileSync(join(qoderPkg, 'package.json'), JSON.stringify({ name: '@qoder-ai/qodercli', version: '1.1.105' }), 'utf8');
    const grokBin = join(binDir, process.platform === 'win32' ? 'grok.exe' : 'grok');
    writeFileSync(grokBin, '', 'utf8');
    if (process.platform !== 'win32') chmodSync(grokBin, 0o755);

    const after = Object.fromEntries(cliAvailability(currentInstall()).map((c) => [c.type, c]));
    check(
      'newly installed npm CLI and standalone binary are discovered live without restart or clis.json',
      after.qoder?.installed === true && after.grok?.installed === true && after.codex?.installed === false,
      JSON.stringify({ qoder: after.qoder?.installed, grok: after.grok?.installed, codex: after.codex?.installed }),
    );
  } finally {
    if (prevNm === undefined) delete process.env.AGENTD_NODE_MODULES;
    else process.env.AGENTD_NODE_MODULES = prevNm;
    if (prevBin === undefined) delete process.env.AGENTD_BIN_PATH;
    else process.env.AGENTD_BIN_PATH = prevBin;
    if (prevGrok !== undefined) process.env.GROK_BIN = prevGrok;
    if (prevAgy !== undefined) process.env.AGY_BIN = prevAgy;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 4. Per-driver auth error hints
{
  const qoderErr = enrichAuthError('qoder', new Error('Authentication required'));
  const qoderErrAgain = enrichAuthError('qoder', qoderErr);
  check(
    'enrichAuthError attaches driver-specific login command once without duplicating',
    qoderErr.message.includes('qodercli login') && qoderErrAgain.message.split('登录提示（').length === 2,
    qoderErrAgain.message,
  );
  const grokHint = formatAuthHint('grok', 'HTTP 401 Unauthorized');
  check('formatAuthHint resolves grok-specific login command', Boolean(grokHint && grokHint.includes('grok login')), String(grokHint));
  const plainErr = enrichAuthError('codex', new Error('ENOENT: file not found'));
  check('enrichAuthError leaves non-auth errors untouched', plainErr.message === 'ENOENT: file not found', plainErr.message);
}

// 5. Default idle timeout adapts for deep reasoning tiers (8 min default, 10 min for high/xhigh/max)
{
  const prevIdle = process.env.AGENTD_IDLE_RUN_MS;
  delete process.env.AGENTD_IDLE_RUN_MS;
  check(
    'idleRunMs defaults to 8 min and relaxes to 10 min for high/xhigh/max reasoning effort',
    idleRunMs() === 480_000 && idleRunMs('medium') === 480_000 && idleRunMs('high') === 600_000 && idleRunMs('max') === 600_000,
    JSON.stringify({ base: idleRunMs(), med: idleRunMs('medium'), high: idleRunMs('high'), max: idleRunMs('max') }),
  );
  process.env.AGENTD_IDLE_RUN_MS = '90000';
  check('AGENTD_IDLE_RUN_MS explicitly overrides default idle timeout', idleRunMs('high') === 90_000, String(idleRunMs('high')));
  if (prevIdle === undefined) delete process.env.AGENTD_IDLE_RUN_MS;
  else process.env.AGENTD_IDLE_RUN_MS = prevIdle;
}

console.log(process.exitCode ? '\n=> ✗ LIFECYCLE & DISCOVERY TESTS BROKEN' : '\n=> ✓ LIFECYCLE & DISCOVERY TESTS OK');
process.exit(process.exitCode ?? 0);
