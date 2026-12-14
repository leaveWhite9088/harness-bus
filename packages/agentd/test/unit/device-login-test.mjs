import '../lib/isolate.mjs';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const { defaultPosixPipe, isProcessAlive } = await import('../../core/base/index.mjs');
const { buildDeviceLoginInvocation, createDeviceLoginManager, issueManagedToken, parseDeviceLoginOutput, sanitizeLoginError, supportedDeviceLoginClis } = await import('../../core/pool/index.mjs');
const { resolveThread } = await import('../../core/threads/index.mjs');
const { scopeArgs } = await import('../../daemon/guard.mjs');
const { formatDeviceLoginAttempt } = await import('../../cli/index.mjs');
const { parseJson, runHbus, throwsMatch, withTmp, writeBinWrapper } = await import('../lib/helpers.mjs');
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== device-code login handoff ===\n');

// 1. Parser against real captured outputs of all 6 CLIs + loopback/interactive/redaction guards
{
  const samples = [
    ['codex', '1. Open this link\n   https://auth.openai.com/codex/device\n2. Enter this one-time code (expires in 15 minutes)\n   \x1b[1mR8T5-7536B\x1b[0m', true, 'https://auth.openai.com/codex/device', 'R8T5-7536B', 900],
    ['grok', 'To sign in, open this URL:\n  https://accounts.x.ai/oauth2/device?user_code=Y5AN-QAB4\nConfirm this code:\n  Y5AN-QAB4', true, 'https://accounts.x.ai/oauth2/device?user_code=Y5AN-QAB4', 'Y5AN-QAB4', null],
    ['kimi', 'Opening browser: https://www.kimi.com/code/authorize_device?user_code=F5PE-PI4E\nenter code: F5PE-PI4E\nCode expires in 1800s.', true, 'https://www.kimi.com/code/authorize_device?user_code=F5PE-PI4E', 'F5PE-PI4E', 1800],
    ['mcode', 'Open: https://account.minimax.cn/oauth-authorize?user_code=RNRA-NGMP&client_surface=tui\nCode: RNRA-NGMP', true, 'https://account.minimax.cn/oauth-authorize?user_code=RNRA-NGMP&client_surface=tui', 'RNRA-NGMP', null],
    ['qoder', 'Please open:\n  https://qoder.com/device/selectAccounts?sourceType=CLI&challenge=CHAL1&machine_token=TOK2', false, 'https://qoder.com/device/selectAccounts?sourceType=CLI&challenge=CHAL1&machine_token=TOK2', null, null],
    ['opencode', '◆  Go to: https://auth.openai.com/codex/device\n│  Enter code: R8RO-EM4MM\n│  Waiting for authorization', true, 'https://auth.openai.com/codex/device', 'R8RO-EM4MM', null],
  ];
  for (const [name, raw, reqCode, url, code, exp] of samples) {
    const p = parseDeviceLoginOutput(raw, { requiresCode: reqCode });
    check(`parse(${name})`, p.url === url && p.userCode === code && p.expiresInSec === exp && !p.loopbackDetected, JSON.stringify(p));
  }
  const lb1 = parseDeviceLoginOutput('Open http://localhost:1455/auth?state=abc', { requiresCode: false });
  const lb2 = parseDeviceLoginOutput('Open https://auth.example.test/oauth?redirect_uri=http%3A%2F%2F127.0.0.1%3A9999%2Fcb', { requiresCode: false });
  const tty = parseDeviceLoginOutput('"pi auth login" requires an interactive terminal');
  const qr = parseDeviceLoginOutput('请使用豆包 App 扫码登录\n\x1b[32mQR_IMAGE=C:\\Temp\\doubao-qr-123.png\x1b[0m\n等待扫码...', { requiresCode: false, qrImage: true });
  const qrOff = parseDeviceLoginOutput('QR_IMAGE=/tmp/doubao-qr.png', { requiresCode: false, qrImage: false });
  const scrubbed = sanitizeLoginError('err https://qoder.com/device?challenge=S1&machine_token=S2 user_code=ABCD-1234');
  check(
    'parser rejects loopback callbacks, detects TTY errors, parses QR_IMAGE when enabled, and scrubs sensitive URLs/codes',
    lb1.loopbackDetected && !lb1.url && lb2.loopbackDetected && !lb2.url && tty.interactiveError && qr.qrImage === 'C:\\Temp\\doubao-qr-123.png' && !qrOff.qrImage && !scrubbed.includes('S1') && !scrubbed.includes('ABCD-1234'),
    JSON.stringify({ lb1, lb2, tty, qr, qrOff, scrubbed }),
  );
}

await withTmp('device-login-test-', async (tmp) => {
  // 2. Invocation & option validation across supported and excluded CLIs
  const supported = supportedDeviceLoginClis().sort().join();
  check('supportedDeviceLoginClis returns exact 7 verified CLIs', supported === 'codex,doubao,grok,kimi,mcode,opencode,qoder', supported);

  const pkgRoot = join(tmp, 'pkgs');
  const mk = (rel, body = '// fake') => {
    const p = join(pkgRoot, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body, 'utf8');
    return p;
  };
  mk('@moonshot-ai/kimi-code/dist/main.mjs');
  mk('@minimax-ai/code/cli.js');
  mk('@qoder-ai/qodercli/bundle/qodercli.js');
  mk('@bytedance/doubao-cli/scripts/run.cjs');
  mk('opencode-ai/package.json', JSON.stringify({ name: 'opencode-ai', bin: { opencode: 'bin/opencode.exe' } }));
  mk('opencode-ai/bin/opencode.exe');
  const fakeBins = { codex: mk('bins/codex.exe'), grok: mk('bins/grok.exe') };
  const fakeInstall = { node: process.execPath, dir: (n) => join(pkgRoot, n), bin: (n) => fakeBins[n] ?? null };

  const kimiInv = buildDeviceLoginInvocation('kimi', { region: 'global' }, { install: fakeInstall, env: {} });
  const ocInv = buildDeviceLoginInvocation('opencode', {}, { install: fakeInstall, env: {} });
  const qoderInv = buildDeviceLoginInvocation('qoder', {}, { install: fakeInstall, env: {} });
  const doubaoInv = buildDeviceLoginInvocation('doubao', {}, { install: fakeInstall, env: {} });
  check(
    'invocation builds verified args/env/defaults for supported CLIs including doubao QR handoff',
    kimiInv.suppressBrowserPath &&
      kimiInv.args.slice(-3).join(' ') === 'login --region global' &&
      ocInv.args.join('|') === 'auth|login|-p|openai|-m|ChatGPT Pro/Plus (headless)' &&
      !qoderInv.requiresCode &&
      doubaoInv.qrImage === true &&
      !doubaoInv.requiresCode &&
      doubaoInv.args.slice(-2).join(' ') === 'login --qr=png' &&
      doubaoInv.env.DOUBAO_CLI_NO_UPDATE_CHECK === '1',
    JSON.stringify({ kimi: kimiInv.args, oc: ocInv.args, qoderReqCode: qoderInv.requiresCode, doubao: doubaoInv }),
  );

  check(
    'invocation rejects excluded CLIs, invalid regions, flag injection, ambiguous opencode provider, and missing codex CLI',
    ['claude', 'pi', 'stepcode', 'agy', 'dsh'].every((c) => throwsMatch(() => buildDeviceLoginInvocation(c, {}, { install: fakeInstall, env: {} }), /暂不支持/)) &&
      throwsMatch(() => buildDeviceLoginInvocation('kimi', { region: 'mars' }, { install: fakeInstall, env: {} }), /仅支持/) &&
      throwsMatch(() => buildDeviceLoginInvocation('codex', { region: 'global' }, { install: fakeInstall, env: {} }), /不支持 --region/) &&
      throwsMatch(() => buildDeviceLoginInvocation('opencode', { provider: '-bad' }, { install: fakeInstall, env: {} }), /格式无效/) &&
      throwsMatch(() => buildDeviceLoginInvocation('opencode', { provider: 'github-copilot' }, { install: fakeInstall, env: {} }), /--method/) &&
      throwsMatch(() => buildDeviceLoginInvocation('codex', {}, { install: { node: process.execPath, dir: () => null, bin: () => null }, env: { AGENTD_BIN_PATH: '' } }), /@openai\/codex/),
  );

  // 3. In-memory state machine with fake child processes
  const fakeScript = join(tmp, 'fake-login.mjs');
  writeFileSync(fakeScript, `import { writeFileSync } from 'node:fs';
const m = process.env.FAKE_MODE || 'ok';
if (process.env.PID_FILE) writeFileSync(process.env.PID_FILE, String(process.pid));
if (process.env.PATH_FILE) writeFileSync(process.env.PATH_FILE, process.env.PATH || process.env.Path || '');
if (m === 'ok') { console.log('https://auth.example.test/device\\ncode: ABCD-9876\\nexpires in 15 minutes'); setTimeout(() => process.exit(0), 200); }
else if (m === 'hold') { console.error('Open: https://auth.example.test/device?user_code=HOLD-1111\\nCode: HOLD-1111'); setInterval(() => {}, 10_000); }
else if (m === 'loopback') { console.log('http://127.0.0.1:1455/cb'); setInterval(() => {}, 10_000); }
else if (m === 'silent') { setInterval(() => {}, 10_000); }
else if (m === 'qr-ok') {
  const p = process.env.FAKE_QR_PATH || '/tmp/doubao-qr.png';
  const mid = Math.max(1, Math.floor(p.length / 2));
  process.stdout.write('QR_IMAGE=   \\nDocs: https://www.doubao.com\\nQR_IMAGE=' + p.slice(0, mid));
  setTimeout(() => { process.stdout.write(p.slice(mid) + '\\n'); setTimeout(() => process.exit(0), 200); }, 40);
}
else if (m === 'already') { console.log('登录成功，账号已通过验证'); process.exit(0); }
else if (m === 'not-logged-exit0') { console.log('未检测到已登录账号'); process.exit(0); }
else if (m === 'fail') { console.error('boom https://secret.test/x?token=TOPSECRET'); process.exit(1); }\n`);
  const fakeKimiDir = join(tmp, 'fake-kimi');
  mkdirSync(join(fakeKimiDir, 'dist'), { recursive: true });
  writeFileSync(join(fakeKimiDir, 'dist', 'main.mjs'), readFileSync(fakeScript, 'utf8'));
  const fakeDoubaoDir = join(tmp, 'fake-doubao');
  mkdirSync(join(fakeDoubaoDir, 'scripts'), { recursive: true });
  writeFileSync(join(fakeDoubaoDir, 'scripts', 'run.cjs'), `import(${JSON.stringify(new URL(`file:///${fakeScript.replace(/\\/g, '/')}`).href)});\n`);
  const mgrInstall = {
    node: process.execPath,
    dir: (n) => (n === '@moonshot-ai/kimi-code' ? fakeKimiDir : n === '@bytedance/doubao-cli' ? fakeDoubaoDir : null),
    bin: () => null,
  };
  const mgr = createDeviceLoginManager();

  const pathFile = join(tmp, 'path.txt');
  const s1 = await mgr.start({ cli: 'kimi', install: mgrInstall, env: { ...process.env, FAKE_MODE: 'ok', PATH_FILE: pathFile } });
  const w1 = await mgr.wait({ cli: 'kimi', timeoutMs: 5_000 });
  const childPath = readFileSync(pathFile, 'utf8').trim();
  check(
    'lifecycle: start -> waiting -> succeeded wipes URL/code and removes suppressBrowserPath temp dir',
    s1.state === 'waiting' && s1.userCode === 'ABCD-9876' && w1.state === 'succeeded' && !w1.url && !w1.userCode && childPath.includes('hbus-nobrowser-') && !existsSync(childPath),
    JSON.stringify({ s1, w1, childPath }),
  );

  const holdPidFile = join(tmp, 'hold.pid');
  await mgr.start({ cli: 'kimi', install: mgrInstall, env: { ...process.env, FAKE_MODE: 'hold', PID_FILE: holdPidFile } });
  const conflict = await mgr.start({ cli: 'kimi', install: mgrInstall, env: { ...process.env, FAKE_MODE: 'hold' } }).then(() => false, (e) => /已有进行中/.test(e.message));
  const waitTO = await mgr.wait({ cli: 'kimi', timeoutMs: 120 });
  const holdPid = Number(readFileSync(holdPidFile, 'utf8'));
  const cancelled = await mgr.cancel({ cli: 'kimi' });
  check(
    'lifecycle: blocks concurrent start, wait timeout keeps waiting, cancel kills child tree and wipes memory',
    conflict && waitTO.timedOut && waitTO.state === 'waiting' && cancelled.cancelled && !cancelled.attempt.url && !isProcessAlive(holdPid),
    JSON.stringify({ conflict, waitTO, cancelled, alive: isProcessAlive(holdPid) }),
  );

  const expPidFile = join(tmp, 'exp.pid');
  await mgr.start({ cli: 'kimi', maxWaitMs: 220, install: mgrInstall, env: { ...process.env, FAKE_MODE: 'hold', PID_FILE: expPidFile } });
  const expRes = await mgr.wait({ cli: 'kimi', timeoutMs: 5_000 });
  const expPid = Number(readFileSync(expPidFile, 'utf8'));
  check('lifecycle: expiry transitions to expired, wipes memory, and kills child tree', expRes.state === 'expired' && !expRes.url && !isProcessAlive(expPid), JSON.stringify({ expRes, alive: isProcessAlive(expPid) }));

  const errOf = (opts) => mgr.start({ cli: 'kimi', install: mgrInstall, ...opts }).then(() => '', (e) => e.message);
  const lbErr = await errOf({ captureTimeoutMs: 2_000, env: { ...process.env, FAKE_MODE: 'loopback' } });
  const toErr = await errOf({ captureTimeoutMs: 550, env: { ...process.env, FAKE_MODE: 'silent' } });
  const failErr = await errOf({ captureTimeoutMs: 2_000, env: { ...process.env, FAKE_MODE: 'fail' } });
  const sdPidFile = join(tmp, 'sd.pid');
  await mgr.start({ cli: 'kimi', install: mgrInstall, env: { ...process.env, FAKE_MODE: 'hold', PID_FILE: sdPidFile } });
  const sdPid = Number(readFileSync(sdPidFile, 'utf8'));
  await mgr.shutdownAll();
  check(
    'lifecycle: rejects loopback/timeout, scrubs early errors, and shutdownAll terminates children',
    /回环回调/.test(lbErr) && /超时/.test(toErr) && !failErr.includes('TOPSECRET') && mgr.activeCount() === 0 && !isProcessAlive(sdPid),
    JSON.stringify({ lbErr, toErr, failErr, active: mgr.activeCount(), alive: isProcessAlive(sdPid) }),
  );

  // 3b. Doubao QR image handoff (chunk-split + blank prefix + unrelated URL) + already-logged-in exit-0 + negated exit-0 guard
  const fakeQrPath = join(tmp, 'doubao-qr-full-path.png');
  const qrStart = await mgr.start({ cli: 'doubao', install: mgrInstall, env: { ...process.env, FAKE_MODE: 'qr-ok', FAKE_QR_PATH: fakeQrPath } });
  const qrFmt = formatDeviceLoginAttempt(qrStart);
  const qrDone = await mgr.wait({ cli: 'doubao', timeoutMs: 5_000 });
  const alreadyStart = await mgr.start({ cli: 'doubao', install: mgrInstall, env: { ...process.env, FAKE_MODE: 'already' } });
  const negatedExitErr = await mgr
    .start({ cli: 'doubao', install: mgrInstall, env: { ...process.env, FAKE_MODE: 'not-logged-exit0' } })
    .then(() => '', (e) => e.message);
  check(
    'doubao QR lifecycle: waits for full newline-terminated QR_IMAGE across chunks, ignores blank/URL noise, wipes on completion, and guards already-logged-in exit-0',
    qrStart.state === 'waiting' &&
      qrStart.qrImage === fakeQrPath &&
      !qrStart.url &&
      qrFmt.includes('等待扫码确认') &&
      qrFmt.includes(`二维码图片: ${fakeQrPath}`) &&
      qrDone.state === 'succeeded' &&
      !qrDone.qrImage &&
      alreadyStart.state === 'succeeded' &&
      /无需重复登录/.test(alreadyStart.detail ?? '') &&
      Boolean(negatedExitErr),
    JSON.stringify({ qrStart, qrDone, alreadyStart, negatedExitErr }),
  );

  // 4. Managed child agent fail-closed guard
  const wsRoot = join(tmp, 'ws');
  mkdirSync(wsRoot, { recursive: true });
  const th = await resolveThread({ cwd: wsRoot, topic: 'child', cli: 'codex' });
  const tok = issueManagedToken(th.key).token;
  check('guard: managed child agents are blocked from all auth.login.* daemon ops', ['auth.login.start', 'auth.login.status', 'auth.login.wait', 'auth.login.cancel'].every((op) => throwsMatch(() => scopeArgs(op, { callerAgent: th.key, callerToken: tok, cli: 'codex' }), /not allowed/)));

  // 5. CLI + real isolated daemon E2E & zero disk leak
  const isoData = join(tmp, 'e2e-data');
  const isoPipe = process.platform === 'win32' ? `\\\\.\\pipe\\hbus-dl-${process.pid}-${Date.now()}` : defaultPosixPipe(isoData);
  const fakeCodex = writeBinWrapper(tmp, 'codex', fakeScript);
  const hbus = (args, extra = {}) => runHbus(args, { dataDir: isoData, env: { AGENTD_PIPE: isoPipe, CODEX_BIN: fakeCodex, FAKE_MODE: 'hold', ...extra }, timeout: 25_000 });

  try {
    const offlineRes = hbus(['auth', 'status', '--json']);
    const offline = parseJson(offlineRes.stdout) ?? {};
    const managedCli = hbus(['auth', 'login', 'codex'], { HARNESS_BUS_MANAGED_AGENT: th.key });
    const badArgStatuses = [['auth', 'codex', '--region', 'global'], ['auth', 'login', 'codex', '--strict'], ['auth', 'login', 'codex', 'extra']].map((a) => hbus(a).status);
    check(
      'cli+daemon E2E: offline status, managed block, and strict argument validation work cleanly',
      offlineRes.status === 0 && offline.daemonRunning === false && managedCli.status === 1 && badArgStatuses.every((s) => s === 2),
      JSON.stringify({ offlineStatus: offlineRes.status, offline, managedStatus: managedCli.status, badArgStatuses }),
    );

    const loginRes = hbus(['auth', 'login', 'codex', '--json']);
    const login = parseJson(loginRes.stdout) ?? {};
    const statusRes = hbus(['auth', 'status', 'codex', '--json']);
    const status = parseJson(statusRes.stdout) ?? {};
    const cancelRes = hbus(['auth', 'cancel', 'codex', '--json']);
    const cancel = parseJson(cancelRes.stdout) ?? {};
    const postRes = hbus(['auth', 'status', 'codex', '--json']);
    const post = parseJson(postRes.stdout) ?? {};
    const unsup = hbus(['auth', 'login', 'claude']);

    const disk = ['agentd.log', 'audit.jsonl'].map((f) => (existsSync(join(isoData, 'global', f)) ? readFileSync(join(isoData, 'global', f), 'utf8') : '')).join('\n');
    check(
      'cli+daemon E2E: login -> status -> cancel transitions cleanly, rejects unsupported CLIs, and leaves zero secrets on disk',
      loginRes.status === 0 && login.state === 'waiting' && login.userCode === 'HOLD-1111' &&
        statusRes.status === 0 && status.attempt?.state === 'waiting' &&
        cancelRes.status === 0 && cancel.cancelled === true &&
        postRes.status === 0 && post.attempt?.state === 'cancelled' && !post.attempt?.url &&
        unsup.status === 1 && !disk.includes('auth.example.test') && !disk.includes('HOLD-1111'),
      JSON.stringify({ login, status, cancel, post, unsupStatus: unsup.status }),
    );
    const fmtNormal = formatDeviceLoginAttempt(login);
    const fmtWin = formatDeviceLoginAttempt(login, null, { winSpawnedDaemon: true });
    check(
      'format: renders Windows daemon persistence notice only when winSpawnedDaemon is set',
      !fmtNormal.includes('短命令沙盒') && fmtWin.includes('短命令沙盒'),
      JSON.stringify({ normalHas: fmtNormal.includes('短命令沙盒'), winHas: fmtWin.includes('短命令沙盒') }),
    );
  } finally {
    hbus(['stop']);
  }
});

console.log(process.exitCode ? '\n=> ✗ DEVICE LOGIN FAILED' : '\n=> ✓ DEVICE LOGIN OK');
process.exit(process.exitCode ?? 0);
