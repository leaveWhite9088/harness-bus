import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFile, atomicWriteJson, projectIdOf, workspaceDir, workspaceIdsOnDisk } from '../base/index.mjs';

const log = (...a) => process.stderr.write(`[journal] ${a.join(' ')}\n`);

const fileOf = (project) => join(workspaceDir(project), 'journal.jsonl');
const interruptedFileOf = (project) => join(workspaceDir(project), 'interrupted.json');

const projectOfJob = new Map();

function append(project, rec) {
  try {
    mkdirSync(workspaceDir(project), { recursive: true });
    appendFileSync(fileOf(project), JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n', 'utf8');
  } catch (err) {
    log('could not write the journal:', err.message);
  }
}

export const journalStart = ({
  jobId,
  agent,
  project,
  prompt,
  taskId = null,
  attempt = null,
  retryOf = null,
  cli = null,
  topic = null,
  title = null,
  model = null,
  providerId = null,
}) => {
  const where = project ?? projectIdOf(agent);
  projectOfJob.set(jobId, where);
  append(where, {
    kind: 'start',
    jobId,
    agent,
    project: project ?? null,
    prompt: typeof prompt === 'string' ? prompt.slice(0, 160) : null,
    taskId,
    attempt,
    retryOf,
    ...(cli ? { cli: String(cli) } : {}),
    ...(topic ? { topic: String(topic) } : {}),
    ...(title ? { title: String(title) } : {}),
    ...(model ? { model: String(model) } : {}),
    ...(providerId ? { providerId: String(providerId) } : {}),
  });
};

export const journalEnd = (jobId) => {
  const where = projectOfJob.get(jobId);
  if (!where) return;
  projectOfJob.delete(jobId);
  append(where, { kind: 'end', jobId });
};

const interrupted = {};
let loaded = false;

export function initJournal() {
  for (const key of Object.keys(interrupted)) delete interrupted[key];
  for (const project of workspaceIdsOnDisk()) {
    try {
      Object.assign(interrupted, JSON.parse(readFileSync(interruptedFileOf(project), 'utf8')) ?? {});
    } catch {
    }
  }
  loaded = true;
}

function ensureLoaded() {
  if (!loaded) initJournal();
}

function saveInterrupted(project) {
  try {
    const mine = Object.fromEntries(Object.entries(interrupted).filter(([agent]) => projectIdOf(agent) === project));
    atomicWriteJson(interruptedFileOf(project), mine);
  } catch (err) {
    log('could not save interrupted tasks:', err.message);
  }
}

export const interruptedOf = (agent) => {
  ensureLoaded();
  return interrupted[agent] ?? null;
};

export function clearInterrupted(agent) {
  ensureLoaded();
  if (!interrupted[agent]) return;
  delete interrupted[agent];
  saveInterrupted(projectIdOf(agent));
}

export function forgetProject(project) {
  ensureLoaded();
  for (const agent of Object.keys(interrupted)) if (projectIdOf(agent) === project) delete interrupted[agent];
  for (const [jobId, p] of projectOfJob) if (p === project) projectOfJob.delete(jobId);
}

export function reconcileJournal() {
  ensureLoaded();
  const lost = [];
  for (const project of workspaceIdsOnDisk()) {
    const open = new Map();
    try {
      for (const line of readFileSync(fileOf(project), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let r;
        try {
          r = JSON.parse(line);
        } catch {
          continue;
        }
        if (r.kind === 'start') open.set(r.jobId, r);
        else if (r.kind === 'end') open.delete(r.jobId);
      }
    } catch {
      continue;
    }
    const mine = [...open.values()].map((r) => ({
      jobId: r.jobId,
      agent: r.agent,
      project: r.project,
      prompt: r.prompt,
      startedAt: r.ts,
      taskId: r.taskId ?? null,
      attempt: r.attempt ?? null,
      retryOf: r.retryOf ?? null,
      ...(r.cli ? { cli: r.cli } : {}),
      ...(r.topic ? { topic: r.topic } : {}),
      ...(r.title ? { title: r.title } : {}),
      ...(r.model ? { model: r.model } : {}),
      ...(r.providerId ? { providerId: r.providerId } : {}),
    }));
    if (mine.length) {
      for (const j of mine) interrupted[j.agent] = j;
      // Persist interrupted receipts before truncating the journal so a mid-reconcile crash cannot drop them.
      saveInterrupted(project);
    }
    try {
      atomicWriteFile(fileOf(project), '');
    } catch (err) {
      log('could not reset the journal:', err.message);
    }
    lost.push(...mine);
  }
  return lost;
}
