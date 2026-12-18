import { PROJECT_SEP } from '../../base/index.mjs';

const MAX_RECENT_JOBS = 500;
const recentJobs = new Map();

export function makeJobId(agentName) {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
  return `${agentName}-${ts}-${rand}`;
}

export function noteFinishedJob(jobId, threadKey, outcome = null) {
  const jid = String(jobId ?? '').trim();
  const key = String(threadKey ?? '').trim();
  if (!jid || !key) return;
  recentJobs.delete(jid);
  recentJobs.set(jid, { jobId: jid, threadKey: key, outcome });
  while (recentJobs.size > MAX_RECENT_JOBS) recentJobs.delete(recentJobs.keys().next().value);
}

export function findRecentJob(jobId) {
  const jid = String(jobId ?? '').trim();
  return jid ? (recentJobs.get(jid) ?? null) : null;
}

export function forgetRecentJobsForThread(threadKey) {
  const key = String(threadKey ?? '').trim();
  if (!key) return;
  for (const [jid, rec] of recentJobs) {
    if (rec.threadKey === key) recentJobs.delete(jid);
  }
}

export function forgetRecentJobsForProject(projectId) {
  const prefix = `${projectId}${PROJECT_SEP}`;
  for (const [jid, rec] of recentJobs) {
    if (rec.threadKey === projectId || rec.threadKey.startsWith(prefix)) recentJobs.delete(jid);
  }
}

export function clearRecentJobs() {
  recentJobs.clear();
}
