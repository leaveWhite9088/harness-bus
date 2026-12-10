import { spawn } from 'node:child_process';
import { killTree } from '../base/index.mjs';

const MAX_TAIL_CHARS = 2_000;

function hookSpawnSpec(command) {
  if (Array.isArray(command)) {
    const [cmd, ...args] = command.map((x) => String(x));
    return { cmd, args };
  }
  const text = String(command ?? '').trim();
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return { cmd: comspec, args: ['/d', '/s', '/c', text] };
  }
  return { cmd: '/bin/sh', args: ['-c', text] };
}

export function runIsolationHook(command, { cwd, env = {}, timeoutMs = 120_000, label = 'hook' } = {}) {
  if (!command || (Array.isArray(command) && command.length === 0)) {
    return Promise.resolve({ ok: true, skipped: true, code: 0, output: '' });
  }
  const spec = hookSpawnSpec(command);
  const t0 = Date.now();
  return new Promise((resolvePromise) => {
    let stdoutTail = '';
    let stderrTail = '';
    let timedOut = false;
    let settled = false;

    let child;
    try {
      child = spawn(spec.cmd, spec.args, {
        cwd,
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolvePromise({
        ok: false,
        skipped: false,
        code: 1,
        timedOut: false,
        ms: Date.now() - t0,
        output: `${label} spawn failed: ${err?.message ?? String(err)}`,
      });
      return;
    }

    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        killTree(child);
      } catch {
      }
    }, Math.max(1_000, timeoutMs));
    timer.unref?.();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdoutTail = (stdoutTail + chunk).slice(-MAX_TAIL_CHARS);
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-MAX_TAIL_CHARS);
    });

    child.on('error', (err) => {
      done({
        ok: false,
        skipped: false,
        code: 1,
        timedOut,
        ms: Date.now() - t0,
        output: `${label} error: ${err?.message ?? String(err)}`.slice(-MAX_TAIL_CHARS),
      });
    });

    child.on('close', (code, signal) => {
      const combined = [stderrTail.trim(), stdoutTail.trim()].filter(Boolean).join('\n').slice(-MAX_TAIL_CHARS);
      if (timedOut) {
        done({
          ok: false,
          skipped: false,
          code: code ?? 124,
          timedOut: true,
          ms: Date.now() - t0,
          output: `${label} 钩子执行超时 (${Math.round(timeoutMs / 1000)}s)${combined ? `: ${combined}` : ''}`,
        });
        return;
      }
      const ok = code === 0 && !signal;
      done({
        ok,
        skipped: false,
        code: code ?? (signal ? 1 : 0),
        timedOut: false,
        ms: Date.now() - t0,
        output: combined,
      });
    });
  });
}
