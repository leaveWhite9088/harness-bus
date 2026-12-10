import '../lib/isolate.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultBinDirs,
  findMissingPlatformDeps,
  getDriver,
  killProcessTree,
  packageBin,
} from '@harness-bus/drivers';
import { isProcessAlive, waitForProcessExit } from '../../core/base/index.mjs';
import { candidateNodeModuleRoots } from '../../core/env/index.mjs';
import { createDeviceLoginManager } from '../../core/pool/index.mjs';
import { listWorkspaces, resetThreadsForTest, resolveThread } from '../../core/threads/index.mjs';
import { skillTargets } from '../../cli/skill-install.mjs';
import { authDirOf, probeAuth } from '../../../preflight/src/auth.mjs';
import { defaultRoots } from '../../../preflight/src/detect.mjs';
import { auditEntryPaths } from '../../../../scripts/audit-upstream.mjs';
import { check } from '../lib/scheduler.mjs';

const AGENTD_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const MONO_ROOT = dirname(dirname(AGENTD_ROOT));
const HBUS_BIN = join(AGENTD_ROOT, 'cli', 'hbus.mjs');
const PREFLIGHT_BIN = join(MONO_ROOT, 'packages', 'preflight', 'bin', 'preflight.mjs');

console.log('\n=== linux compatibility ===\n');

const tmp = mkdtempSync(join(tmpdir(), 'hbus-linux-compat-'));
try {
  {
    const pkgDir = join(tmp, 'dual-bin-pkg');
    mkdirSync(join(pkgDir, 'bin'), { recursive: true });
    writeFileSync(join(pkgDir, 'bin', 'opencode.exe'), 'win-stub', 'utf8');
    writeFileSync(join(pkgDir, 'bin', 'opencode'), '#!/bin/sh\n', 'utf8');
    const linuxPicked = packageBin(pkgDir, 'opencode', 'bin/opencode.exe', 'linux');
    const winPicked = packageBin(pkgDir, 'opencode', 'bin/opencode.exe', 'win32');
    const missingDir = join(tmp, 'missing-bin-pkg');
    const linuxFallback = packageBin(missingDir, 'claude', 'bin/claude.exe', 'linux');
    const winFallback = packageBin(missingDir, 'claude', 'bin/claude.exe', 'win32');
    check(
      'packageBin prefers POSIX executable over .exe on Linux and keeps .exe on Windows',
      linuxPicked.endsWith('/bin/opencode') &&
        winPicked.endsWith('/bin/opencode.exe') &&
        linuxFallback.endsWith('/bin/claude') &&
        winFallback.endsWith('/bin/claude.exe'),
      JSON.stringify({ linuxPicked, winPicked, linuxFallback, winFallback }),
    );
  }

  {
    const rustNm = join(tmp, 'rust-nm', 'node_modules');
    const toolDir = join(rustNm, 'rust-tool');
    mkdirSync(toolDir, { recursive: true });
    writeFileSync(
      join(toolDir, 'package.json'),
      JSON.stringify({
        name: 'rust-tool',
        version: '1.0.0',
        optionalDependencies: {
          'rust-tool-x86_64-unknown-linux-gnu': '1.0.0',
          'rust-tool-aarch64-unknown-linux-gnu': '1.0.0',
        },
      }),
    );
    const missX64 = findMissingPlatformDeps(toolDir, rustNm, { platform: 'linux', arch: 'x64', env: {} });
    const missIa32 = findMissingPlatformDeps(toolDir, rustNm, { platform: 'linux', arch: 'ia32', env: {} });
    mkdirSync(join(rustNm, 'rust-tool-x86_64-unknown-linux-gnu'), { recursive: true });
    writeFileSync(join(rustNm, 'rust-tool-x86_64-unknown-linux-gnu', 'package.json'), JSON.stringify({ name: 'rust-tool-x86_64-unknown-linux-gnu', version: '1.0.0' }));
    const okX64 = findMissingPlatformDeps(toolDir, rustNm, { platform: 'linux', arch: 'x64', env: {} });
    check(
      'findMissingPlatformDeps maps x86_64 optional deps to linux x64 rather than ia32',
      missX64.join() === 'rust-tool-x86_64-unknown-linux-gnu' && missIa32.length === 0 && okX64.length === 0,
      JSON.stringify({ missX64, missIa32, okX64 }),
    );
  }

  {
    const linuxBins = defaultBinDirs(
      {
        HOME: '/home/dev',
        PATH: '',
        XDG_BIN_HOME: '/home/dev/custom-bin',
        NPM_CONFIG_PREFIX: '/home/dev/npm-prefix',
        PNPM_HOME: '/home/dev/pnpm-bin',
      },
      'linux',
    ).map((d) => d.path.replace(/\\/g, '/'));
    const darwinBins = defaultBinDirs({ HOME: '/Users/dev', PATH: '' }, 'darwin').map((d) => d.path.replace(/\\/g, '/'));
    check(
      'defaultBinDirs includes Linux user/npm/pnpm/bun/system bin paths in POSIX precedence order',
      linuxBins.includes('/home/dev/custom-bin') &&
        linuxBins.includes('/home/dev/npm-prefix/bin') &&
        linuxBins.includes('/home/dev/.npm-global/bin') &&
        linuxBins.includes('/home/dev/pnpm-bin') &&
        linuxBins.includes('/home/dev/.bun/bin') &&
        linuxBins.includes('/usr/local/bin') &&
        linuxBins.includes('/usr/bin') &&
        linuxBins.indexOf('/usr/local/bin') < linuxBins.indexOf('/usr/bin') &&
        darwinBins.includes('/opt/homebrew/bin'),
      JSON.stringify({ linuxBins, darwinBins }),
    );
  }

  {
    const linuxRoots = candidateNodeModuleRoots({
      node: '/opt/custom/bin/node',
      env: { HOME: '/home/dev' },
      platform: 'linux',
      ownToolsDir: null,
    }).map((p) => p.replace(/\\/g, '/'));
    const splitRoots = candidateNodeModuleRoots({
      node: '/opt/custom/bin/node',
      env: { AGENTD_NODE_MODULES: '/nm/a:/nm/b' },
      platform: 'linux',
      ownToolsDir: null,
    }).map((p) => p.replace(/\\/g, '/'));
    const pfRoots = defaultRoots('/nonexistent/bin/node', {
      env: { HOME: tmp },
      platform: 'linux',
      home: tmp,
      spawn: () => ({ status: 1, stdout: '' }),
    }).map((r) => r.path.replace(/\\/g, '/'));
    check(
      'Linux node_modules roots include /usr/lib/node_modules, split with colon, and skip Homebrew',
      linuxRoots.includes('/usr/lib/node_modules') &&
        !linuxRoots.includes('/opt/homebrew/lib/node_modules') &&
        splitRoots.includes('/nm/a') &&
        splitRoots.includes('/nm/b') &&
        (!existsSync('/usr/lib/node_modules') || pfRoots.includes('/usr/lib/node_modules')),
      JSON.stringify({ linuxRoots, splitRoots, pfRoots }),
    );
  }

  {
    const claudeDriver = getDriver('claude');
    const fakeAdapterDir = join(tmp, 'claude-acp');
    const fakeNativeBin = join(tmp, 'native-claude');
    mkdirSync(join(fakeAdapterDir, 'dist'), { recursive: true });
    writeFileSync(join(fakeAdapterDir, 'dist', 'index.js'), 'export {};\n', 'utf8');
    writeFileSync(fakeNativeBin, '#!/bin/sh\necho ok\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(fakeNativeBin, 0o755);
    const nativeInstall = {
      node: process.execPath,
      dir: (n) => (n === '@agentclientprotocol/claude-agent-acp' ? fakeAdapterDir : null),
      bin: (n) => (n === 'claude' ? fakeNativeBin : null),
    };
    const nativeLaunch = claudeDriver.launch(nativeInstall);
    const missingLaunch = claudeDriver.launch({
      node: process.execPath,
      dir: () => null,
      bin: () => null,
    });
    const nativeAudit = auditEntryPaths(claudeDriver, nativeInstall);
    const nativeAuth = probeAuth(claudeDriver, {
      env: {},
      home: tmp,
      install: nativeInstall,
      installed: true,
      run: (cmd, args) => ({
        status: 0,
        stdout: cmd === fakeNativeBin && args.join(' ') === 'auth status' ? '{"loggedIn":true,"authMethod":"oauth"}' : '',
        stderr: '',
      }),
    });
    check(
      'claude driver, auth probe, and upstream audit support native Linux claude binary when npm CLI package is absent',
      nativeLaunch.missing.length === 0 &&
        nativeLaunch.env.CLAUDE_CODE_EXECUTABLE === fakeNativeBin.replace(/\\/g, '/') &&
        missingLaunch.missing.includes('@anthropic-ai/claude-code') &&
        nativeAudit.status === 'ok' &&
        nativeAuth.state === 'authenticated' &&
        nativeAuth.source === 'cli',
      JSON.stringify({ nativeLaunch, missingLaunch, nativeAudit, nativeAuth }),
    );
  }

  {
    const relTargets = skillTargets(tmp, { XDG_CONFIG_HOME: 'relative/cfg', XDG_DATA_HOME: '  relative/data  ' });
    const ocRel = relTargets.find((t) => t.id === 'opencode');
    const absCfg = join(tmp, 'xdg-cfg');
    const absData = join(tmp, 'xdg-data');
    const absTargets = skillTargets(tmp, { XDG_CONFIG_HOME: absCfg, XDG_DATA_HOME: absData });
    const ocAbs = absTargets.find((t) => t.id === 'opencode');
    const ocAuthRel = authDirOf(getDriver('opencode').auth, { XDG_DATA_HOME: 'relative/xdg' }, tmp);
    const ocAuthAbs = authDirOf(getDriver('opencode').auth, { XDG_DATA_HOME: absData }, tmp);
    check(
      'XDG paths ignore relative overrides and honor absolute paths',
      ocRel?.detectDir === join(tmp, '.config', 'opencode') &&
        ocRel?.fallbackDetectDir === join(tmp, '.local', 'share', 'opencode') &&
        ocAbs?.detectDir === join(absCfg, 'opencode') &&
        ocAbs?.fallbackDetectDir === join(absData, 'opencode') &&
        ocAuthRel === join(tmp, '.local', 'share', 'opencode') &&
        ocAuthAbs === join(absData, 'opencode'),
      JSON.stringify({ ocRel, ocAbs, ocAuthRel, ocAuthAbs }),
    );
  }

  {
    const fakeKimiDir = join(tmp, 'kimi-browser-strip');
    const browserFile = join(tmp, 'browser-env.txt');
    mkdirSync(join(fakeKimiDir, 'dist'), { recursive: true });
    writeFileSync(
      join(fakeKimiDir, 'dist', 'main.mjs'),
      [
        "import { writeFileSync } from 'node:fs';",
        'writeFileSync(process.env.BROWSER_FILE, JSON.stringify({ browser: process.env.BROWSER ?? null }));',
        'console.log("https://auth.example.test/device\\ncode: ABCD-1234\\nexpires in 10 minutes");',
        'setTimeout(() => process.exit(0), 120);',
      ].join('\n'),
      'utf8',
    );
    const mgr = createDeviceLoginManager();
    await mgr.start({
      cli: 'kimi',
      install: { node: process.execPath, dir: (n) => (n === '@moonshot-ai/kimi-code' ? fakeKimiDir : null), bin: () => null },
      env: { ...process.env, BROWSER: '/usr/bin/firefox', BROWSER_FILE: browserFile },
    });
    await mgr.wait({ cli: 'kimi', timeoutMs: 5_000 });
    const recorded = JSON.parse(readFileSync(browserFile, 'utf8'));
    check('suppressBrowserPath removes BROWSER env var on Linux headless device login', recorded.browser === null, JSON.stringify(recorded));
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
      'CLI entrypoints carry POSIX node shebang and executable bits',
      hbusHead === '#!/usr/bin/env node' && pfHead === '#!/usr/bin/env node' && execOk,
      JSON.stringify({ hbusHead, pfHead, execOk }),
    );
  }

  if (process.platform !== 'win32') {
    {
      resetThreadsForTest();
      const realWs = join(tmp, 'real-ws');
      const linkWs = join(tmp, 'link-ws');
      mkdirSync(realWs, { recursive: true });
      symlinkSync(realWs, linkWs, 'dir');
      await resolveThread({ cwd: realWs, topic: 'sym', cli: 'dsh' });
      const listed = listWorkspaces({ cwd: linkWs });
      check('listWorkspaces matches symlinked workspace cwd on POSIX', listed.length === 1 && listed[0].threads.length === 1, JSON.stringify(listed));
    }

    {
      const gPidFile = join(tmp, 'orphan-gc.pid');
      const spawner = join(tmp, 'spawn-orphan-gc.mjs');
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
      let gcGone = false;
      try {
        killProcessTree({ pid: leaderPid });
        gcGone = gcPid > 0 ? await waitForProcessExit(gcPid, 2_000, 40) : false;
      } finally {
        if (gcPid > 0 && isProcessAlive(gcPid)) {
          try {
            process.kill(gcPid, 'SIGKILL');
          } catch {
          }
        }
      }
      check(
        'drivers killProcessTree reaps orphaned grandchild process group after detached leader exits',
        gcPid > 0 && gcGone,
        JSON.stringify({ leaderPid, gcPid, gcGone }),
      );
    }

    {
      const uiDataDir = join(tmp, 'ui-sigterm-data');
      const uiPort = 18890 + (process.pid % 500);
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
      if (stillListening) {
        killProcessTree(uiChild);
      }
      check(
        'hbus ui stops backend child cleanly on SIGTERM without leaving an orphan listener',
        listening && exitCode === 0 && !stillListening,
        JSON.stringify({ listening, exitCode, stillListening }),
      );
    }

    {
      const directRun = spawnSync(PREFLIGHT_BIN, ['-h'], { encoding: 'utf8' });
      const directHbus = spawnSync(HBUS_BIN, ['--version'], { encoding: 'utf8' });
      check(
        'direct POSIX execution of hbus and preflight binaries succeeds via shebang',
        directRun.status === 0 && directHbus.status === 0,
        JSON.stringify({ pfStatus: directRun.status, hbusStatus: directHbus.status }),
      );
    }

    {
      const linkScript = join(tmp, 'catalog-sync-link.mjs');
      symlinkSync(join(MONO_ROOT, 'scripts', 'catalog-sync.mjs'), linkScript);
      const r = spawnSync(process.execPath, [linkScript, '--check'], { encoding: 'utf8' });
      check(
        'isMainScript resolves symlinked script entrypoints on POSIX',
        r.status === 0 && /synchronized/i.test(r.stdout),
        JSON.stringify({ status: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() }),
      );
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ LINUX COMPAT FAILED' : '\n=> ✓ LINUX COMPAT OK');
process.exit(process.exitCode ?? 0);
