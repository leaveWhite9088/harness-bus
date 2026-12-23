import '../lib/isolate.mjs';

const { buildInstance, canCompact, contextOf, isCompactCommand } = await import('../../core/pool/index.mjs');
const { noteSession } = await import('../../core/pool/support/index.mjs');
const { check } = await import('../lib/scheduler.mjs');
const { withTmp } = await import('../lib/helpers.mjs');
const { writeFakeAcp } = await import('../lib/fake-acp.mjs');

console.log('\n=== compaction passthrough & context tracking ===\n');

check('canCompact excludes dsh and the read-only service', canCompact('claude') && canCompact('agy') && canCompact('kimi') && canCompact('grok') && canCompact('qoder') && canCompact('stepcode') && !canCompact('dsh') && !canCompact('omicos'));
check('isCompactCommand matches /compact only for compaction-capable CLIs', isCompactCommand('kimi', ' /compact ') && isCompactCommand('claude', '/compact') && !isCompactCommand('dsh', '/compact') && !isCompactCommand('kimi', 'please compact'));

noteSession('ctx-demo', 'S-1', { context: { used: 60_000, size: 200_000, percent: 30 } });
const fromStore = contextOf({ name: 'ctx-demo', sessionId: 'S-1', child: null });
check('contextOf falls back to persisted context when process is idle/stopped', fromStore?.used === 60_000 && fromStore?.percent === 30, JSON.stringify(fromStore));

const fromLive = contextOf({
  name: 'ctx-demo',
  sessionId: 'S-1',
  child: { pid: 1 },
  lastUsage: { used: 100_000, size: 200_000, percent: 50, sessionId: 'S-1' },
  configuredContextSize: () => 500_000,
});
check('contextOf prefers live usage and recomputes percent against configuredContextSize', fromLive?.size === 500_000 && fromLive?.percent === 20, JSON.stringify(fromLive));

await withTmp('agentd-compact-pass-', async (dir) => {
  const script = writeFakeAcp(dir, {
    file: 'fake-kimi.mjs',
    name: 'fake-kimi',
    sessionId: 'SK1',
    onPrompt: `if (text.trim() !== '/compact') say('PROMPT=' + text); endTurn(m.id);`,
  });
  const a = buildInstance({ id: 'compact-kimi', type: 'kimi', cwd: dir, systemPrompt: 'BASE-RULES' });
  a.spec.launch = () => ({ cmd: process.execPath, args: [script], env: {}, missing: [] });

  const t1 = await a.startPrompt('turn-1', { timeoutMs: 3000 }).done;
  const t2 = await a.startPrompt('turn-2', { timeoutMs: 3000 }).done;
  const cmp = await a.startPrompt('/compact', { timeoutMs: 3000 }).done;
  const t3 = await a.startPrompt('turn-3', { timeoutMs: 3000 }).done;
  await a.shutdown();

  check(
    'direct /compact passthrough skips auto-nudge and re-primes first-message rules on the following turn',
    t1.text.includes('BASE-RULES') && !t2.text.includes('BASE-RULES') && (cmp.metrics?.nudges ?? 0) === 0 && t3.text.includes('BASE-RULES'),
    JSON.stringify({ t1: t1.text.slice(0, 40), t2: t2.text.slice(0, 40), cmpNudges: cmp.metrics?.nudges, t3: t3.text.slice(0, 40) }),
  );
});

console.log(process.exitCode ? '\n=> ✗ COMPACTION PASSTHROUGH BROKEN' : '\n=> ✓ COMPACTION PASSTHROUGH OK');
process.exit(process.exitCode ?? 0);
