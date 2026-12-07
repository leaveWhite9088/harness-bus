import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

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
          const pid = Number(entry);
          const ppid = Number(fields[1]);
          const pgid = Number(fields[2]);
          if (pid > 0 && Number.isFinite(ppid)) rows.push({ pid, ppid, pgid });
        } catch {
        }
      }
      if (rows.length > 0) return rows;
    } catch {
    }
  }
  try {
    const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 2000 });
    if (r.status === 0 && r.stdout) {
      return r.stdout
        .split('\n')
        .map((line) => line.trim().split(/\s+/).map(Number))
        .filter(([pid, ppid]) => pid > 0 && Number.isFinite(ppid))
        .map(([pid, ppid, pgid]) => ({ pid, ppid, pgid }));
    }
  } catch {
  }
  return [];
}

function killPosixTree(pid, child) {
  const self = process.pid;
  try {
    process.kill(pid, 'SIGSTOP');
  } catch {
  }
  const rows = readPosixProcesses();
  const targets = new Set([pid]);
  const groups = new Set();
  for (const row of rows) {
    if (row.pid === pid && row.pgid === pid && pid > 1 && pid !== self) groups.add(pid);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (row.pid <= 1 || row.pid === self || targets.has(row.pid)) continue;
      if (targets.has(row.ppid) || (row.pgid > 1 && groups.has(row.pgid))) {
        targets.add(row.pid);
        if (row.pid === row.pgid) groups.add(row.pgid);
        try {
          process.kill(row.pid, 'SIGSTOP');
        } catch {
        }
        changed = true;
      }
    }
  }
  for (const g of groups) {
    try {
      process.kill(-g, 'SIGKILL');
    } catch {
    }
  }
  for (const p of [...targets].reverse()) {
    try {
      process.kill(p, 'SIGKILL');
    } catch {
    }
  }
  try {
    child?.kill?.('SIGKILL');
  } catch {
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

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  let exists = true;
  try {
    process.kill(pid, 0);
  } catch (err) {
    exists = err?.code === 'EPERM';
  }
  if (!exists) return false;
  if (!(process.platform === 'linux' && existsSync('/proc/self/stat'))) return true;
  const state = procState(pid);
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
    try {
      child?.kill?.('SIGKILL');
    } catch {
    }
    return;
  }
  if (process.platform === 'win32') {
    const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5_000,
    });
    if (res.error || res.status !== 0) {
      try {
        child?.kill?.('SIGKILL');
      } catch {
      }
    }
    return;
  }
  killPosixTree(pid, child);
}
