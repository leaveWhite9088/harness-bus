import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDriver } from '@harness-bus/drivers';
import { formatFanoutResult, formatPs, formatRunResult, formatTail, installSkills, runCli, uninstallSkills } from '../../cli/index.mjs';
import { buildInitOnboarding } from '../../cli/lifecycle.mjs';
import { lookupJobOwner, pool } from '../../core/pool/index.mjs';
import { removeProvider, saveProvider } from '../../core/providers/index.mjs';
import {
  diffThreadWorktree,
  finishThreadIsolationTurn,
  getThreadView,
  initThreads,
  listWorkspaces,
  removeThread,
  resetThreadsForTest,
  resolveThread,
  runWithPreparedThread,
  updateThread,
} from '../../core/threads/index.mjs';
import { runOps } from '../../daemon/ops/run.mjs';
import { threadOps } from '../../daemon/ops/threads.mjs';
import { parseJson, runHbus, withEnv, withTmp } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== pre-release safety & UX fix regressions ===\n');

function initGitRepo(dir, files = { 'README.md': '# demo\n' }) {
  mkdirSync(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    writeFileSync(join(dir, rel), body, 'utf8');
  }
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@local',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env: gitEnv, windowsHide: true });
  execFileSync('git', ['add', '-A'], { cwd: dir, env: gitEnv, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env: gitEnv, windowsHide: true });
}

await withTmp('hbus-pre-release-fix-', async (tmp) => {
  const repo = join(tmp, 'repo');
  initGitRepo(repo, { 'app.js': 'export const x = 1;\n' });
  mkdirSync(join(repo, 'node_modules'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', 'marker.txt'), 'ok', 'utf8');

  resetThreadsForTest();
  initThreads();

  const isoCoder = await resolveThread({ cwd: repo, topic: 'iso-coder', cli: 'codex', role: 'coder' });
  let roomCwd = null;
  await runWithPreparedThread(isoCoder.key, {}, (prep) => {
    roomCwd = prep.cwd;
    writeFileSync(join(prep.cwd, 'app.js'), 'export const x = 2;\n', 'utf8');
  });
  const isoTurn = await finishThreadIsolationTurn(isoCoder.key, { ok: true });
  const hasDepHint = Boolean(isoTurn?.warnings?.some((w) => w.includes('node_modules') && w.includes('--symlink-dirs') && w.includes('-C')));
  check(
    'worktree turn surfaces unshared node_modules shortcut hint with -C repo path',
    isoCoder.thread.isolation?.mode === 'worktree' && Boolean(roomCwd) && isoTurn?.diff?.changedFiles === 1 && hasDepHint,
    JSON.stringify({ mode: isoCoder.thread.isolation?.mode, changedFiles: isoTurn?.diff?.changedFiles, warnings: isoTurn?.warnings }),
  );

  const tOps = threadOps({ idleInstanceMs: 60_000 });
  let blockedErr = '';
  let blockedCode = '';
  try {
    await tOps['thread.remove']({ thread: isoCoder.key });
  } catch (err) {
    blockedErr = err.message;
    blockedCode = err.code ?? '';
  }
  const staleEmptyIso = await resolveThread({ cwd: repo, topic: 'stale-empty-cache', cli: 'codex', role: 'coder' });
  let staleRoomCwd = null;
  await runWithPreparedThread(staleEmptyIso.key, {}, (prep) => {
    staleRoomCwd = prep.cwd;
  });
  await finishThreadIsolationTurn(staleEmptyIso.key, { ok: true });
  writeFileSync(join(staleRoomCwd, 'app.js'), 'export const x = 99;\n', 'utf8');
  let staleBlockedErr = '';
  try {
    await tOps['thread.remove']({ thread: staleEmptyIso.key });
  } catch (err) {
    staleBlockedErr = err.message;
  }
  await tOps['thread.remove']({ thread: staleEmptyIso.key, force: true });
  const diffStillAlive = await diffThreadWorktree(isoCoder.key, { includePatch: false });
  const forcedDel = await tOps['thread.remove']({ thread: isoCoder.key, force: true });
  check(
    'thread.remove guards live un-absorbed worktree changes (even after stale empty lastDiff) with structured WORKTREE_UNABSORBED code unless force:true is passed',
    /未收编成果/.test(blockedErr) &&
      blockedCode === 'WORKTREE_UNABSORBED' &&
      /未收编成果/.test(staleBlockedErr) &&
      diffStillAlive.active === true &&
      forcedDel.removed === isoCoder.key &&
      !existsSync(roomCwd),
    JSON.stringify({ blockedErr, blockedCode, staleBlockedErr, diffActive: diffStillAlive.active, forcedDel }),
  );

  const directTh = await resolveThread({ cwd: repo, topic: 'discuss-then-code', cli: 'codex', role: 'reviewer' });
  const switchedToCoder = await updateThread(directTh.key, { role: 'coder' });
  check(
    'switching a direct-mode thread to a write role emits directWriteNotice',
    directTh.thread.isolation === null && Boolean(switchedToCoder.directWriteNotice?.includes('直通模式')),
    JSON.stringify({ isolation: directTh.thread.isolation, notice: switchedToCoder.directWriteNotice }),
  );

  saveProvider({
    id: 'ambig-a',
    name: 'Ambig A',
    endpoints: { openai: 'https://a.example.test/v1' },
    apiKey: 'sk-test-ambig-aaaa',
    models: ['shared-model-x', 'unique-relay-m'],
    types: ['codex'],
  });
  saveProvider({
    id: 'ambig-b',
    name: 'Ambig B',
    endpoints: { openai: 'https://b.example.test/v1' },
    apiKey: 'sk-test-ambig-bbbb',
    models: ['shared-model-x'],
    types: ['codex'],
  });
  let ambigErr = '';
  try {
    await resolveThread({ cwd: repo, topic: 'ambig-pick', cli: 'codex', model: 'shared-model-x' });
  } catch (err) {
    ambigErr = err.message;
  }
  const nativeTh = await resolveThread({ cwd: repo, topic: 'stay-native', cli: 'codex', provider: null, model: 'native-m1' });
  const updatedNative = await updateThread(nativeTh.key, { model: 'unique-relay-m' });
  check(
    'ambiguous multi-provider model throws explicitly and native thread model switch never hijacks to a third-party provider',
    /同时存在于多个/.test(ambigErr) && updatedNative.provider === null && updatedNative.model === 'unique-relay-m',
    JSON.stringify({ ambigErr, provider: updatedNative.provider, model: updatedNative.model }),
  );
  removeProvider('ambig-a');
  removeProvider('ambig-b');

  const rOps = runOps({});
  const unknownWait = await rOps.wait({ jobIds: ['nonexistent-job-999'], timeoutMs: 50 });
  const managedWait = await rOps.wait({ jobIds: ['nonexistent-job-999'], timeoutMs: 50, caller: 'managed', _scopedWorkspaceId: 'ws-x' });
  check(
    'wait returns reason=unknown for missing jobId on user caller while keeping reason=empty for managed caller',
    unknownWait.reason === 'unknown' && managedWait.reason === 'empty',
    JSON.stringify({ unknownWait, managedWait }),
  );

  const savedThreads = Array.from({ length: 26 }, (_, i) => ({
    id: `old-${i}`,
    topic: `old-${i}`,
    type: 'codex',
    busy: false,
    waiting: 0,
    alive: false,
    lastActiveAt: `2026-12-01T00:${String(i).padStart(2, '0')}:00Z`,
  }));
  const runningThread = {
    id: 'hot-run',
    topic: 'hot-run',
    type: 'codex',
    model: 'gpt-6.2-astra',
    busy: true,
    waiting: 0,
    alive: true,
    activity: { phase: 'text', elapsedMs: 5000, idleMs: 100 },
    lastActiveAt: '2026-11-01T00:00:00Z',
  };
  const psText = formatPs({
    workspaces: [
      { id: 'ws-old', label: 'old-ws', threads: savedThreads },
      { id: 'ws-run', label: 'run-ws', threads: [runningThread] },
    ],
  });
  const runHeader = formatRunResult({
    cli: 'codex',
    model: 'gpt-6.2-astra',
    providerId: 'my-relay',
    topic: 'demo',
    jobId: 'j1',
    thread: 'ws~demo',
    metrics: { durationMs: 1200, toolCalls: 2 },
    reply: { text: 'ok' },
  });
  const fanHeader = formatFanoutResult({
    totalMs: 1200,
    succeeded: 1,
    running: 0,
    failed: 0,
    results: [
      {
        ok: true,
        cli: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'my-relay',
        jobId: 'j2',
        thread: 'ws~demo',
        metrics: { durationMs: 1200, toolCalls: 1 },
        reply: { text: 'ok' },
      },
    ],
  });
  const tailLive = formatTail(
    {
      jobId: 'j-live',
      thread: 'ws~live',
      cli: 'codex',
      providerId: 'my-relay',
      running: true,
      phase: 'text',
      elapsedMs: 4000,
      idleMs: 10,
      toolCalls: 1,
    },
    'summary',
  );
  const firstDataLine = psText.split('\n').find((l) => /^(?:RUNNING|SAVED|IDLE|QUEUED)/.test(l)) ?? '';
  check(
    'formatPs pins RUNNING first & folds >25 old SAVED rows; formatRun/Fanout/Tail show @providerId',
    firstDataLine.startsWith('RUNNING') &&
      psText.includes('已折叠 6 个较早历史会话') &&
      runHeader.includes('@my-relay') &&
      fanHeader.includes('@my-relay') &&
      tailLive.includes('@my-relay'),
    JSON.stringify({ firstDataLine, hasFold: psText.includes('已折叠 6 个较早历史会话'), runHeader: runHeader.split('\n')[0], tailFirst: tailLive.split('\n')[0] }),
  );

  const multiOb = buildInitOnboarding({
    ready: [
      { type: 'codex', label: 'Codex', channels: [] },
      { type: 'claude', label: 'Claude Code', channels: [] },
    ],
    auth: { results: [] },
    rows: [],
    adapterRows: [],
    providers: [],
    nativeReady: () => true,
  });
  check(
    'buildInitOnboarding emits human-facing next steps without AI meta-coaching prose in textLines',
    multiOb.textLines.every((l) => !l.includes('极简收尾话术') && !l.includes('先用大白话询问用户')),
    JSON.stringify(multiOb.textLines),
  );

  const authHome = join(tmp, 'auth-home');
  const authModules = join(authHome, 'node_modules');
  const authBin = join(authHome, 'bin');
  const authData = join(authHome, 'data');
  const dshHome = join(authHome, '.dsh');
  mkdirSync(authModules, { recursive: true });
  mkdirSync(authBin, { recursive: true });
  mkdirSync(dshHome, { recursive: true });
  const dshPkg = getDriver('dsh').packages[0];
  mkdirSync(join(authModules, dshPkg.name), { recursive: true });
  writeFileSync(join(authModules, dshPkg.name, 'package.json'), JSON.stringify({ name: dshPkg.name, version: dshPkg.version }));
  writeFileSync(join(dshHome, '.credentials.yaml'), 'api_key: sk-test-dsh-login\n', 'utf8');
  const authEnv = {
    HOME: authHome,
    USERPROFILE: authHome,
    AGENTD_NODE_MODULES: authModules,
    AGENTD_BIN_PATH: authBin,
    AGENTD_PIPE: '',
    AGENTD_PORT: '',
    DSH_HOME: dshHome,
    DEEPSEEK_API_KEY: '',
    AGENTD_PROVIDERS_FILE: join(authHome, 'providers.json'),
    AGENTD_CLIS_FILE: join(authHome, 'clis.json'),
  };
  const dshInitRes = runHbus(['init', '--targets', 'shared', '--json'], { dataDir: authData, env: authEnv });
  const dshInit = parseJson(dshInitRes.stdout);
  const dshAuthRow = dshInit.auth?.results?.find((r) => r.type === 'dsh');
  const initKeyOrderOk = dshInitRes.stdout.indexOf('"onboarding"') > 0 && dshInitRes.stdout.indexOf('"onboarding"') < dshInitRes.stdout.indexOf('"preflight"');
  const uninstallKeepRes = runHbus(['uninstall', '--targets', 'shared'], { dataDir: authData, env: authEnv });
  const waitOfflineWithJob = runHbus(['wait', 'fake-job-123', '--json'], { dataDir: authData, env: authEnv });
  check(
    'init detects file-only CLI (dsh) login & puts onboarding ahead of preflight, offline wait with jobId reports daemon_stopped (exit 1), and uninstall reports retained data',
    dshInitRes.status === 0 &&
      initKeyOrderOk &&
      dshAuthRow?.readiness === 'authenticated' &&
      dshInit.readyClis.includes('dsh') &&
      uninstallKeepRes.status === 0 &&
      uninstallKeepRes.stdout.includes('仍保留本地数据目录') &&
      uninstallKeepRes.stdout.includes('npm uninstall -g') &&
      waitOfflineWithJob.status === 1 &&
      parseJson(waitOfflineWithJob.stdout)?.reason === 'daemon_stopped',
    JSON.stringify({
      dshReady: dshAuthRow?.readiness,
      readyClis: dshInit.readyClis,
      initKeyOrderOk,
      waitOffline: { status: waitOfflineWithJob.status, out: waitOfflineWithJob.stdout },
    }),
  );

  const updData = join(tmp, 'upd-data');
  mkdirSync(join(updData, 'global'), { recursive: true });
  writeFileSync(join(updData, 'global', 'update-check.json'), JSON.stringify({ checkedAt: Date.now(), latest: '9.9.9' }), 'utf8');
  const prevData = process.env.AGENTD_DATA_DIR;
  const prevNoChk = process.env.HBUS_NO_UPDATE_CHECK;
  process.env.AGENTD_DATA_DIR = updData;
  process.env.HBUS_NO_UPDATE_CHECK = '1';
  let errBuf = '';
  let outBuf = '';
  try {
    await runCli(['ps'], { out: (s) => { outBuf += `${s}\n`; }, err: (s) => { errBuf += `${s}\n`; } });
  } finally {
    if (prevData === undefined) delete process.env.AGENTD_DATA_DIR;
    else process.env.AGENTD_DATA_DIR = prevData;
    if (prevNoChk === undefined) delete process.env.HBUS_NO_UPDATE_CHECK;
    else process.env.HBUS_NO_UPDATE_CHECK = prevNoChk;
  }
  check(
    'non-TTY diagnostic commands surface cached update notice for AI-first users',
    outBuf.includes('守护进程当前未运行') && errBuf.includes('9.9.9') && errBuf.includes('hbus upgrade'),
    JSON.stringify({ outBuf, errBuf }),
  );

  // 1. Stale jobId must not delete a recreated same-topic thread
  const keeper = await resolveThread({ cwd: repo, topic: 'keep-ws-alive', cli: 'codex', role: 'reviewer' });
  const recycled1 = await resolveThread({ cwd: repo, topic: 'recycled-topic', cli: 'codex', role: 'reviewer' });
  const oldAgent = pool.get(recycled1.key);
  const r1 = oldAgent.runs.begin('job-old-recycled-1', { sessionId: 's1', model: 'm1', providerId: null });
  oldAgent.runs.finish(r1, () => ({ durationMs: 10, outcome: 'done' }));
  await removeThread(recycled1.key);
  const recycled2 = await resolveThread({ cwd: repo, topic: 'recycled-topic', cli: 'codex', role: 'reviewer' });
  const rDisp = oldAgent.runs.begin('job-disposed-late', { sessionId: 's2', model: 'm1', providerId: null });
  oldAgent.runs.finish(rDisp, () => ({ durationMs: 10, outcome: 'cancelled' }), { recordRecent: false });
  let staleRmErr = '';
  try {
    await tOps['thread.remove']({ target: 'job-old-recycled-1', cwd: repo });
  } catch (err) {
    staleRmErr = err.message;
  }
  const lookupOld = lookupJobOwner('job-old-recycled-1');
  const lookupDisp = lookupJobOwner('job-disposed-late');
  check(
    'removing a thread invalidates its recent job index and disposed agent late finish cannot re-pollute it',
    recycled1.key === recycled2.key &&
      lookupOld === null &&
      lookupDisp === null &&
      Boolean(staleRmErr) &&
      Boolean(getThreadView(recycled2.key)) &&
      Boolean(getThreadView(keeper.key)),
    JSON.stringify({ staleRmErr, lookupOld: lookupOld?.threadKey ?? null, lookupDisp: lookupDisp?.threadKey ?? null }),
  );

  // 2. Historical job snapshots preserve their original providerId (including native null) after thread switches provider
  saveProvider({
    id: 'hist-a',
    name: 'Hist A',
    endpoints: { openai: 'https://hist-a.example.test/v1' },
    apiKey: 'sk-test-hista-aaaa',
    models: ['hist-m1'],
    types: ['codex'],
  });
  saveProvider({
    id: 'hist-b',
    name: 'Hist B',
    endpoints: { openai: 'https://hist-b.example.test/v1' },
    apiKey: 'sk-test-histb-bbbb',
    models: ['hist-m2'],
    types: ['codex'],
  });
  const histTh = await resolveThread({ cwd: repo, topic: 'hist-prov', cli: 'codex', provider: 'hist-a', model: 'hist-m1', role: 'reviewer' });
  const histAgent = pool.get(histTh.key);
  const histRunA = histAgent.runs.begin('job-hist-a', { sessionId: 'sa', model: 'hist-m1', providerId: 'hist-a' });
  histAgent.runs.finish(histRunA, () => ({ durationMs: 10, outcome: 'done' }));
  const histRunNative = histAgent.runs.begin('job-hist-native', { sessionId: 'sn', model: 'native-m', providerId: null });
  histAgent.runs.finish(histRunNative, () => ({ durationMs: 10, outcome: 'done' }));
  await updateThread(histTh.key, { provider: 'hist-b', model: 'hist-m2' });
  const tailHistA = await rOps.tail({ jobId: 'job-hist-a', mode: 'tools' });
  const tailHistNative = await rOps.tail({ jobId: 'job-hist-native', mode: 'tools' });
  const waitHistA = await rOps.wait({ jobIds: ['job-hist-a'], timeoutMs: 50 });
  const waitHistNative = await rOps.wait({ jobIds: ['job-hist-native'], timeoutMs: 50 });
  check(
    'historical tail/wait preserve the providerId active during that run instead of adopting the thread current provider',
    tailHistA?.providerId === 'hist-a' &&
      tailHistNative?.providerId === undefined &&
      waitHistA?.providerId === 'hist-a' &&
      waitHistNative?.providerId === undefined,
    JSON.stringify({ tailHistA: tailHistA?.providerId, tailHistNative: tailHistNative?.providerId, waitHistA: waitHistA?.providerId, waitHistNative: waitHistNative?.providerId }),
  );
  removeProvider('hist-a');
  removeProvider('hist-b');

  // 3. Default uninstall preserves user-owned files inside the skill directory
  const uninstHome = join(tmp, 'safe-uninst-home');
  mkdirSync(join(uninstHome, '.claude'), { recursive: true });
  installSkills({ homeDir: uninstHome });
  const userNote = join(uninstHome, '.claude', 'skills', 'harness-bus', 'my-notes', 'keep.md');
  mkdirSync(join(uninstHome, '.claude', 'skills', 'harness-bus', 'my-notes'), { recursive: true });
  writeFileSync(userNote, 'user owned content\n', 'utf8');
  const safeRm1 = uninstallSkills({ homeDir: uninstHome, onlyTargets: ['claude'] })[0];
  const safeRm2 = uninstallSkills({ homeDir: uninstHome, onlyTargets: ['claude'] })[0];
  check(
    'uninstallSkills deletes only Harness Bus managed files and preserves user-owned files inside the skill directory',
    safeRm1?.removed === true &&
      safeRm2?.removed === false &&
      existsSync(userNote) &&
      !existsSync(join(uninstHome, '.claude', 'skills', 'harness-bus', 'SKILL.md')) &&
      !existsSync(join(uninstHome, '.claude', 'skills', 'harness-bus', 'references', 'custom.md')),
    JSON.stringify({ safeRm1, safeRm2, noteExists: existsSync(userNote) }),
  );

  // 4. Newly created 16th named thread survives LRU eviction when all 15 existing named threads are protected
  const lruRepo = join(tmp, 'lru-repo');
  initGitRepo(lruRepo, { 'index.js': 'export const n = 1;\n' });
  const protectedKeys = [];
  for (let i = 1; i <= 15; i += 1) {
    const t = await resolveThread({ cwd: lruRepo, topic: `busy-named-${i}`, cli: 'codex', role: 'reviewer' });
    const a = pool.get(t.key);
    if (a) a.runs.begin(`busy-named-job-${i}`, { sessionId: `s-${i}`, model: 'm1', providerId: null });
    protectedKeys.push(t.key);
  }
  const sixteenth = await resolveThread({ cwd: lruRepo, topic: 'named-16-new', cli: 'codex', role: 'reviewer' });
  const sixteenthView = getThreadView(sixteenth.key);
  for (const k of protectedKeys) {
    const a = pool.get(k);
    if (a) a.runs.run = null;
  }
  check(
    'newly created 16th named thread is protected during creation when 15 existing named threads are protected',
    Boolean(sixteenth?.key) && sixteenthView?.topic === 'named-16-new',
    JSON.stringify({ key: sixteenth?.key, topic: sixteenthView?.topic }),
  );
  for (const ws of listWorkspaces({ cwd: lruRepo })) {
    for (const th of ws.threads) await removeThread(th.key);
  }

  // 5. Default CLI selection without explicit provider/model prefers natively env-ready CLI over channel-only CLI
  const pickHome = join(tmp, 'pick-home');
  const pickMods = join(pickHome, 'node_modules');
  const pickBin = join(pickHome, 'bin');
  mkdirSync(pickMods, { recursive: true });
  mkdirSync(pickBin, { recursive: true });
  for (const type of ['mcode', 'codex']) {
    for (const pkg of getDriver(type).packages) {
      mkdirSync(join(pickMods, pkg.name), { recursive: true });
      writeFileSync(join(pickMods, pkg.name, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version }));
    }
  }
  saveProvider({
    id: 'mcode-only-relay',
    name: 'Mcode Only Relay',
    endpoints: { openai: 'https://mcode-relay.example.test/v1' },
    apiKey: 'sk-test-mcode-relay',
    models: ['mcode-relay-m'],
    types: ['mcode'],
  });
  const pickedNative = await withEnv(
    {
      AGENTD_NODE_MODULES: pickMods,
      AGENTD_BIN_PATH: pickBin,
      AGENTD_CLIS_FILE: join(pickHome, 'missing-clis.json'),
      MINIMAX_API_KEY: '',
      ANTHROPIC_API_KEY: '',
      DEEPSEEK_API_KEY: '',
      OPENAI_API_KEY: 'sk-test-native-codex',
    },
    () => resolveThread({ cwd: repo, topic: 'pick-native-over-channel' }),
  );
  removeProvider('mcode-only-relay');
  check(
    'default CLI selection without explicit provider/model prefers natively env-ready CLI over a channel-only CLI',
    pickedNative.thread.type === 'codex' && pickedNative.thread.provider === null,
    JSON.stringify({ type: pickedNative.thread.type, provider: pickedNative.thread.provider }),
  );

  for (const ws of listWorkspaces({ cwd: repo })) {
    for (const th of ws.threads) await removeThread(th.key);
  }
});

console.log(process.exitCode ? '\n=> ✗ PRE-RELEASE FIX TESTS FAILED' : '\n=> ✓ PRE-RELEASE FIX TESTS OK');
process.exit(process.exitCode ?? 0);
