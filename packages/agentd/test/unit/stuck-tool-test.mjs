import '../lib/isolate.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
process.env.AGENTD_STUCK_TOOL_MS = '1500';
process.env.AGENTD_CANCEL_GRACE_MS = '500';
const { buildInstance } = await import('../../core/pool/index.mjs');
const { check } = await import('../lib/scheduler.mjs');
const { sleep, withTmp } = await import('../lib/helpers.mjs');
const { writeFakeAcp } = await import('../lib/fake-acp.mjs');

console.log('\n=== stuck tool ===\n');

await withTmp('agentd-stuck-', async (dir) => {
  const cancelled = join(dir, 'cancelled');
  const script = writeFakeAcp(dir, {
    imports: "import { writeFileSync } from 'node:fs';",
    setup: 'let openId = null, waitingPerm = null;',
    asyncLoop: true,
    onMessage: 'if (!m.method && waitingPerm && m.id === waitingPerm.id) { const r = waitingPerm.resolve; waitingPerm = null; r(m.result); continue; }',
    onCancel: `writeFileSync(${JSON.stringify(cancelled)}, 'yes'); if (openId != null) endTurn(openId, 'cancelled');`,
    onPrompt: `
      if (text === 'short') {
        upd({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'build', status: 'in_progress' });
        await wait(800);
        upd({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
        say('built');
        endTurn(m.id);
      } else if (text === 'perm-collision') {
        upd({ sessionUpdate: 'tool_call', toolCallId: 't-perm', title: 'pwsh', status: 'in_progress', rawInput: { command: 'python next_stage.py' } });
        const permRes = await new Promise((resolve) => {
          waitingPerm = { id: m.id, resolve };
          send({
            id: m.id,
            method: 'session/request_permission',
            params: { sessionId: 'S1', toolCall: { toolCallId: 't-perm' }, options: [{ optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }, { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }] },
          });
        });
        const granted = permRes?.outcome?.outcome === 'selected' && permRes?.outcome?.optionId === 'allow-once';
        upd({ sessionUpdate: 'tool_call_update', toolCallId: 't-perm', status: granted ? 'completed' : 'failed' });
        say(granted ? 'escalated-ok' : 'denied');
        endTurn(m.id);
      } else {
        upd({ sessionUpdate: 'tool_call', toolCallId: 't2', title: 'bash', status: 'in_progress', rawInput: { command: 'npm run dev' } });
        openId = m.id;
      }`,
  });

  const a = buildInstance({ id: 'stuck-test', type: 'dsh', cwd: dir });
  a.spec.launch = () => ({ cmd: process.execPath, args: [script], env: {}, missing: [] });
  const run = (text, idleMs) => a.startPrompt(text, { timeoutMs: idleMs }).done.then((r) => r, (e) => e);

  const short = await run('short', 60_000);
  check('a tool call that ends within the limit is left alone', !(short instanceof Error), short.message);

  const permRun = await run('perm-collision', 60_000);
  check(
    'inbound session/request_permission sharing the same id as session/prompt is answered (picking allow-once over reject-once) without colliding with pending prompt',
    !(permRun instanceof Error) && permRun.text === 'escalated-ok',
    permRun instanceof Error ? permRun.message : permRun.text,
  );
  const permSnap = a.tail(permRun.metrics?.jobId);
  check('permission auto-grant is recorded on the run snapshot', permSnap?.permissionsGranted === 1, JSON.stringify(permSnap));

  const t0 = Date.now();
  const pending = run('stuck', 4000);
  await sleep(900);
  const quiet = a.quietMs;
  check('while a tool call is open the executor says how long it has been quiet', quiet > 0 && quiet < 1500, `${quiet} ms`);
  const liveSnap = a.tail();
  check('tail snapshot exposes openToolMs and openToolSummary while tool is open', liveSnap?.openTools === 1 && liveSnap?.openToolMs > 0 && /npm run dev/.test(liveSnap?.openToolSummary ?? ''), JSON.stringify(liveSnap));
  const stuck = await pending;
  check('a tool call that stays open is cancelled', stuck instanceof Error && /no sign of life/.test(stuck.message), stuck.message);
  check('the agent was told to cancel', existsSync(cancelled));
  check('it was cancelled soon after the stuck limit, not at the idle limit', Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
  check('the error names the command and what to look for', /npm run dev/.test(stuck.message) && /never ends/.test(stuck.message) && /may still be running/.test(stuck.message), stuck.message);

  await a.shutdown();
});

console.log(process.exitCode ? '\n=> ✗ STUCK TOOL BROKEN' : '\n=> ✓ STUCK TOOL OK');
process.exit(process.exitCode ?? 0);
