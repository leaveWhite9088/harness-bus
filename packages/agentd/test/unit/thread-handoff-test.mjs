import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check } from '../lib/scheduler.mjs';

const { saveCustomTool } = await import('../../core/env/index.mjs');
const { issueManagedToken, pool, revokeManagedTokens } = await import('../../core/pool/index.mjs');
const threads = await import('../../core/threads/index.mjs');
const { MANAGED_AGENT_ALLOWED, THREAD_ARG_OPS, scopeArgs } = await import('../../daemon/guard.mjs');
const { buildOps } = await import('../../daemon/ops/index.mjs');
const { managedBlockedLabel } = await import('../../cli/common.mjs');
const { runCli } = await import('../../cli/index.mjs');
const { formatRunResult, formatThreadDetail, formatThreadHandoff } = await import('../../cli/format.mjs');

console.log('\n=== headless agent thread handoff ===\n');

const dataDir = process.env.AGENTD_DATA_DIR;
const bridgeDir = join(dataDir, 'handoff-acp');
mkdirSync(bridgeDir, { recursive: true });
const bridgePath = join(bridgeDir, 'bridge.mjs');

// Local standard stdio ACP mock that echoes prompts, supports optional summary failure, and simulates fresh sessions.
writeFileSync(
  bridgePath,
  `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let sessionSeq = 0;
const failSummary = process.argv.includes('--fail-summary');
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (typeof msg.method !== 'string') return;
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'mock-handoff-acp', version: '1.0.0' }, agentCapabilities: { loadSession: true } } });
  }
  if (msg.method === 'session/new') {
    const sessionId = 'ho-sess-' + process.pid + '-' + (++sessionSeq);
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId, configOptions: [] } });
  }
  if (msg.method === 'session/load') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params?.sessionId || 'ho-sess-1', configOptions: [] } });
  }
  if (msg.method === 'session/prompt') {
    const sessionId = msg.params?.sessionId || 'ho-sess-1';
    const textIn = (msg.params?.prompt ?? []).map((p) => p?.text ?? '').join('\\n');
    if (textIn.includes('【内部无痕对话交接】')) {
      if (failSummary) {
        return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'simulated summary failure' } });
      }
      const summary = [
        '1. 原始目标：修复鉴权空 Token 校验',
        '2. 已完成进展：已修改 src/auth.js 拦截空字符串',
        '3. 尚未完成：补充边界单测并验收',
        '4. 关键文件：src/auth.js',
        '5. 踩过的坑：不要改动既有导出签名',
      ].join('\\n');
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: summary } } } });
      return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
    const reply = JSON.stringify({ sessionId, received: textIn });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
  return send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`,
  'utf8',
);

saveCustomTool({ id: 'ho-ok', command: process.execPath, args: [bridgePath], worktree: true });
saveCustomTool({ id: 'ho-fail', command: process.execPath, args: [bridgePath, '--fail-summary'], worktree: true });

// Create a real isolated Git repo so worktree preservation is tested end-to-end.
const repoDir = join(dataDir, 'handoff-repo');
mkdirSync(repoDir, { recursive: true });
execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
mkdirSync(join(repoDir, 'src'), { recursive: true });
writeFileSync(join(repoDir, 'src', 'auth.js'), 'export const verify = (t) => Boolean(t);\n', 'utf8');
execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

const ops = buildOps({ protocol: 3, startedAt: 'now', idleInstanceMs: 60_000 });

// 1. Healthy summary handoff preserves active worktree & injects cleanly on next turn (once only!)
const run1 = await ops.run({
  cwd: repoDir,
  topic: 'auth-work',
  cli: 'ho-ok',
  role: 'coder',
  prompt: '先修复 src/auth.js 空 Token 校验',
});
const found1 = threads.findThreadByKey(run1.thread);
const oldSessionId = found1.th.sessionId;
const slotPath = found1.th.isolation?.slotPath;
writeFileSync(join(slotPath, 'src', 'auth.js'), 'export const verify = (t) => typeof t === "string" && t.trim().length > 0;\n', 'utf8');

const ho1 = await ops['thread.handoff']({ cwd: repoDir, topic: 'auth-work', reason: '上下文偏重' });
const detailAfterHo = threads.getThreadView(run1.thread);
check(
  'healthy auto handoff runs summary mode, preserves active worktree changes, resets sessionId, and queues pendingHandoff',
  ho1.ok === true &&
    ho1.mode === 'summary' &&
    ho1.preservedWorktree === true &&
    ho1.changedFiles === 1 &&
    ho1.handoffText.includes('修复鉴权空 Token 校验') &&
    ho1.handoffText.includes('src/auth.js') &&
    existsSync(join(slotPath, 'src', 'auth.js')) &&
    readFileSync(join(slotPath, 'src', 'auth.js'), 'utf8').includes('trim().length > 0') &&
    detailAfterHo.sessionId === null &&
    detailAfterHo.pendingHandoff?.mode === 'summary',
  JSON.stringify({ ho1, detailAfterHo }),
);

const detailText = formatThreadDetail(detailAfterHo);
const handoffTextFormatted = formatThreadHandoff(ho1, { invokeCwd: repoDir });
check(
  'formatThreadDetail and formatThreadHandoff render pending handoff and preserved worktree status',
  detailText.includes('待注入交接单: 已就绪') &&
    handoffTextFormatted.includes('隔离工作树: 已原封不动保留') &&
    handoffTextFormatted.includes('hbus run --topic auth-work'),
  JSON.stringify({ detailText, handoffTextFormatted }),
);

// Next turn automatically receives the handoff preamble in LLM prompt, then clears pendingHandoff
const run2 = await ops.run({
  cwd: repoDir,
  topic: 'auth-work',
  prompt: '继续补充边界单测',
});
const payload2 = JSON.parse(run2.text);
const run3 = await ops.run({
  cwd: repoDir,
  topic: 'auth-work',
  prompt: '第三轮确认不再重复注入',
});
const payload3 = JSON.parse(run3.text);
check(
  'next turn injects pendingHandoff into fresh context once and never duplicates on subsequent turns',
  payload2.sessionId &&
    payload2.sessionId !== oldSessionId &&
    payload2.received.includes('Harness Bus 内部对话交接上下文') &&
    payload2.received.includes('修复鉴权空 Token 校验') &&
    payload2.received.includes('继续补充边界单测') &&
    !payload3.received.includes('Harness Bus 内部对话交接上下文') &&
    threads.getThreadView(run1.thread).pendingHandoff === null,
  JSON.stringify({ oldSessionId, s2: payload2.sessionId, has2: payload2.received.includes('内部对话交接上下文'), has3: payload3.received.includes('内部对话交接上下文') }),
);

// 2. Degraded auto handoff falls back to zero-token facts mode, recovers unstable state, and switches CLI while preserving worktree
const runFail = await ops.run({
  cwd: repoDir,
  topic: 'fail-switch',
  cli: 'ho-fail',
  role: 'coder',
  prompt: '尝试排查 auth 边界问题',
});
const failFound = threads.findThreadByKey(runFail.thread);
const failSlot = failFound.th.isolation?.slotPath;
writeFileSync(join(failSlot, 'src', 'auth.js'), 'export const verify = (t) => Boolean(t && String(t).trim());\n', 'utf8');

// First test summary failure fallback -> facts
const hoFallback = await ops['thread.handoff']({
  cwd: repoDir,
  topic: 'fail-switch',
  mode: 'auto',
  reason: '旧模型总结报错',
});
check(
  'auto mode gracefully falls back to zero-token facts handoff when summary fails, retaining transcript & worktree files',
  hoFallback.ok === true &&
    hoFallback.mode === 'facts' &&
    Boolean(hoFallback.fallbackReason) &&
    hoFallback.preservedWorktree === true &&
    hoFallback.changedFiles === 1 &&
    hoFallback.handoffText.includes('尝试排查 auth 边界问题') &&
    hoFallback.handoffText.includes('src/auth.js'),
  JSON.stringify(hoFallback),
);

// Simulate circuit-breaker unstable state + CLI switch during handoff
const failAgent = pool.get(runFail.thread);
failAgent.health.note();
failAgent.health.note();
failAgent.health.note();
check('unstable thread surfaces handoffSuggested after pendingHandoff is cleared', (() => {
  threads.takePendingHandoff(runFail.thread);
  const v = threads.getThreadView(runFail.thread);
  return v.unstable === true && v.handoffSuggested?.reasonCode === 'unstable';
})());

const hoRecoverSwitch = await ops['thread.handoff']({
  cwd: repoDir,
  topic: 'fail-switch',
  type: 'ho-ok',
  reason: '熔断切换工具继续',
});
check(
  'handoff on unstable thread switches CLI, clears circuit breaker, preserves worktree, and builds facts handoff',
  hoRecoverSwitch.ok === true &&
    hoRecoverSwitch.mode === 'facts' &&
    hoRecoverSwitch.recovered === true &&
    hoRecoverSwitch.from.cli === 'ho-fail' &&
    hoRecoverSwitch.to.cli === 'ho-ok' &&
    hoRecoverSwitch.preservedWorktree === true &&
    threads.getThreadView(runFail.thread).unstable === false,
  JSON.stringify(hoRecoverSwitch),
);

// 3. Degradation suggestion thresholds & run formatter hint
{
  const sHigh = threads.evaluateHandoffSuggestion({ context: { percent: 86 }, compactions: 0, unstable: false });
  const sPost = threads.evaluateHandoffSuggestion({ context: { percent: 79 }, compactions: 1, unstable: false });
  const sOk = threads.evaluateHandoffSuggestion({ context: { percent: 79 }, compactions: 0, unstable: false });
  const sSuppressed = threads.evaluateHandoffSuggestion({ context: { percent: 95 }, compactions: 2, unstable: true, pendingHandoff: { text: 'ready' } });
  const formatted = formatRunResult({
    cli: 'ho-ok',
    topic: 'auth-work',
    thread: run1.thread,
    jobId: 'j-1',
    text: 'done',
    metrics: { durationMs: 1000, toolCalls: 1, context: { percent: 88 } },
    handoffSuggested: sHigh,
  }, { invokeCwd: repoDir });
  check(
    'evaluateHandoffSuggestion fires on unstable / >=85% / post-compact >=78%, suppresses when pendingHandoff exists, and formats cleanly',
    sHigh?.reasonCode === 'context_high' &&
      sPost?.reasonCode === 'context_post_compact' &&
      sOk === null &&
      sSuppressed === null &&
      formatted.includes('建议交接:') &&
      formatted.includes('hbus thread handoff auth-work'),
    JSON.stringify({ sHigh, sPost, sOk, sSuppressed }),
  );
}

// 4. Restore guard & managed agent fail-closed guard + CLI arg guards
{
  const taken = threads.takePendingHandoff(runFail.thread);
  check('restorePendingHandoff restores handoff cleanly when a turn never started', Boolean(taken) && threads.restorePendingHandoff(runFail.thread, taken) && Boolean(threads.getThreadView(runFail.thread).pendingHandoff));

  check(
    'managed child agent guard blocks thread.handoff at daemon and CLI layers',
    THREAD_ARG_OPS.has('thread.handoff') &&
      !MANAGED_AGENT_ALLOWED.has('thread.handoff') &&
      managedBlockedLabel('thread', ['handoff']) === 'hbus thread handoff',
  );
  const { token } = issueManagedToken(run1.thread);
  try {
    let denied = false;
    try {
      scopeArgs('thread.handoff', { thread: run1.thread, callerAgent: run1.thread, callerToken: token });
    } catch (err) {
      denied = /not allowed/.test(err.message);
    }
    check('scopeArgs denies managed agent thread.handoff', denied);
  } finally {
    revokeManagedTokens(run1.thread);
  }

  const out = [];
  const err = [];
  const code = await runCli(['thread', 'handoff', 'auth-work', '--provider', 'p1', '--native'], {
    out: (s) => out.push(String(s)),
    err: (s) => err.push(String(s)),
  });
  check('CLI hbus thread handoff rejects conflicting --provider and --native', code === 2 && err.join('\n').includes('参数冲突'));
}

// Clean up spawned child processes and threads cleanly
for (const a of [...pool.values()]) {
  await a.shutdown({ clearQueue: true, dispose: true }).catch(() => {});
}
threads.resetThreadsForTest();

console.log(process.exitCode ? '\n=> ✗ THREAD HANDOFF FAILED' : '\n=> ✓ THREAD HANDOFF OK');
process.exit(process.exitCode ?? 0);
