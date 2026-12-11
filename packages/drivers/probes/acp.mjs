import { spawn } from 'node:child_process';
import { killProcessTree, spawnCommandSpec, waitForProcessExit } from '../shared/index.mjs';

export class AcpProcess {
  constructor(child) {
    this.child = child;
    this.pending = new Map();
    this.nextId = 1;
    this.buf = '';
    this.text = '';
    this.stderr = [];
    this.exited = false;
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
      for (const p of this.pending.values()) p.resolve({ error: { message: 'the process ended' } });
      this.pending.clear();
    });
    child.on('error', (e) => {
      this.exited = true;
      const msg = `spawn error: ${e.message}`;
      this.stderr.push(msg);
      for (const p of this.pending.values()) p.resolve({ error: { message: msg } });
      this.pending.clear();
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
          const opts = (Array.isArray(msg.params?.options) ? msg.params.options : []).filter((o) => o && typeof o === 'object');
          const pick = opts.find((o) => /allow/i.test(`${o.kind ?? ''} ${o.optionId ?? ''}`)) ?? opts[0];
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

  _write(obj) {
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
    } catch {
    }
  }

  request(method, params, ms = 60_000) {
    if (this.exited) {
      return Promise.resolve({ error: { message: 'the process ended' } });
    }
    return new Promise((resolve) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ error: { message: `no answer to ${method} within ${Math.round(ms / 1000)}s` } });
      }, ms);
      this.pending.set(id, {
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
      this._write({ jsonrpc: '2.0', id, method, params });
    });
  }

  async prompt(sessionId, text, ms = 240_000) {
    this.text = '';
    const r = await this.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, ms);
    return { text: this.text, stop: r.result?.stopReason ?? null, error: r.error?.message ?? null };
  }

  async stop() {
    if (this.exited) return;
    try {
      this.child.stdin.end();
    } catch {
    }
    killProcessTree(this.child);
    if (this.child.pid) {
      await waitForProcessExit(this.child.pid, 800, 40);
    }
  }
}
