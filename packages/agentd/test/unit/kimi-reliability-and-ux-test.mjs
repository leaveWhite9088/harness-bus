import '../lib/isolate.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

process.env.AGENTD_CANCEL_GRACE_MS = '300';
process.env.AGENTD_NUDGE_SETTLE_MS = '20';

const { isProcessAlive } = await import('../../core/base/index.mjs');
const { buildInstance, ensureProcessSlot, pool } = await import('../../core/pool/index.mjs');
const { appendEntry } = await import('../../core/records/index.mjs');
const { resolveThread, resetThreadsForTest } = await import('../../core/threads/index.mjs');
const { runCli } = await import('../../cli/index.mjs');
const { formatPs, formatThreadDetail } = await import('../../cli/format.mjs');
const { maybeNotifyUpdate, writeUpdateCache } = await import('../../cli/update.mjs');
const { boot } = await import('../../daemon/agentd.mjs');
const { connect } = await import('../../client/index.mjs');
const { check } = await import('../lib/scheduler.mjs');
const { rejectsMatch, withEnv, withTmp } = await import('../lib/helpers.mjs');
const { writeFakeAcp } = await import('../lib/fake-acp.mjs');

console.log('\n=== kimi reliability, recovery timeout, transcript --all & CLI UX ===\n');

// 1. P0: no_final zero-progress bounce, open tools, and driver activeTurn reap child & fail run
await withTmp('agentd-p0-reap-', async (dir) => {
  const bounceScript = writeFakeAcp(dir, {
    file: 'bounce.mjs',
    onPrompt: `endTurn(m.id);`,
  });
  const a1 = buildInstance({ id: 'p0-bounce', type: 'kimi', cwd: dir });
  a1.spec.launch = () => ({ cmd: process.execPath, args: [bounceScript], env: {}, missing: [] });
  await a1.ensureReady();
  const pid1 = a1.child?.pid;
  const err1 = await a1.startPrompt('do work', { timeoutMs: 5000 }).done.catch((e) => e);
  await new Promise((r) => setTimeout(r, 150));
  check(
    'P0-1a: zero-progress no_final nudges fail the turn and terminate the child process tree',
    err1 instanceof Error &&
      err1.detachedProcessStopped === true &&
      err1.metrics?.outcome === 'failed' &&
      err1.metrics?.health === 'error' &&
      a1.child === null &&
      (!pid1 || !isProcessAlive(pid1)),
    JSON.stringify({ msg: err1?.message, outcome: err1?.metrics?.outcome, child: Boolean(a1.child) }),
  );
  await a1.shutdown();

  const openToolScript = writeFakeAcp(dir, {
    file: 'opentool.mjs',
    setup: `let seq = 0;`,
    onPrompt: `
      seq += 1;
      if (seq === 1) {
        upd({ sessionUpdate: 'tool_call', toolCallId: 'bash-open-1', title: 'Bash', status: 'in_progress', rawInput: { command: 'python next_round.py' } });
      }
      endTurn(m.id);`,
  });
  const a2 = buildInstance({ id: 'p0-opentool', type: 'dsh', cwd: dir });
  a2.spec.launch = () => ({ cmd: process.execPath, args: [openToolScript], env: {}, missing: [] });
  await a2.ensureReady();
  const pid2 = a2.child?.pid;
  const err2 = await a2.startPrompt('run round', { timeoutMs: 5000 }).done.catch((e) => e);
  await new Promise((r) => setTimeout(r, 150));
  check(
    'P0-1b: unclosed tool call at no_final reaps child process and fails instead of marking done/IDLE',
    err2 instanceof Error &&
      err2.detachedProcessStopped === true &&
      /未完成工具调用/.test(err2.message) &&
      err2.metrics?.outcome === 'failed' &&
      a2.child === null &&
      (!pid2 || !isProcessAlive(pid2)),
    JSON.stringify({ msg: err2?.message, outcome: err2?.metrics?.outcome, child: Boolean(a2.child) }),
  );
  await a2.shutdown();

  let activeTurnChecks = 0;
  const detachedScript = writeFakeAcp(dir, {
    file: 'detached.mjs',
    onPrompt: `
      upd({ sessionUpdate: 'tool_call', toolCallId: 't-ok', title: 'TaskStop', status: 'in_progress' });
      upd({ sessionUpdate: 'tool_call_update', toolCallId: 't-ok', status: 'completed' });
      endTurn(m.id);`,
  });
  const a3 = buildInstance({ id: 'p0-detached', type: 'kimi', cwd: dir });
  a3.spec.launch = () => ({ cmd: process.execPath, args: [detachedScript], env: {}, missing: [] });
  a3.spec.driver = {
    ...a3.spec.driver,
    activeTurn: () => {
      activeTurnChecks += 1;
      return { active: true, promptId: 'task:bash-ve4xjo3j:killed', trigger: 'steered' };
    },
  };
  await a3.ensureReady();
  const pid3 = a3.child?.pid;
  const err3 = await a3.startPrompt('benchmark', { timeoutMs: 5000 }).done.catch((e) => e);
  await new Promise((r) => setTimeout(r, 150));
  check(
    'P0-1c: driver activeTurn detects detached Kimi turn, skips futile nudges, kills child tree, and fails loudly',
    err3 instanceof Error &&
      err3.detachedProcessStopped === true &&
      err3.message.includes('task:bash-ve4xjo3j:killed') &&
      err3.metrics?.outcome === 'failed' &&
      a3.child === null &&
      activeTurnChecks >= 1 &&
      (!pid3 || !isProcessAlive(pid3)),
    JSON.stringify({ msg: err3?.message, outcome: err3?.metrics?.outcome, child: Boolean(a3.child), activeTurnChecks }),
  );
  await a3.shutdown();
});

// 2. P1: Bounded post-restart first-signal timeout
await withTmp('agentd-p1-recovery-timeout-', async (dir) => {
  await withEnv({ AGENTD_RECOVERY_FIRST_SIGNAL_TIMEOUT_MS: '650' }, async () => {
    const postRestartSilentScript = writeFakeAcp(dir, {
      file: 'post-restart-silent.mjs',
      setup: `let pendingId = null;`,
      onCancel: `if (pendingId != null) { const cid = pendingId; pendingId = null; endTurn(cid, 'cancelled'); }`,
      onPrompt: `
        if (process.env.AFTER_RESTART === '1') {
          pendingId = m.id;
          continue;
        }
        upd({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash', status: 'in_progress' });
        upd({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
        pendingId = m.id;
        continue;`,
    });
    let launches = 0;
    const client = buildInstance({ id: 'p1-first-signal', type: 'kimi', cwd: dir });
    client.spec.launch = () => {
      const n = launches++;
      return { cmd: process.execPath, args: [postRestartSilentScript], env: { AFTER_RESTART: n >= 1 ? '1' : '0' }, missing: [] };
    };
    const t0 = Date.now();
    const err = await client.startPrompt('big context task', { timeoutMs: 1200 }).done.catch((e) => e);
    const elapsed = Date.now() - t0;
    check(
      'P1-2: silent post-restart turn trips bounded first-signal timeout and stops process instead of hanging for full idleMs',
      err instanceof Error &&
        err.kind === 'timeout' &&
        err.recoveryTimeout === true &&
        /after recovery restart/i.test(err.message) &&
        launches === 2 &&
        client.child === null &&
        elapsed < 5000,
      JSON.stringify({ msg: err?.message, kind: err?.kind, recoveryTimeout: err?.recoveryTimeout, launches, child: Boolean(client.child), elapsed }),
    );
    await client.shutdown();
  });
});

// 3. P1 (transcript --all & stderr truncation), P2 (wait timeout hint), P3 (ps --full)
await withTmp('agentd-cli-transcript-wait-', async (dir) => {
  const workDir = join(dir, 'project');
  mkdirSync(workDir, { recursive: true });
  resetThreadsForTest();

  const { lifecycle } = boot();
  const waitReady = async () => {
    for (let i = 0; i < 40; i += 1) {
      try {
        const c = await connect({ spawnOnDemand: false });
        c.close();
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    throw new Error('daemon failed to start');
  };

  async function captureCli(argv) {
    const out = [];
    const err = [];
    const code = await runCli(argv, { out: (s) => out.push(String(s)), err: (s) => err.push(String(s)) });
    return { code, out: out.join('\n'), err: err.join('\n') };
  }

  try {
    await waitReady();
    const resolved = await resolveThread({
      cwd: workDir,
      topic: 'bench-global-settle-kimi1218p-h-1219-1129',
      cli: 'kimi',
      effort: 'high',
    });
    const agent = pool.get(resolved.key);
    agent.sessionId = 'sess-big-1250';
    agent.preferSession = 'sess-big-1250';
    for (let i = 1; i <= 1250; i += 1) {
      appendEntry(resolved.key, 'sess-big-1250', { role: i % 2 ? 'user' : 'assistant', text: `entry-${i}` });
    }

    const defRes = await captureCli(['thread', 'transcript', 'bench-global-settle-kimi1218p-h-1219-1129', '-C', workDir, '--json']);
    const defJson = JSON.parse(defRes.out);
    check(
      'P1-3a: default hbus thread transcript --json returns 50 entries and writes clear truncation warning to stderr',
      defRes.code === 0 &&
        defJson.entries.length === 50 &&
        defJson.total === 1250 &&
        defJson.hasMore === true &&
        defRes.err.includes('50 / 共 1250') &&
        defRes.err.includes('--all') &&
        defRes.err.includes('--after 50'),
      JSON.stringify({ code: defRes.code, len: defJson?.entries?.length, total: defJson?.total, err: defRes.err }),
    );

    const allRes = await captureCli(['thread', 'transcript', 'bench-global-settle-kimi1218p-h-1219-1129', '-C', workDir, '--all', '--json']);
    const allJson = JSON.parse(allRes.out);
    check(
      'P1-3b: hbus thread transcript --all auto-paginates past server 1000 cap and exports all 1250 entries cleanly',
      allRes.code === 0 &&
        allJson.entries.length === 1250 &&
        allJson.total === 1250 &&
        allJson.hasMore === false &&
        allJson.entries[0].seq === 1 &&
        allJson.entries[1249].seq === 1250 &&
        !allRes.err.includes('截断'),
      JSON.stringify({ code: allRes.code, len: allJson?.entries?.length, hasMore: allJson?.hasMore, err: allRes.err }),
    );

    const conflictRes = await captureCli(['thread', 'transcript', 'bench-global-settle-kimi1218p-h-1219-1129', '-C', workDir, '--all', '--tail']);
    check('P1-3c: hbus thread transcript rejects conflicting --all --tail', conflictRes.code === 2 && conflictRes.err.includes('参数冲突'), conflictRes.err);

    agent.runs.begin('job-long-wait-1', { sessionId: 'sess-big-1250', model: 'kimi-1218-preview', effort: 'high' });
    const waitToRes = await captureCli(['wait', 'job-long-wait-1', '--timeout', '0']);
    agent.runs.finish(agent.run, () => ({ durationMs: 10, outcome: 'done' }), { recordRecent: false });
    check(
      'P2-1: hbus wait timeout output shows waited duration, active task info, and explicit --timeout continuation command',
      waitToRes.code === 0 &&
        waitToRes.out.includes('后台任务未被取消') &&
        waitToRes.out.includes('hbus wait --timeout 300 job-long-wait-1') &&
        waitToRes.out.includes('bench-global-settle-kimi1218p-h-1219-1129'),
      waitToRes.out,
    );

    const psCompact = await captureCli(['ps', '-C', workDir]);
    const psFull = await captureCli(['ps', '-C', workDir, '--full']);
    check(
      'P3-1: hbus ps --full preserves full long topic names without truncation',
      !psCompact.out.includes('bench-global-settle-kimi1218p-h-1219-1129') &&
        psFull.out.includes('bench-global-settle-kimi1218p-h-1219-1129'),
      JSON.stringify({ compact: psCompact.out, full: psFull.out }),
    );
  } finally {
    await lifecycle.shutdown(0);
    resetThreadsForTest();
  }
});

// 4. P2-2: effort/activeEffort mismatch rendering
{
  const mismatchThread = {
    key: 'ws~t1',
    id: 't1',
    topic: 'kimi-effort-check',
    type: 'kimi',
    cwd: '/work',
    dir: '.',
    model: 'kimi-1218-preview',
    effort: 'high',
    activeEffort: 'on',
    provider: { id: 'moonshot-cn', model: 'kimi-1218-preview' },
    alive: true,
    busy: true,
    waiting: 0,
    activity: { phase: 'thought', elapsedMs: 5000, idleMs: 1000 },
  };
  const matchedThread = { ...mismatchThread, activeEffort: 'high' };
  const detailMismatch = formatThreadDetail(mismatchThread);
  const detailMatched = formatThreadDetail(matchedThread);
  const psMismatch = formatPs({ workspaces: [{ id: 'ws', label: 'demo', threads: [mismatchThread] }] }, { full: true });
  const psMatched = formatPs({ workspaces: [{ id: 'ws', label: 'demo', threads: [matchedThread] }] }, { full: true });
  check(
    'P2-2: thread show and ps distinguish requested vs tool-reported effort on mismatch and stay concise when matched',
    detailMismatch.includes('请求 high / 工具实际 on') &&
      detailMatched.includes('kimi-1218-preview(high)') &&
      !detailMatched.includes('工具实际') &&
      psMismatch.includes('kimi-1218-preview(high→on)@moonshot-cn') &&
      psMatched.includes('kimi-1218-preview(high)@moonshot-cn'),
    JSON.stringify({ detailMismatch, detailMatched, psMismatch, psMatched }),
  );
}

// 5. P3-2: Process pool limit error mentions AGENTD_MAX_PROCESSES
await withEnv({ AGENTD_MAX_PROCESSES: '1' }, async () => {
  const busyFake = { name: 'ws~busy', child: { pid: 99999 }, lastActive: 1, busy: true, inUse: true, inflight: 1, stopping: false, _shuttingDown: false, _initializing: false };
  const waiter = { name: 'ws~waiter', child: null };
  pool.set(busyFake.name, busyFake);
  try {
    const ok = await rejectsMatch(() => ensureProcessSlot(waiter, () => {}), /AGENTD_MAX_PROCESSES/);
    check('P3-2: ensureProcessSlot limit error guides users to AGENTD_MAX_PROCESSES', ok);
  } finally {
    pool.delete(busyFake.name);
  }
});

// 6. P3-3: Update notice throttling per version with cooldown
await withTmp('hbus-upd-throttle-', async (updDir) => {
  const t0 = 1_750_000_000_000;
  writeUpdateCache({ checkedAt: t0, latest: '0.2.11' }, { dataDir: updDir });

  const hidden = maybeNotifyUpdate({ currentVersion: '0.2.10', dataDir: updDir, command: 'run', now: t0 + 1000, spawnBg: false, emitNotice: false });
  const first = maybeNotifyUpdate({ currentVersion: '0.2.10', dataDir: updDir, command: 'ps', now: t0 + 2000, spawnBg: false });
  const repeatSoon = maybeNotifyUpdate({ currentVersion: '0.2.10', dataDir: updDir, command: 'ps', now: t0 + 60_000, spawnBg: false });
  const afterCooldown = maybeNotifyUpdate({ currentVersion: '0.2.10', dataDir: updDir, command: 'ps', now: t0 + 2000 + 12 * 3600 * 1000, spawnBg: false });
  writeUpdateCache({ checkedAt: t0 + 3000, latest: '0.2.12', preserveNotified: true }, { dataDir: updDir });
  const newerVer = maybeNotifyUpdate({ currentVersion: '0.2.10', dataDir: updDir, command: 'ps', now: t0 + 2000 + 12 * 3600 * 1000 + 10_000, spawnBg: false });

  check(
    'P3-3: maybeNotifyUpdate throttles repeated notices for same version, respects emitNotice=false, and re-notifies after cooldown or newer version',
    hidden === null &&
      Boolean(first?.includes('0.2.11')) &&
      repeatSoon === null &&
      Boolean(afterCooldown?.includes('0.2.11')) &&
      Boolean(newerVer?.includes('0.2.12')),
    JSON.stringify({ hidden, first: Boolean(first), repeatSoon, afterCooldown: Boolean(afterCooldown), newerVer: Boolean(newerVer) }),
  );
});

console.log(process.exitCode ? '\n=> ✗ KIMI RELIABILITY & UX BROKEN' : '\n=> ✓ KIMI RELIABILITY & UX OK');
process.exit(process.exitCode ?? 0);
