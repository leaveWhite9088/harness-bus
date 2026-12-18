import { initJournal, interruptedOf, reconcileJournal } from './journal.mjs';
import { appendReceipt } from './receipts.mjs';
import { appendEntry, findJobSessionInfo } from './transcripts.mjs';

export function initRecords() {
  initJournal();
}

export function recordInterruptedJobs() {
  const lostJobs = reconcileJournal();
  for (const j of lostJobs) {
    const error = 'the daemon stopped while this task was queued or running; the executor may have done part of it';
    const jobInfo = findJobSessionInfo(j.agent, j.jobId);
    const sid = jobInfo?.sessionId ?? null;
    const taskMeta = !j.model && jobInfo?.model ? { ...j, model: jobInfo.model } : j;
    appendReceipt(
      j.agent,
      { sessionId: sid, metrics: { jobId: j.jobId, outcome: 'interrupted', error, health: 'error', attention: [{ code: 'interrupted', severity: 'error', source: 'system', text: error }] } },
      j.prompt,
      null,
      taskMeta,
    );
    // The executor's own conversation must say so too: without this the person sees their message and then nothing.
    if (sid) {
      appendEntry(j.agent, sid, {
        role: 'error',
        jobId: j.jobId,
        taskId: j.taskId,
        attempt: j.attempt,
        interrupted: true,
        error: '这次任务因服务重启被中断，没有得到回复。执行者可能已经做了一部分，请先检查文件，再决定要不要重发。',
      });
    }
  }
  return lostJobs;
}

export const withInterrupted = (rows, keyOf = (r) => r.id) => rows.map((r) => ({ ...r, interrupted: interruptedOf(keyOf(r)) }));
