import '../lib/isolate.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wantedBinaries } from '@harness-bus/drivers';
import { hasCredentialish } from '../../../preflight/src/auth.mjs';
import { detectBinaries } from '../../../preflight/src/detect.mjs';
import { defaultPosixPipe } from '../../core/base/index.mjs';
import { connect, isRunning } from '../../client/index.mjs';
import {
  formatModels,
  installSkills,
  mergeAuthReport,
  parseArgv,
  runCli,
  uninstallSkills,
  writeUpdateCache,
} from '../../cli/index.mjs';
import { threadCommandRef } from '../../cli/format.mjs';
import { runProviderCli } from '../../cli/provider.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MONO_ROOT = dirname(dirname(dirname(dirname(HERE))));
const PREFLIGHT_BIN = join(MONO_ROOT, 'packages', 'preflight', 'bin', 'preflight.mjs');
const HBUS_BIN = join(MONO_ROOT, 'packages', 'agentd', 'cli', 'hbus.mjs');

let failed = false;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failed = true;
};

async function captureCli(argv) {
  const out = [];
  const err = [];
  const code = await runCli(argv, { out: (s) => out.push(String(s)), err: (s) => err.push(String(s)) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

console.log('\n=== CLI, preflight & UX reliability fixes ===\n');

const tmp = mkdtempSync(join(tmpdir(), 'hbus-cli-ux-fixes-'));
try {
  {
    const okUpper = hasCredentialish({ OPENAI_API_KEY: 'sk-test-upper-1234' });
    const badAuthUrl = hasCredentialish({ authURL: 'https://auth.example.com' });
    const badUpperUrl = hasCredentialish({ AUTH_URL: 'https://auth.example.com' });
    const badApiKeyEnv = hasCredentialish({ API_KEY_ENV: 'OPENAI_API_KEY' });
    check(
      'preflight splitKeyWords recognizes ALL-CAPS credential keys and rejects acronym metadata keys',
      okUpper === true && badAuthUrl === false && badUpperUrl === false && badApiKeyEnv === false,
      JSON.stringify({ okUpper, badAuthUrl, badUpperUrl, badApiKeyEnv }),
    );
  }

  {
    const pathDir = join(tmp, 'path-bins');
    const overrideDir = join(tmp, 'override-bins');
    mkdirSync(pathDir, { recursive: true });
    mkdirSync(overrideDir, { recursive: true });
    const ext = process.platform === 'win32' ? '.exe' : '';
    const pathBin = join(pathDir, `step${ext}`);
    const customBin = join(overrideDir, `custom-step${ext}`);
    writeFileSync(pathBin, '', 'utf8');
    writeFileSync(customBin, '', 'utf8');
    if (process.platform !== 'win32') {
      chmodSync(pathBin, 0o755);
      chmodSync(customBin, 0o755);
    }
    const stepWanted = wantedBinaries().filter((b) => b.name === 'step');
    const verifiedVer = stepWanted[0].version;
    const probed = [];
    const det = detectBinaries(stepWanted, [{ label: 'PATH', path: pathDir }], {
      env: { STEP_BIN: customBin },
      readVersion: (f) => {
        probed.push(f);
        return f === pathBin ? verifiedVer : '9.9.9';
      },
    });
    check(
      'detectBinaries honors explicit STEP_BIN override over verified-version binary in PATH without probing fallback binaries',
      det.step.dir === customBin && det.step.source === 'STEP_BIN' && det.step.version === '9.9.9' &&
        probed.length === 1 && probed[0] === customBin,
      JSON.stringify({ step: det.step, probed }),
    );
  }

  {
    const emptyNm = join(tmp, 'empty-nm');
    mkdirSync(emptyNm, { recursive: true });
    const pfEnv = { ...process.env, AGENTD_NODE_MODULES: emptyNm, AGENTD_DATA_DIR: join(tmp, 'pf-data') };
    const eqType = spawnSync(process.execPath, [PREFLIGHT_BIN, 'check', '--type=claude', '--json'], {
      encoding: 'utf8',
      env: pfEnv,
      windowsHide: true,
    });
    const eqJson = eqType.status === 0 ? JSON.parse(eqType.stdout) : null;
    const missType = spawnSync(process.execPath, [PREFLIGHT_BIN, 'check', '--type', '--json'], {
      encoding: 'utf8',
      env: pfEnv,
      windowsHide: true,
    });
    const dryJson = spawnSync(process.execPath, [PREFLIGHT_BIN, 'install', '--type=claude', '--json'], {
      encoding: 'utf8',
      env: pfEnv,
      windowsHide: true,
    });
    let dryParsed = null;
    try {
      dryParsed = JSON.parse(dryJson.stdout);
    } catch {
    }
    check(
      'preflight CLI supports --type=val, scopes check output, rejects missing --type, and emits pure JSON on install --json',
      eqType.status === 0 &&
        eqJson?.rows?.length === 1 &&
        eqJson.rows[0].type === 'claude' &&
        missType.status === 2 &&
        dryJson.status === 0 &&
        dryParsed?.dryRun === true,
      JSON.stringify({ eqStatus: eqType.status, rowLen: eqJson?.rows?.length, missStatus: missType.status, dryStatus: dryJson.status, dryRun: dryParsed?.dryRun }),
    );
  }

  {
    const fakeServer = net.createServer((sock) => {
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.op === 'hello') {
            sock.write(`${JSON.stringify({ id: msg.id, ok: true, result: { protocol: 999, pid: process.pid, epoch: 'old' } })}\n`);
          } else if (msg.op === 'daemon.shutdown') {
            sock.write(`${JSON.stringify({ id: msg.id, ok: true, result: { stopping: true, pid: process.pid } })}\n`);
          }
        }
      });
    });
    await new Promise((r) => fakeServer.listen(0, '127.0.0.1', r));
    const port = fakeServer.address().port;
    let strictErr = null;
    try {
      await connect({ spawnOnDemand: false, endpoint: { host: '127.0.0.1', port } });
    } catch (err) {
      strictErr = err;
    }
    const compatClient = await connect({ spawnOnDemand: false, endpoint: { host: '127.0.0.1', port }, allowProtocolMismatch: true });
    const shutRes = await compatClient.call('daemon.shutdown', {});
    compatClient.close();
    await new Promise((r) => fakeServer.close(r));
    check(
      'connect rejects protocol mismatch by default but allows shutdown via allowProtocolMismatch=true',
      Boolean(strictErr && /protocol mismatch/i.test(strictErr.message)) && shutRes?.stopping === true,
      JSON.stringify({ strictErr: strictErr?.message, shutRes }),
    );
  }

  {
    const pFalse = parseArgv(['uninstall', '--force=false', '--json=0']);
    const pShortN = parseArgv(['logs', '-n=15']);
    const pBadShort = await captureCli(['run', '-m=gpt-5', 'hello']);
    const pFlagOnly = await captureCli(['--json']);
    check(
      'parseArgv and runCli handle boolean=false/0, -n= and -m=, and reject flag-only invocations',
      pFalse.flags.force === false &&
        pFalse.flags.json === false &&
        pShortN.flags.n === '15' &&
        pBadShort.code === 2 &&
        pBadShort.err.includes('-m') &&
        pFlagOnly.code === 2,
      JSON.stringify({
        force: pFalse.flags.force,
        json: pFalse.flags.json,
        shortN: pShortN.flags.n,
        badShort: pBadShort.code,
        flagOnly: pFlagOnly.code,
      }),
    );
  }

  {
    const updDir = join(tmp, 'upd-pipe-data');
    writeUpdateCache({ checkedAt: Date.now(), latest: '99.0.0' }, updDir);
    const r = spawnSync(process.execPath, [HBUS_BIN, 'stop'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        AGENTD_DATA_DIR: updDir,
        AGENTD_PIPE: process.platform === 'win32' ? `\\\\.\\pipe\\hbus-upd-pipe-${Date.now().toString(36)}` : defaultPosixPipe(updDir),
        HBUS_NO_UPDATE_CHECK: '0',
      },
      windowsHide: true,
    });
    check(
      'piped hbus stdout is never polluted by update notice',
      r.status === 0 && !r.stdout.includes('99.0.0') && !r.stdout.includes('hbus upgrade'),
      JSON.stringify({ status: r.status, stdout: r.stdout }),
    );
  }

  {
    const bigData = join(tmp, 'big-pipe-data');
    mkdirSync(join(bigData, 'global'), { recursive: true });
    const bigLine = 'X'.repeat(500);
    writeFileSync(
      join(bigData, 'global', 'agentd.log'),
      Array.from({ length: 400 }, (_, i) => `L${String(i).padStart(4, '0')}-${bigLine}`).join('\n') + '\n',
      'utf8',
    );
    const bigPipe = process.platform === 'win32' ? `\\\\.\\pipe\\hbus-big-pipe-${Date.now().toString(36)}` : defaultPosixPipe(bigData);
    const bigProbe = await new Promise((resolveDone) => {
      const child = spawn(process.execPath, [HBUS_BIN, 'logs', '-n', '500'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, AGENTD_DATA_DIR: bigData, AGENTD_PIPE: bigPipe, HBUS_NO_UPDATE_CHECK: '1' },
      });
      let out = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => (out += d));
      child.once('close', (code) => resolveDone({ code, len: out.length, hasLast: out.includes('L0399-') }));
    });
    const epipeProbe = await new Promise((resolveDone) => {
      const child = spawn(process.execPath, [HBUS_BIN, 'logs', '-n', '500'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, AGENTD_DATA_DIR: bigData, AGENTD_PIPE: bigPipe, HBUS_NO_UPDATE_CHECK: '1' },
      });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => (stderr += d));
      child.stdout.once('data', () => child.stdout.destroy());
      child.once('close', (code) => resolveDone({ code, stderr }));
    });
    check(
      'hbus CLI flushes >200KB piped stdout without truncation and exits cleanly on EPIPE',
      bigProbe.code === 0 && bigProbe.len > 200_000 && bigProbe.hasLast && epipeProbe.code === 0 && !/EPIPE/.test(epipeProbe.stderr),
      JSON.stringify({ bigProbe, epipeProbe }),
    );
  }

  {
    const merged = mergeAuthReport({
      preflight: {
        results: [
          { type: 'claude', installed: true, state: 'unauthenticated', supportsProvider: true, providerProtocols: ['anthropic'], checks: [], guidance: [] },
          { type: 'codex', installed: true, state: 'unauthenticated', supportsProvider: true, providerProtocols: ['openai'], checks: [], guidance: [] },
        ],
      },
      providers: [
        {
          id: 'openai-only',
          types: ['claude', 'codex'],
          protocols: ['openai'],
          support: [
            { type: 'claude', supported: false, enabled: true },
            { type: 'codex', supported: true, enabled: true },
          ],
        },
        {
          id: 'offline-openai',
          types: ['claude', 'codex'],
          endpoints: { openai: 'https://relay.example/v1' },
        },
      ],
    });
    const claudeRow = merged.results.find((r) => r.type === 'claude');
    const codexRow = merged.results.find((r) => r.type === 'codex');
    const claudeModels = formatModels({
      cli: 'claude',
      catalog: { models: [] },
      providers: [
        {
          id: 'openai-only',
          name: 'OpenAI Only',
          types: ['claude', 'codex'],
          models: ['gpt-5'],
          support: [{ type: 'claude', supported: false, enabled: true }],
        },
      ],
    });
    const badAuthTimeout = await captureCli(['auth', 'wait', 'codex', '--timeout', '0.1']);
    const refTilde = threadCommandRef({ topic: 'v1~v2', thread: 'ws-a~v1-1234' });
    const refDash = threadCommandRef({ topic: '-weird', thread: 'ws-a~weird-1234' });
    check(
      'providerMatchesCli & formatModels enforce protocol compatibility, auth rejects 0.1 timeout, and threadCommandRef avoids ~/leading-dash topics',
      claudeRow.readiness === 'unconfigured' &&
        claudeRow.channels.length === 0 &&
        codexRow.readiness === 'channel-ready' &&
        codexRow.channels.length === 2 &&
        !claudeModels.includes('--provider openai-only') &&
        badAuthTimeout.code === 2 &&
        refTilde === 'ws-a~v1-1234' &&
        refDash === 'ws-a~weird-1234',
      JSON.stringify({ claude: claudeRow.channels, codex: codexRow.channels, badAuthTimeout: badAuthTimeout.code, refTilde, refDash }),
    );
  }

  {
    const blankFile = join(tmp, 'blank-prompt.txt');
    writeFileSync(blankFile, '   \n\t  ', 'utf8');
    const badSpec = join(tmp, 'bad-spec.json');
    writeFileSync(badSpec, '{not json', 'utf8');
    const noPromptSpec = join(tmp, 'no-prompt-spec.json');
    writeFileSync(noPromptSpec, JSON.stringify([{ cli: 'codex' }]), 'utf8');

    const blankRun = await captureCli(['run', '--file', blankFile]);
    const conflictFan = await captureCli(['fanout', '--targets', 'codex', '--spec-file', noPromptSpec, 'hi']);
    const parseErrFan = await captureCli(['fanout', '--spec-file', badSpec, 'hi']);
    const noPromptFan = await captureCli(['fanout', '--spec-file', noPromptSpec]);
    const offlineWait = await captureCli(['wait', '--json']);
    const daemonAfterWait = await isRunning();

    check(
      'dispatch CLI validates blank prompts and fanout spec-file errors cleanly, and offline wait returns empty without spawning daemon',
      blankRun.code === 2 &&
        conflictFan.code === 2 &&
        parseErrFan.code === 2 &&
        noPromptFan.code === 2 &&
        offlineWait.code === 0 &&
        JSON.parse(offlineWait.out).reason === 'empty' &&
        !daemonAfterWait,
      JSON.stringify({
        blankRun: blankRun.code,
        conflictFan: conflictFan.code,
        parseErrFan: parseErrFan.code,
        noPromptFan: noPromptFan.code,
        offlineWait: offlineWait.code,
        daemonAfterWait,
      }),
    );
  }

  {
    const isoZeroHook = await captureCli(['thread', 'isolation', 'set', '--hook-timeout', '0']);
    const initBadTarget = await captureCli(['init', '--targets', 'nonexistent-client']);
    const uninstBadTarget = await captureCli(['uninstall', '--targets', 'nonexistent-client']);

    check(
      'manage & lifecycle CLI reject zero hook timeout and unknown skill targets',
      isoZeroHook.code === 2 && initBadTarget.code === 2 && uninstBadTarget.code === 2,
      JSON.stringify({
        isoZeroHook: isoZeroHook.code,
        initBadTarget: initBadTarget.code,
        uninstBadTarget: uninstBadTarget.code,
      }),
    );
  }

  {
    const fakeHome = join(tmp, 'skill-home');
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
    installSkills({ homeDir: fakeHome });
    writeFileSync(join(fakeHome, '.claude', 'skills', 'harness-bus', 'references', 'custom.md'), '# User Custom\n', 'utf8');
    const firstRm = uninstallSkills({ homeDir: fakeHome }).find((r) => r.id === 'claude');
    const secondRm = uninstallSkills({ homeDir: fakeHome }).find((r) => r.id === 'claude');
    check(
      'uninstallSkills reports removed=false on repeated runs when only preserved custom.md remains',
      firstRm?.removed === true &&
        firstRm?.customPreserved === true &&
        secondRm?.removed === false &&
        secondRm?.customPreserved === true &&
        existsSync(join(fakeHome, '.claude', 'skills', 'harness-bus', 'references', 'custom.md')),
      JSON.stringify({ firstRm, secondRm }),
    );
  }

  {
    const errOut = [];
    const emptyKeyCode = await runProviderCli({
      cmd: 'provider',
      rest: ['add', 'p1'],
      flags: { openai: 'https://relay.example/v1', 'api-key': '', models: 'm1' },
      io: { out: () => {}, err: (s) => errOut.push(s) },
      print: () => {},
      withDaemon: async () => {
        throw new Error('should not call daemon');
      },
    });
    const updDiscErr = [];
    const updDiscCode = await runProviderCli({
      cmd: 'provider',
      rest: ['update', 'p1'],
      flags: { discover: true },
      io: { out: () => {}, err: (s) => updDiscErr.push(s) },
      print: () => {},
      withDaemon: async (fn) =>
        fn({
          call: async (op) => {
            if (op === 'provider.list') {
              return { providers: [{ id: 'p1', name: 'P1', endpoints: { openai: 'https://relay.example/v1' }, models: ['m1'], types: ['codex'] }] };
            }
            if (op === 'provider.discover') {
              return { models: [], contexts: {}, errors: { openai: 'HTTP 401 unauthorized' } };
            }
            throw new Error(`unexpected op ${op}`);
          },
        }),
    });
    check(
      'provider CLI rejects empty --api-key= and fails loudly when provider update --discover returns errors',
      emptyKeyCode === 1 &&
        errOut.some((s) => /不能为空/.test(s)) &&
        updDiscCode === 1 &&
        updDiscErr.some((s) => /HTTP 401 unauthorized/.test(s)),
      JSON.stringify({ emptyKeyCode, errOut, updDiscCode, updDiscErr }),
    );
  }

  {
    const foreign = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'unrelated-app' }));
    });
    await new Promise((r) => foreign.listen(0, '127.0.0.1', r));
    const foreignPort = foreign.address().port;
    try {
      const uiRes = spawnSync(process.execPath, [HBUS_BIN, 'ui', '--port', String(foreignPort), '--no-open'], {
        encoding: 'utf8',
        env: { ...process.env, HBUS_NO_UPDATE_CHECK: '1' },
        timeout: 10_000,
        windowsHide: true,
      });
      check(
        'hbus ui does not misidentify foreign {"ok":true} server as Harness Bus dashboard',
        uiRes.status !== 0 && !uiRes.stdout.includes('本地仪表盘已在运行'),
        JSON.stringify({ status: uiRes.status, stdout: uiRes.stdout.slice(0, 160), stderr: uiRes.stderr.slice(0, 160) }),
      );
    } finally {
      await new Promise((r) => foreign.close(r));
    }
  }

  {
    const roleAddRes = spawnSync(
      process.execPath,
      [HBUS_BIN, 'role', 'add', '--id', 'flag-auditor', 'You are a strict auditor', '--json'],
      { encoding: 'utf8', env: { ...process.env, HBUS_NO_UPDATE_CHECK: '1' }, windowsHide: true },
    );
    const roleJson = roleAddRes.status === 0 ? JSON.parse(roleAddRes.stdout) : null;
    const roleShowRes = spawnSync(process.execPath, [HBUS_BIN, 'role', 'show', 'flag-auditor', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, HBUS_NO_UPDATE_CHECK: '1' },
      windowsHide: true,
    });
    const showJson = roleShowRes.status === 0 ? JSON.parse(roleShowRes.stdout) : null;
    spawnSync(process.execPath, [HBUS_BIN, 'role', 'remove', 'flag-auditor'], {
      encoding: 'utf8',
      env: { ...process.env, HBUS_NO_UPDATE_CHECK: '1' },
      windowsHide: true,
    });
    spawnSync(process.execPath, [HBUS_BIN, 'stop'], {
      encoding: 'utf8',
      env: { ...process.env, HBUS_NO_UPDATE_CHECK: '1' },
      windowsHide: true,
    });
    check(
      'hbus role add --id <id> "<prompt>" assigns id from flag and preserves positional prompt',
      roleAddRes.status === 0 &&
        roleJson?.id === 'flag-auditor' &&
        roleShowRes.status === 0 &&
        showJson?.prompt === 'You are a strict auditor',
      JSON.stringify({ addStatus: roleAddRes.status, id: roleJson?.id, prompt: showJson?.prompt, err: roleAddRes.stderr }),
    );
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(failed ? '\n=> ✗ CLI/PREFLIGHT UX FIXES FAILED' : '\n=> ✓ CLI/PREFLIGHT UX FIXES OK');
process.exit(failed ? 1 : 0);
