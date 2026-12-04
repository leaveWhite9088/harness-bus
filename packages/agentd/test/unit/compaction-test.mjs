import '../lib/isolate.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { buildInstance, canCompact, contextOf, isCompactCommand } = await import('../../core/pool/index.mjs');
const { noteSession } = await import('../../core/pool/support/index.mjs');
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== compaction passthrough & context tracking ===\n');

check('canCompact is true for all CLIs except dsh', canCompact('claude') && canCompact('agy') && canCompact('kimi') && canCompact('grok') && canCompact('qoder') && !canCompact('dsh'));
check(
  'isCompactCommand matches /compact only for compaction-capable CLIs',
  isCompactCommand('kimi', ' /compact ') && isCompactCommand('claude', '/compact') && !isCompactCommand('dsh', '/compact') && !isCompactCommand('kimi', 'please compact'),
);

// contextOf prefers live usage, falls back to persisted store, and honors configuredContextSize override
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

// Direct /compact passthrough on prefix-channel CLI (kimi) skips auto-nudge and resets rules primed state
const dir = mkdtempSync(join(tmpdir(), 'agentd-compact-pass-'));
const script = join(dir, 'fake-kimi.mjs');
writeFileSync(
  script,
  `
const send = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
const seen = [];
process.stdin.on('data', (d) => {
  for (const line of String(d).split(String.fromCharCode(10)).filter(Boolean)) {
    const m = JSON.parse(line);
    if (m.method === 'initialize') send({ id: m.id, result: { agentInfo: { name: 'fake-kimi' }, agentCapabilities: {} } });
    else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 'SK1' } });
    else if (m.method === 'session/prompt') {
      const text = m.params.prompt[0].text;
      seen.push(text);
      if (text.trim() !== '/compact') {
        send({ method: 'session/update', params: { sessionId: 'SK1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PROMPT=' + text } } } });
      }
      send({ id: m.id, result: { stopReason: 'end_turn' } });
    }
  }
});
`,
);

try {
  const a = buildInstance({ id: 'compact-kimi', type: 'kimi', cwd: dir, systemPrompt: 'BASE-RULES' });
  a.spec.launch = () => ({ cmd: process.execPath, args: [script], env: {}, missing: [] });

  const t1 = await a.startPrompt('turn-1', { timeoutMs: 3000 }).done;
  const t2 = await a.startPrompt('turn-2', { timeoutMs: 3000 }).done;
  const cmp = await a.startPrompt('/compact', { timeoutMs: 3000 }).done;
  const t3 = await a.startPrompt('turn-3', { timeoutMs: 3000 }).done;
  await a.shutdown();

  check(
    'direct /compact passthrough skips auto-nudge and re-primes first-message rules on the following turn',
    t1.text.includes('BASE-RULES') &&
      !t2.text.includes('BASE-RULES') &&
      (cmp.metrics?.nudges ?? 0) === 0 &&
      t3.text.includes('BASE-RULES'),
    JSON.stringify({ t1: t1.text.slice(0, 40), t2: t2.text.slice(0, 40), cmpNudges: cmp.metrics?.nudges, t3: t3.text.slice(0, 40) }),
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ COMPACTION PASSTHROUGH BROKEN' : '\n=> ✓ COMPACTION PASSTHROUGH OK');
process.exit(process.exitCode ?? 0);
