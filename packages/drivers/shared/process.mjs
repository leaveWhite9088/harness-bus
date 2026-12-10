import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

function psCommand() {
  return process.platform === 'darwin' && existsSync('/bin/ps') ? '/bin/ps' : 'ps';
}

function readPosixProcesses() {
  if (existsSync('/proc')) {
    const rows = [];
    try {
      for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
          const rp = stat.lastIndexOf(')');
          if (rp === -1) continue;
          const fields = stat.slice(rp + 2).trim().split(/\s+/);
          const pid = Number(entry), ppid = Number(fields[1]), pgid = Number(fields[2]);
          if (pid > 0 && Number.isFinite(ppid)) rows.push({ pid, ppid, pgid: Number.isFinite(pgid) ? pgid : 0 });
        } catch {}
      }
      if (rows.length > 0) return rows;
    } catch {}
  }
  try {
    const r = spawnSync(psCommand(), ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 2000 });
    if (r.status === 0 && r.stdout) {
      return r.stdout
        .split('\n')
        .map((line) => line.trim().split(/\s+/).map(Number))
        .filter(([pid, ppid]) => pid > 0 && Number.isFinite(ppid))
        .map(([pid, ppid, pgid]) => ({ pid, ppid, pgid: Number.isFinite(pgid) ? pgid : 0 }));
    }
  } catch {}
  return [];
}

function killPosixTree(pid, child) {
  const self = process.pid;
  const sig = (target, s) => { try { process.kill(target, s); } catch {} };
  sig(pid, 'SIGSTOP');
  const rows = readPosixProcesses();
  const selfPgid = rows.find((r) => r.pid === self)?.pgid ?? null;
  const targets = new Set([pid]);
  const groups = new Set();
  for (const row of rows) {
    if (row.pid === pid && row.pgid === pid && pid > 1 && pid !== self && pid !== selfPgid) groups.add(pid);
  }
  if (pid > 1 && pid !== self && pid !== selfPgid && rows.some((r) => r.pgid === pid)) groups.add(pid);
  for (const g of groups) sig(-g, 'SIGSTOP');
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (row.pid <= 1 || row.pid === self || targets.has(row.pid)) continue;
      if (targets.has(row.ppid) || (row.pgid > 1 && groups.has(row.pgid))) {
        targets.add(row.pid);
        if (row.pid === row.pgid && row.pgid !== selfPgid) groups.add(row.pgid);
        sig(row.pid, 'SIGSTOP');
        changed = true;
      }
    }
  }
  for (const g of groups) sig(-g, 'SIGKILL');
  for (const p of [...targets].reverse()) sig(p, 'SIGKILL');
  try { child?.kill?.('SIGKILL'); } catch {}
}

function psState(pid) {
  try {
    const r = spawnSync(psCommand(), ['-p', String(pid), '-o', 'state='], { encoding: 'utf8', timeout: 2000 });
    if (r.error) return undefined;
    const out = String(r.stdout ?? '').trim();
    if (!out) return r.status === 0 ? undefined : null;
    return out[0];
  } catch {
    return undefined;
  }
}

function procState(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rp = stat.lastIndexOf(')');
    return rp === -1 ? null : (stat.slice(rp + 2).trim().split(/\s+/)[0] ?? null);
  } catch {
    return null;
  }
}

// process.kill(pid, 0) also succeeds for a zombie: such a process has already exited and only
// waits for its parent (or PID 1) to reap it. Where PID 1 is not an init that reaps orphans --
// a Kubernetes pod, or `docker run` without `--init` -- a killed grandchild stays a zombie for
// good, so a kill(pid, 0) probe would call a dead process alive forever. Read the state from
// /proc on Linux and count Z (zombie) and X (dead) as gone; elsewhere fall back to kill(pid, 0).
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  let exists = true;
  try { process.kill(pid, 0); } catch (err) { exists = err?.code === 'EPERM'; }
  if (!exists) return false;
  if (process.platform === 'win32') return true;
  if (process.platform === 'linux' && existsSync('/proc/self/stat')) {
    const state = procState(pid);
    return state !== null && state !== 'Z' && state !== 'X' && state !== 'x';
  }
  const state = psState(pid);
  if (state === undefined) return true;
  return state !== null && state !== 'Z' && state !== 'X' && state !== 'x';
}

export async function waitForProcessExit(pid, timeoutMs = 1000, stepMs = 50) {
  const until = Date.now() + timeoutMs;
  while (isProcessAlive(pid)) {
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return true;
}

export function killProcessTree(child) {
  const pid = child?.pid;
  if (!pid) {
    try { child?.kill?.('SIGKILL'); } catch {}
    return;
  }
  if (process.platform === 'win32') {
    const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5_000 });
    if (res.error || res.status !== 0) {
      try { child?.kill?.('SIGKILL'); } catch {}
    }
    return;
  }
  killPosixTree(pid, child);
}
