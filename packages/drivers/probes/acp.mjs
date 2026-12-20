import { spawn } from 'node:child_process';
import { killProcessTree, spawnCommandSpec, waitForProcessExit } from '../shared/index.mjs';

const APPROVE_RE = /(?:^|[^a-z])(?:allow(?:ed|ing)?|approv(?:e|ed|al|ing)|accept(?:ed|ing)?|grant(?:ed|ing)?)(?:$|[^a-z])/i;
const REJECT_RE =
  /(?:^|[^a-z])(?:disallow(?:ed|ing)?|den(?:y|ied|ying)|reject(?:ed|ing)?|declin(?:e|ed|ing)|refus(?:e|ed|ing)|cancel(?:led|ed|ing)?|not[\s_-]+(?:allow(?:ed)?|approv(?:e|ed)|accept(?:ed)?|grant(?:ed)?))(?:$|[^a-z])/i;
const ALLOW_ALWAYS_RE = /(?:^|[^a-z])allow[\s_-]*always(?:$|[^a-z])/i;
const ALLOW_ONCE_RE = /(?:^|[^a-z])allow[\s_-]*once(?:$|[^a-z])/i;

function pickPermissionOption(options) {
  const opts = (Array.isArray(options) ? options : []).filter((o) => o && typeof o === 'object' && o.optionId != null);
  if (!opts.length) return null;
  const textOf = (o) => `${o.kind ?? ''} ${o.optionId ?? ''} ${o.name ?? ''}`;
  const isReject = (o) => REJECT_RE.test(textOf(o));
  return (
    opts.find((o) => ALLOW_ALWAYS_RE.test(textOf(o)) && !isReject(o)) ??
    opts.find((o) => ALLOW_ONCE_RE.test(textOf(o)) && !isReject(o)) ??
    opts.find((o) => APPROVE_RE.test(textOf(o)) && !isReject(o)) ??
    opts.find((o) => !isReject(o)) ??
    opts[0]
  );
}

export class AcpProcess {
  constructor(child) {
    this.child = child;
    this.pending = new Map();
    this.nextId = 1;
    this.buf = '';
    this.text = '';
    this.stderr = [];
    this.exited = false;
    this._stopped = false;
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => this._onData(c));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      this.stderr.push(...d.split('\n').map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').trim()).filter(Boolean));
      this.stderr = this.stderr.slice(-6);
    });
    child.on('close', () => {
      this.exited = true;
      this._rejectAll('the process ended');
    });
    child.on('error', (e) => {
      this.exited = true;
      const msg = `spawn error: ${e.message}`;
      this.stderr.push(msg);
      this._rejectAll(msg);
    });
  }

  static start({ cmd, args, env, cwd }) {
    const spec = spawnCommandSpec(cmd, args);
    return new AcpProcess(
      spawn(spec.cmd, spec.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        env,
        cwd,
      }),
    );
  }

  _rejectAll(message) {
    for (const p of this.pending.values()) p.resolve({ error: { message } });
    this.pending.clear();
  }

  _onData(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) !== -1) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) continue;
      if (typeof msg.method === 'string') {
        if (msg.method === 'session/update') {
          const u = msg.params?.update;
          if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.text) this.text += u.content.text;
        } else if (msg.method === 'session/request_permission' && msg.id != null) {
          const pick = pickPermissionOption(msg.params?.options);
          this._write({ jsonrpc: '2.0', id: msg.id, result: { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } } });
        } else if (msg.id != null) {
          this._write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
        }
      } else if (msg.id != null && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        p.resolve(msg);
      }
    }
  }

  _canWrite() {
    const stdin = this.child?.stdin;
    return Boolean(!this.exited && stdin && !stdin.destroyed && stdin.writable !== false && !stdin.writableEnded && typeof stdin.write === 'function');
  }

  _write(obj) {
    if (!this._canWrite()) return false;
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  request(method, params, ms = 60_000) {
    if (!this._canWrite()) {
      return Promise.resolve({ error: { message: 'the process ended' } });
    }
    return new Promise((resolve) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ error: { message: `no answer to ${method} within ${Math.round(ms / 1000)}s` } });
      }, ms);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
      if (!this._write({ jsonrpc: '2.0', id, method, params })) {
        const entry = this.pending.get(id);
        this.pending.delete(id);
        entry?.resolve({ error: { message: 'failed to write to process stdin' } });
      }
    });
  }

  async prompt(sessionId, text, ms = 240_000) {
    this.text = '';
    const r = await this.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, ms);
    return { text: this.text, stop: r.result?.stopReason ?? null, error: r.error?.message ?? null, rawResult: r.result ?? null };
  }

  async stop() {
    this._rejectAll('the process was stopped');
    if (this._stopped) return;
    this._stopped = true;
    try {
      this.child?.stdin?.end();
    } catch {
    }
    if (this.child) {
      killProcessTree(this.child);
      if (this.child.pid) {
        await waitForProcessExit(this.child.pid, 800, 40);
      }
    }
  }
}
