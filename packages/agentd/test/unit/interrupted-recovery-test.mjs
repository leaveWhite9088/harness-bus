import '../lib/isolate.mjs';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { check } from '../lib/scheduler.mjs';

const { workspaceDir } = await import('../../core/base/index.mjs');
const {
  appendEntry,
  clearInterrupted,
  initRecords,
  interruptedOf,
  journalEnd,
  journalStart,
  readReceipts,
  readTranscript,
  recordInterruptedJobs,
  withInterrupted,
} = await import('../../core/records/index.mjs');

console.log('\n=== interrupted recovery (iron rule #7) ===\n');

initRecords();

const project = 'ws-crash-demo';
const agentLost = `${project}~worker-a`;
const agentDone = `${project}~worker-b`;
const lostJobId = `${agentLost}-job-lost-1`;
const doneJobId = `${agentDone}-job-done-1`;

// Simulate one completed job and one unclosed in-flight job before a daemon crash.
journalStart({ jobId: doneJobId, agent: agentDone, project, prompt: 'finished task', taskId: 't-done', attempt: 1 });
journalEnd(doneJobId);

appendEntry(agentLost, 'sess-lost-1', { role: 'user', jobId: lostJobId, text: 'refactor auth module' });
journalStart({ jobId: lostJobId, agent: agentLost, project, prompt: 'refactor auth module', taskId: 't-lost', attempt: 1 });

// Inject a corrupted/truncated trailing line into journal.jsonl (simulating sudden power loss).
const journalPath = join(workspaceDir(project), 'journal.jsonl');
appendFileSync(journalPath, '{"kind":"start","broken-json\n', 'utf8');

const recovered = recordInterruptedJobs();
check(
  'reconciles unclosed journal job, ignores closed job, and tolerates truncated JSONL lines',
  recovered.length === 1 && recovered[0].jobId === lostJobId && recovered[0].agent === agentLost,
  JSON.stringify(recovered),
);

const receipts = readReceipts(20, project);
check(
  'records an interrupted receipt without auto-retrying the crashed task',
  receipts.length === 1 && receipts[0].status === 'interrupted' && receipts[0].jobId === lostJobId,
  JSON.stringify(receipts),
);

const transcript = readTranscript(agentLost, 'sess-lost-1');
check(
  'appends an explicit interrupted notice into the thread transcript',
  transcript.entries.some((item) => item.role === 'error' && item.interrupted === true && item.jobId === lostJobId),
);

const interruptedFile = join(workspaceDir(project), 'interrupted.json');
check(
  'persists interrupted state to disk and exposes it via interruptedOf / withInterrupted',
  existsSync(interruptedFile) &&
    interruptedOf(agentLost)?.jobId === lostJobId &&
    interruptedOf(agentDone) === null &&
    withInterrupted([{ id: agentLost }, { id: agentDone }])[0].interrupted?.jobId === lostJobId,
);

check('truncates journal.jsonl after persisting interrupted receipts', readFileSync(journalPath, 'utf8') === '');

// Repeated startup reconciliation must be idempotent (never duplicate receipts or re-emit lost jobs).
const secondPass = recordInterruptedJobs();
check(
  'repeated recordInterruptedJobs() on subsequent boot is idempotent',
  secondPass.length === 0 && readReceipts(20, project).length === 1,
);

clearInterrupted(agentLost);
check('clearInterrupted removes the persisted interrupted marker cleanly', interruptedOf(agentLost) === null);

console.log(process.exitCode ? '\n=> ✗ INTERRUPTED RECOVERY BROKEN' : '\n=> ✓ INTERRUPTED RECOVERY OK');
process.exit(process.exitCode ?? 0);
