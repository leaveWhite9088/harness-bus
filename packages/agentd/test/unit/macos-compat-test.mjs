import '../lib/isolate.mjs';
import { spawn, spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cliNodeModuleDirs } from '@harness-bus/catalog';
import {
  defaultBinDirs,
  fallbackNodeModuleRoots,
  findMissingPlatformDeps,
  getDriver,
  killProcessTree,
  packageBin,
  probeNpmGlobalRoot,
} from '@harness-bus/drivers';
import { isProcessAlive as isDriverProcessAlive } from '../../../drivers/shared/index.mjs';
import {
  defaultPosixPipe,
  isMainModule,
  isProcessAlive,
  killTree,
  waitForProcessExit,
} from '../../core/base/index.mjs';
import { candidateNodeModuleRoots } from '../../core/env/index.mjs';
import { createDeviceLoginManager } from '../../core/pool/index.mjs';
import { listWorkspaces, resetThreadsForTest, resolveInside, resolveThread } from '../../core/threads/index.mjs';
import { openBrowser, resolveBrowserOpener } from '../../cli/common.mjs';
import { isMainScript } from '../../../../scripts/catalog-sync.mjs';
import { check } from '../lib/scheduler.mjs';

const AGENTD_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const MONO_ROOT = dirname(dirname(AGENTD_ROOT));
const HBUS_BIN = join(AGENTD_ROOT, 'cli', 'hbus.mjs');
const PREFLIGHT_BIN = join(MONO_ROOT, 'packages', 'preflight', 'bin', 'preflight.mjs');

console.log('\n=== macOS compatibility ===\n');

const tmp = mkdtempSync(join(tmpdir(), 'hbus-macos-compat-'));

async function spawnOrphanGrandchild(prefix) {
  const gPidFile = join(tmp, `${prefix}-gc.pid`);
  const spawner = join(tmp, `${prefix}-spawner.mjs`);
  writeFileSync(
    spawner,
    [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      `writeFileSync(${JSON.stringify(gPidFile)}, String(g.pid));`,
      'g.unref();',
      'process.exit(0);',
    ].join('\n'),
    'utf8',
  );
  const leader = spawn(process.execPath, [spawner], { stdio: 'ignore', detached: true });
  const leaderPid = leader.pid;
  await new Promise((r) => leader.once('exit', r));
  const deadline = Date.now() + 5_000;
  while (!existsSync(gPidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
  const gcPid = existsSync(gPidFile) ? Number(readFileSync(gPidFile, 'utf8').trim()) : 0;
  return { leaderPid, gcPid };
}

try {
  {
    const env = {
      HOME: '/Users/dev',
      PATH: '',
      HOMEBREW_PREFIX: '/opt/custom-brew',
      NVM_BIN: '/Users/dev/.nvm/versions/node/v22.10.0/bin',
      FNM_MULTISHELL_PATH: '/var/folders/aa/bb/T/fnm_multishell_123',
      VOLTA_HOME: '/Users/dev/.custom-volta',
      MISE_DATA_DIR: '/Users/dev/.custom-mise',
      BUN_INSTALL: '/Users/dev/.custom-bun',
      PNPM_HOME: '/Users/dev/custom-pnpm',
      NPM_CONFIG_PREFIX: '/Users/dev/.npm-prefix',
    };
    const macBins = defaultBinDirs(env, 'darwin').map((d) => d.path.replace(/\\/g, '/'));
    check(
      'defaultBinDirs covers Apple Silicon, Intel, nvm, fnm, volta, mise, pnpm, bun, and npm dirs on macOS',
      macBins.includes('/Users/dev/.local/bin') &&
        macBins.includes('/Users/dev/Library/pnpm') &&
        macBins.includes('/Users/dev/custom-pnpm') &&
        macBins.includes('/Users/dev/.custom-volta/bin') &&
        macBins.includes('/Users/dev/.custom-bun/bin') &&
        macBins.includes('/var/folders/aa/bb/T/fnm_multishell_123/bin') &&
        macBins.includes('/Users/dev/Library/Application Support/fnm/aliases/default/bin') &&
        macBins.includes('/Users/dev/.custom-mise/shims') &&
        macBins.includes('/Users/dev/.nvm/versions/node/v22.10.0/bin') &&
        macBins.includes('/Users/dev/.npm-prefix/bin') &&
        macBins.includes('/opt/custom-brew/bin') &&
        macBins.includes('/opt/homebrew/bin') &&
        macBins.includes('/usr/local/bin') &&
        macBins.indexOf('/Users/dev/.local/bin') < macBins.indexOf('/opt/homebrew/bin') &&
        macBins.indexOf('/opt/homebrew/bin') < macBins.indexOf('/usr/local/bin'),
      JSON.stringify(macBins),
    );

    const macFallback = fallbackNodeModuleRoots('/opt/homebrew/Cellar/node/22.22.0/bin/node', {
      env,
      platform: 'darwin',
      home: '/Users/dev',
    }).map((p) => p.replace(/\\/g, '/'));
    const macRoots = candidateNodeModuleRoots({
      node: '/opt/homebrew/Cellar/node/22.22.0/bin/node',
      env,
      platform: 'darwin',
      ownToolsDir: null,
    }).map((p) => p.replace(/\\/g, '/'));
    const splitMac = candidateNodeModuleRoots({
      node: '/opt/homebrew/bin/node',
      env: { AGENTD_NODE_MODULES: '/nm/one:/nm/two' },
      platform: 'darwin',
      ownToolsDir: null,
    }).map((p) => p.replace(/\\/g, '/'));
    const catalogNm = cliNodeModuleDirs(env, '/Users/dev', 'darwin').map((p) => p.replace(/\\/g, '/'));
    check(
      'fallbackNodeModuleRoots and candidateNodeModuleRoots cover macOS Homebrew, nvm, fnm, pnpm, bun, and catalog dirs',
      macFallback.includes('/opt/custom-brew/lib/node_modules') &&
        macFallback.includes('/opt/homebrew/lib/node_modules') &&
        macFallback.includes('/usr/local/lib/node_modules') &&
        macFallback.includes('/Users/dev/.nvm/versions/node/v22.10.0/lib/node_modules') &&
        macFallback.includes('/var/folders/aa/bb/T/fnm_multishell_123/lib/node_modules') &&
        macFallback.includes('/Users/dev/Library/Application Support/fnm/aliases/default/lib/node_modules') &&
        macFallback.includes('/Users/dev/Library/pnpm/global/5/node_modules') &&
        macFallback.includes('/Users/dev/custom-pnpm/global/5/node_modules') &&
        macFallback.includes('/Users/dev/.custom-bun/install/global/node_modules') &&
        macFallback.includes('/Users/dev/.minimax-code/lib/node_modules') &&
        macRoots.includes('/opt/homebrew/lib/node_modules') &&
        splitMac.includes('/nm/one') &&
        splitMac.includes('/nm/two') &&
        catalogNm.includes('/Users/dev/.minimax-code/lib/node_modules'),
      JSON.stringify({ macFallback, splitMac, catalogNm }),
    );
  }

  {
    const nm = join(tmp, 'mac-opt-nm', 'node_modules');
    const pkgDir = join(nm, 'mac-native-tool');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: 'mac-native-tool',
        version: '1.0.0',
        optionalDependencies: {
          'mac-native-tool-x86_64-apple-darwin': '1.0.0',
          'mac-native-tool-aarch64-apple-darwin': '1.0.0',
        },
      }),
    );
    const missIntel = findMissingPlatformDeps(pkgDir, nm, { platform: 'darwin', arch: 'x64', env: {} });
    const missArm = findMissingPlatformDeps(pkgDir, nm, { platform: 'darwin', arch: 'arm64', env: {} });
    const missIa32 = findMissingPlatformDeps(pkgDir, nm, { platform: 'darwin', arch: 'ia32', env: {} });

    const uniDir = join(nm, 'mac-uni-tool');
    mkdirSync(uniDir, { recursive: true });
    writeFileSync(
      join(uniDir, 'package.json'),
      JSON.stringify({
        name: 'mac-uni-tool',
        version: '1.0.0',
        optionalDependencies: {
          'mac-uni-tool-darwin-universal': '1.0.0',
        },
      }),
    );
    const missUni = findMissingPlatformDeps(uniDir, nm, { platform: 'darwin', arch: 'arm64', env: {} });

    const osxDir = join(nm, 'mac-osx-tool');
    mkdirSync(osxDir, { recursive: true });
    writeFileSync(
      join(osxDir, 'package.json'),
      JSON.stringify({
        name: 'mac-osx-tool',
        version: '1.0.0',
        optionalDependencies: {
          'mac-osx-tool-osx-arm64': '1.0.0',
        },
      }),
    );
    const missOsx = findMissingPlatformDeps(osxDir, nm, { platform: 'darwin', arch: 'arm64', env: {} });

    check(
      'findMissingPlatformDeps maps Intel x86_64-apple-darwin, Apple Silicon aarch64, universal, and osx tokens accurately',
      missIntel.join() === 'mac-native-tool-x86_64-apple-darwin' &&
        missArm.join() === 'mac-native-tool-aarch64-apple-darwin' &&
        missIa32.length === 0 &&
        missUni.join() === 'mac-uni-tool-darwin-universal' &&
        missOsx.join() === 'mac-osx-tool-osx-arm64',
      JSON.stringify({ missIntel, missArm, missIa32, missUni, missOsx }),
    );
  }

  {
    const dualDir = join(tmp, 'dual-mac-pkg');
    mkdirSync(join(dualDir, 'bin'), { recursive: true });
    writeFileSync(join(dualDir, 'bin', 'opencode.exe'), 'win', 'utf8');
    writeFileSync(join(dualDir, 'bin', 'opencode'), '#!/bin/sh\n', 'utf8');
    const exeOnlyDir = join(tmp, 'exe-only-mac-pkg');
    mkdirSync(join(exeOnlyDir, 'bin'), { recursive: true });
    writeFileSync(join(exeOnlyDir, 'bin', 'claude.exe'), 'macho', 'utf8');
    const missingDir = join(tmp, 'missing-mac-pkg');
    const pickedDual = packageBin(dualDir, 'opencode', 'bin/opencode.exe', 'darwin');
    const pickedExeOnly = packageBin(exeOnlyDir, 'claude', 'bin/claude.exe', 'darwin');
    const pickedMissing = packageBin(missingDir, 'claude', 'bin/claude.exe', 'darwin');
    check(
      'packageBin on macOS prefers POSIX binary over .exe, retains lone existing .exe fallback, and defaults to POSIX when absent',
      pickedDual.endsWith('/bin/opencode') &&
        pickedExeOnly.endsWith('/bin/claude.exe') &&
        pickedMissing.endsWith('/bin/claude'),
      JSON.stringify({ pickedDual, pickedExeOnly, pickedMissing }),
    );
  }

  {
    const desktop = resolveBrowserOpener('http://127.0.0.1:8787', { platform: 'darwin', env: {} });
    const sshConn = resolveBrowserOpener('http://127.0.0.1:8787', { platform: 'darwin', env: { SSH_CONNECTION: '10.0.0.2 50000 10.0.0.1 22' } });
    const sshClient = resolveBrowserOpener('http://127.0.0.1:8787', { platform: 'darwin', env: { SSH_CLIENT: '10.0.0.2 50000 22' } });
    const sshTty = resolveBrowserOpener('http://127.0.0.1:8787', { platform: 'darwin', env: { SSH_TTY: '/dev/ttys002' } });
    const sshCustom = resolveBrowserOpener('http://127.0.0.1:8787', {
      platform: 'darwin',
      env: { SSH_CONNECTION: '10.0.0.2 50000 10.0.0.1 22', BROWSER: '/usr/local/bin/code-open' },
    });
    const sshOpenRes = openBrowser('http://127.0.0.1:8787', { platform: 'darwin', env: { SSH_TTY: '/dev/ttys002' } });
    check(
      'resolveBrowserOpener and openBrowser use open on macOS desktop, skip under SSH, and honor BROWSER over SSH',
      desktop?.cmd === 'open' &&
        sshConn === null &&
        sshClient === null &&
        sshTty === null &&
        sshCustom?.cmd === '/usr/local/bin/code-open' &&
        sshOpenRes === false,
      JSON.stringify({ desktop, sshConn, sshClient, sshTty, sshCustom, sshOpenRes }),
    );
  }

  {
    const longMacTmp = '/var/folders/fn/chb49kqj4zq39x03drvnwgzr0000gn/T/agentd-test-abc123/tmp';
    const longDataDir = posix.join(longMacTmp, '中文目录', 'deep-workspace-data');
    const pipe = defaultPosixPipe(longDataDir, { tmpDir: longMacTmp, uid: 1234567890 });
    check(
      'defaultPosixPipe stays within macOS 104-byte Unix socket limit under long /var/folders tmpdir and UTF-8 paths',
      Buffer.byteLength(pipe) <= 100 && pipe.startsWith('/tmp/hbus-1234567890-'),
      JSON.stringify({ pipe, bytes: Buffer.byteLength(pipe) }),
    );
  }

  {
    const fakeKimiDir = join(tmp, 'kimi-mac-nobrowser');
    const outFile = join(tmp, 'mac-nobrowser.json');
    mkdirSync(join(fakeKimiDir, 'dist'), { recursive: true });
    writeFileSync(
      join(fakeKimiDir, 'dist', 'main.mjs'),
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "const child = spawn('open', ['https://example.test'], { stdio: 'ignore' });",
        "child.once('error', (err) => {",
        "  writeFileSync(process.env.OUT_FILE, JSON.stringify({",
        '    browser: process.env.BROWSER ?? null,',
        '    noBrowser: process.env.NO_BROWSER ?? null,',
        '    openErr: err.code ?? err.message,',
        '  }));',
        '  console.log("https://auth.example.test/device\\ncode: MAC1-2345\\nexpires in 10 minutes");',
        '  setTimeout(() => process.exit(0), 120);',
        '});',
      ].join('\n'),
      'utf8',
    );
    const mgr = createDeviceLoginManager();
    await mgr.start({
      cli: 'kimi',
      install: { node: process.execPath, dir: (n) => (n === '@moonshot-ai/kimi-code' ? fakeKimiDir : null), bin: () => null },
      env: { ...process.env, BROWSER: '/usr/bin/open', OUT_FILE: outFile },
    });
    await mgr.wait({ cli: 'kimi', timeoutMs: 5_000 });
    const rec = JSON.parse(readFileSync(outFile, 'utf8'));
    check(
      'suppressBrowserPath blocks open, clears BROWSER, and sets NO_BROWSER=1 during headless device login',
      rec.browser === null && rec.noBrowser === '1' && rec.openErr === 'ENOENT',
      JSON.stringify(rec),
    );
  }

  {
    const hbusHead = readFileSync(HBUS_BIN, 'utf8').split(/\r?\n/, 1)[0];
    const pfHead = readFileSync(PREFLIGHT_BIN, 'utf8').split(/\r?\n/, 1)[0];
    let execOk = true;
    if (process.platform !== 'win32') {
      try {
        accessSync(HBUS_BIN, constants.X_OK);
        accessSync(PREFLIGHT_BIN, constants.X_OK);
      } catch {
        execOk = false;
      }
    }
    check(
      'CLI entrypoints carry POSIX node shebang and executable permissions',
      hbusHead === '#!/usr/bin/env node' && pfHead === '#!/usr/bin/env node' && execOk,
      JSON.stringify({ hbusHead, pfHead, execOk }),
    );
  }

  if (process.platform === 'darwin') {
    {
      const fakeGlobal = join(tmp, 'npm-fallback-root');
      mkdirSync(fakeGlobal, { recursive: true });
      const calls = [];
      const probed = probeNpmGlobalRoot({
        env: { PATH: '' },
        platform: 'darwin',
        spawn: (cmd) => {
          calls.push(cmd);
          if (cmd === 'npm') return { status: null, error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), stdout: '' };
          return { status: 0, stdout: `${fakeGlobal}\n` };
        },
      });
      check(
        'probeNpmGlobalRoot recovers on macOS when PATH lacks npm by probing sibling or Homebrew npm',
        probed === fakeGlobal && calls.length >= 2 && calls[0] === 'npm',
        JSON.stringify({ probed, calls }),
      );
    }

    {
      const hasPy = spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0;
      if (hasPy) {
        const zInfo = await new Promise((resolveDone) => {
          const py = spawn(
            'python3',
            [
              '-c',
              'import os, time\npid = os.fork()\nif pid == 0:\n    os._exit(0)\ntime.sleep(0.15)\nprint(pid, flush=True)\ntime.sleep(5)\n',
            ],
            { stdio: ['ignore', 'pipe', 'pipe'] },
          );
          const timer = setTimeout(() => {
            killTree(py);
            resolveDone({ zpid: 0, baseAlive: null, driverAlive: null, emptyPathAlive: null, kill0Ok: false });
          }, 5_000);
          py.stdout.once('data', (chunk) => {
            clearTimeout(timer);
            const zpid = Number(String(chunk).trim());
            let kill0Ok = true;
            try {
              process.kill(zpid, 0);
            } catch {
              kill0Ok = false;
            }
            const baseAlive = isProcessAlive(zpid);
            const driverAlive = isDriverProcessAlive(zpid);
            const prevPath = process.env.PATH;
            process.env.PATH = '';
            let emptyPathAlive = true;
            try {
              emptyPathAlive = isProcessAlive(zpid);
            } finally {
              process.env.PATH = prevPath;
            }
            killTree(py);
            resolveDone({ zpid, baseAlive, driverAlive, emptyPathAlive, kill0Ok });
          });
        });
        check(
          'isProcessAlive treats macOS unreaped zombie (Z/Z+) as exited even with empty PATH',
          zInfo.zpid > 0 && zInfo.kill0Ok === true && zInfo.baseAlive === false && zInfo.driverAlive === false && zInfo.emptyPathAlive === false,
          JSON.stringify(zInfo),
        );
      }
    }

    {
      const r1 = await spawnOrphanGrandchild('mac-core-tree');
      const r2 = await spawnOrphanGrandchild('mac-drv-tree');
      let g1Gone = false;
      let g2Gone = false;
      const prevPath = process.env.PATH;
      try {
        process.env.PATH = '';
        killTree({ pid: r1.leaderPid });
        killProcessTree({ pid: r2.leaderPid });
        g1Gone = r1.gcPid > 0 ? await waitForProcessExit(r1.gcPid, 2_000, 40) : false;
        g2Gone = r2.gcPid > 0 ? await waitForProcessExit(r2.gcPid, 2_000, 40) : false;
      } finally {
        process.env.PATH = prevPath;
        if (r1.gcPid > 0 && isProcessAlive(r1.gcPid)) try { process.kill(r1.gcPid, 'SIGKILL'); } catch {}
        if (r2.gcPid > 0 && isProcessAlive(r2.gcPid)) try { process.kill(r2.gcPid, 'SIGKILL'); } catch {}
      }
      check(
        'killTree and killProcessTree reap orphaned grandchild process groups on macOS even with empty PATH',
        r1.gcPid > 0 && r2.gcPid > 0 && g1Gone && g2Gone,
        JSON.stringify({ r1, r2, g1Gone, g2Gone }),
      );
    }

    {
      const macTmpBase = mkdtempSync(join('/tmp', 'hbus-mac-sym-'));
      try {
        resetThreadsForTest();
        const wsMixed = join(macTmpBase, 'MyMacWs');
        const wsLower = join(macTmpBase, 'mymacws');
        const privateWs = join(realpathSync.native(macTmpBase), 'MyMacWs');
        mkdirSync(wsMixed, { recursive: true });
        await resolveThread({ cwd: wsMixed, topic: 'mac-sym', cli: 'dsh' });
        const viaTmp = listWorkspaces({ cwd: wsMixed });
        const viaPrivate = listWorkspaces({ cwd: privateWs });
        const insideViaTmp = resolveInside(privateWs, wsMixed);
        let caseInsensitive = false;
        try {
          const s1 = statSync(wsMixed);
          const s2 = statSync(wsLower);
          caseInsensitive = s1.dev === s2.dev && s1.ino === s2.ino;
        } catch {
        }
        const viaLower = caseInsensitive ? listWorkspaces({ cwd: wsLower }) : viaPrivate;
        check(
          '/tmp -> /private/tmp and APFS case differences match the same workspace cleanly on macOS',
          viaTmp.length === 1 &&
            viaPrivate.length === 1 &&
            viaLower.length === 1 &&
            insideViaTmp === privateWs,
          JSON.stringify({ tmpLen: viaTmp.length, privLen: viaPrivate.length, lowerLen: viaLower.length, insideViaTmp, privateWs }),
        );
      } finally {
        rmSync(macTmpBase, { recursive: true, force: true });
      }
    }

    {
      const prevArgv1 = process.argv[1];
      const linkEntry = join(tmp, 'entry-link.mjs');
      const targetScript = join(MONO_ROOT, 'scripts', 'catalog-sync.mjs');
      symlinkSync(targetScript, linkEntry);
      let mainSym = false;
      let scriptSym = false;
      let mainCase = true;
      try {
        process.argv[1] = linkEntry;
        mainSym = isMainModule(pathToFileURL(targetScript).href);
        scriptSym = isMainScript(pathToFileURL(targetScript).href);
        const lowered = targetScript.replace('/Users/', '/users/');
        if (lowered !== targetScript && existsSync(lowered)) {
          process.argv[1] = lowered;
          mainCase = isMainModule(pathToFileURL(targetScript).href) && isMainScript(pathToFileURL(targetScript).href);
        }
      } finally {
        process.argv[1] = prevArgv1;
      }
      check(
        'isMainModule and isMainScript resolve symlinks and APFS case differences via realpathSync.native',
        mainSym && scriptSym && mainCase,
        JSON.stringify({ mainSym, scriptSym, mainCase }),
      );
    }

    {
      const fakeHome = join(tmp, 'pw-home');
      const pwDir = join(fakeHome, 'Library', 'Caches', 'ms-playwright');
      mkdirSync(pwDir, { recursive: true });
      const codex = getDriver('codex');
      const applied = codex.provider.apply({
        provider: { id: 'p1', apiKey: 'sk-test-pw-1234', models: ['gpt-5'] },
        endpoint: 'https://api.example.test/v1',
        model: 'gpt-5',
        env: { HOME: fakeHome },
      });
      const cfg = JSON.parse(applied.env.CODEX_CONFIG);
      check(
        'codex driver resolves macOS ~/Library/Caches/ms-playwright honoring env.HOME',
        cfg['shell_environment_policy.set.PLAYWRIGHT_BROWSERS_PATH'] === pwDir,
        JSON.stringify({ cfg, pwDir }),
      );
    }

    {
      const uiDataDir = join(tmp, 'mac-ui-sigterm');
      const uiPort = 18910 + (process.pid % 400);
      const uiChild = spawn(process.execPath, [HBUS_BIN, 'ui', '--port', String(uiPort), '--no-open'], {
        env: {
          ...process.env,
          AGENTD_DATA_DIR: uiDataDir,
          HBUS_NO_UPDATE_CHECK: '1',
          BACKEND_SPAWN_DAEMON: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let listening = false;
      for (let i = 0; i < 40; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${uiPort}/api/health`);
          if (r.status === 200 || r.status === 502) {
            listening = true;
            break;
          }
        } catch {
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      process.kill(uiChild.pid, 'SIGTERM');
      const exitCode = await new Promise((resolveExit) => {
        const t = setTimeout(() => resolveExit(-1), 5_000);
        uiChild.once('exit', (code) => {
          clearTimeout(t);
          resolveExit(code);
        });
      });
      await new Promise((r) => setTimeout(r, 200));
      let stillListening = false;
      try {
        await fetch(`http://127.0.0.1:${uiPort}/api/health`);
        stillListening = true;
      } catch {
      }
      if (stillListening) killProcessTree(uiChild);
      check(
        'hbus ui stops backend child cleanly on SIGTERM on macOS without leaving an orphan listener',
        listening && exitCode === 0 && !stillListening,
        JSON.stringify({ listening, exitCode, stillListening }),
      );
    }

    {
      const directPf = spawnSync(PREFLIGHT_BIN, ['-h'], { encoding: 'utf8' });
      const directHbus = spawnSync(HBUS_BIN, ['--version'], { encoding: 'utf8' });
      check(
        'direct macOS execution of hbus.mjs and preflight.mjs succeeds via shebang',
        directPf.status === 0 && directHbus.status === 0,
        JSON.stringify({ pfStatus: directPf.status, hbusStatus: directHbus.status }),
      );
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ MACOS COMPAT FAILED' : '\n=> ✓ MACOS COMPAT OK');
process.exit(process.exitCode ?? 0);
