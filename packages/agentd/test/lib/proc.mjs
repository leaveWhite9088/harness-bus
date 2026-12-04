import { existsSync, readFileSync } from 'node:fs';

const HAS_PROC = process.platform === 'linux' && existsSync('/proc/self/stat');

// /proc/<pid>/stat is "<pid> (<comm>) <state> <ppid> ..."; comm may itself contain spaces and parentheses.
const procState = (pid) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rp = stat.lastIndexOf(')');
    return rp === -1 ? null : (stat.slice(rp + 2).trim().split(/\s+/)[0] ?? null);
  } catch {
    return null;
  }
};

// process.kill(pid, 0) also succeeds for a zombie: such a process has already exited and only
// waits for its parent (or PID 1) to reap it. Where PID 1 is not an init that reaps orphans --
// a Kubernetes pod, or `docker run` without `--init` -- a killed grandchild stays a zombie for
// good, so a kill(pid, 0) probe would call a dead process alive forever. Read the state from
// /proc on Linux and count Z (zombie) and X (dead) as gone; elsewhere fall back to kill(pid, 0).
export const isAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  let exists = true;
  try {
    process.kill(pid, 0);
  } catch (err) {
    exists = err?.code === 'EPERM';
  }
  if (!exists) return false;
  if (!HAS_PROC) return true;
  const state = procState(pid);
  // no /proc entry right after a successful probe means the process went away in between
  return state !== null && state !== 'Z' && state !== 'X' && state !== 'x';
};

export const waitGone = async (pid, timeoutMs = 1000, stepMs = 50) => {
  const until = Date.now() + timeoutMs;
  while (isAlive(pid)) {
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return true;
};
