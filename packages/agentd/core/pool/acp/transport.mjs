import { spawn } from 'node:child_process';
import { spawnCommandSpec } from '@harness-bus/drivers';
import { CANCEL_GRACE_MS, controlTimeoutMs, log, stuckToolMs } from '../../env/index.mjs';
import { attachLineReader, killTree } from '../../base/index.mjs';

export class AcpTransport {
  constructor({ name, onNotification, onClose, onPermission = null, permissionMode = 'auto' }) {
    this.name = name;
    this.onNotification = onNotification;
    this.onClose = onClose;
    this.onPermission = onPermission;
    this.permissionMode = permissionMode === 'reject' ? 'reject' : 'auto';
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.killed = new WeakSet();
    this.stderrTail = [];
    this.lastError = null;
  }

  spawn({ cmd, args, env }) {
    if (this.child) return;
    const spec = spawnCommandSpec(cmd, args);
    const child = spawn(spec.cmd, spec.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      detached: process.platform !== 'win32',
      env,
    });
    this.child = child;

    child.stdin.on('error', (err) => {
      log(`[${this.name}] stdin error:`, err.message);
    });

    attachLineReader(child.stdout, (line) => this._onLine(line), { active: () => this.child === child });

    child.stderr.setEncoding('utf8');
    this.stderrTail = [];
    child.stderr.on('data', (d) => {
      for (const line of d.split('\n')) {
        const plain = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
        if (plain) this.stderrTail = [...this.stderrTail, plain.slice(0, 160)].slice(-4);
        if (/ERROR|error:/.test(line)) {
          const clean = line.replace(/\x1b\[[0-9;]*m/g, '').slice(0, 200);
          this.lastError = clean;
          log(`[${this.name}] stderr:`, clean);
        }
      }
    });

    child.on('error', (err) => {
      this.lastError = err.message;
      log(`[${this.name}] child error:`, err.message);
    });

    child.on('close', (code) => {
      log(`[${this.name}] child closed (code=${code})`);
      if (this.killed.has(child)) return;
      if (this.child && this.child !== child) return this.onClose({ code, replaced: true });
      this.child = null;
      for (const { reject } of this.pending.values()) reject(new Error(`${this.name} ACP exited`));
      this.pending.clear();
      this.onClose({ code, replaced: false });
    });
  }

  write(obj) {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch (err) {
      log(`[${this.name}] write failed:`, err.message);
      return false;
    }
  }

  _onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return log(`[${this.name}] non-json:`, line.slice(0, 120));
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return log(`[${this.name}] ignored non-object json:`, line.slice(0, 120));
    }

    // Inbound requests and notifications MUST be routed before checking `this.pending`: JSON-RPC request IDs are
    // independent per direction, so an inbound `session/request_permission` (id: 0, 1, 2, 3, 4…) will eventually
    // share the numeric `id` of our in-flight `session/prompt` request!
    if (typeof msg.method === 'string') {
      if (msg.id != null) {
        if (msg.method === 'session/request_permission') {
          const opts = (Array.isArray(msg.params?.options) ? msg.params.options : []).filter(
            (o) => o && typeof o === 'object' && !Array.isArray(o) && o.optionId != null,
          );
          let picked = null;
          let outcome = 'cancelled';
          if (this.permissionMode === 'reject') {
            picked =
              opts.find((o) => /reject[_-]?always/i.test(`${o.kind ?? ''} ${o.optionId ?? ''}`)) ??
              opts.find((o) => /reject|deny|refuse|block/i.test(`${o.kind ?? ''} ${o.optionId ?? ''} ${o.name ?? ''}`)) ??
              null;
            outcome = picked ? 'rejected' : 'cancelled';
          } else {
            picked =
              opts.find((o) => /allow[_-]?always/i.test(`${o.kind ?? ''} ${o.optionId ?? ''}`)) ??
              opts.find((o) => /allow|approve|accept|grant/i.test(`${o.kind ?? ''} ${o.optionId ?? ''} ${o.name ?? ''}`)) ??
              opts.find((o) => !/reject|deny|cancel|refuse|block/i.test(`${o.kind ?? ''} ${o.optionId ?? ''} ${o.name ?? ''}`)) ??
              null;
            outcome = picked ? 'selected' : 'cancelled';
          }
          this.write({
            jsonrpc: '2.0',
            id: msg.id,
            result: { outcome: picked ? { outcome: 'selected', optionId: picked.optionId } : { outcome: 'cancelled' } },
          });
          try {
            this.onPermission?.({
              sessionId: msg.params?.sessionId ?? null,
              toolCallId: msg.params?.toolCall?.toolCallId ?? null,
              optionId: picked?.optionId ?? null,
              outcome,
            });
          } catch {}
        } else {
          this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unsupported: ${msg.method}` } });
        }
        return;
      }
      if (msg.method === '$/cancel_request') return;
      this.onNotification(msg);
      return;
    }

    if (msg.id != null && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message ?? JSON.stringify(msg.error));
        err.source = 'cli';
        err.code = msg.error.code;
        reject(err);
      } else resolve(msg.result);
    }
  }

  request(method, params, { timeoutMs = controlTimeoutMs(), idleMs = null, firstSignalMs = null, toolLimitMs = null, quiet = null, forceStop = () => false } = {}) {
    const stdin = this.child?.stdin;
    if (!this.child || !stdin || stdin.destroyed || !stdin.writable) {
      return Promise.reject(new Error(`${this.name} ACP process is not running`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const clear = () => {
        clearTimeout(timer);
        clearInterval(watch);
      };
      let timer = null;
      let watch = null;
      let expired = null;
      const fail = (message, { upstreamStall = false, hardCap = false, recoveryTimeout = false } = {}) => {
        expired = new Error(message);
        expired.kind = 'timeout';
        if (upstreamStall) expired.upstreamStall = true;
        if (hardCap) expired.hardCap = true;
        if (recoveryTimeout) expired.recoveryTimeout = true;
        clear();
        if (method === 'session/prompt' && params?.sessionId) {
          this.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: params.sessionId } });
        }
        timer = setTimeout(
          () => {
            this.pending.delete(id);
            if (upstreamStall) {
              expired.cancelIgnored = true;
              reject(expired);
              return;
            }
            if (method === 'session/prompt' && forceStop(`no answer ${CANCEL_GRACE_MS / 1000}s after the cancel`)) {
              expired.forced = true;
              expired.message += `; it did not answer the cancel, so its process was stopped (a new one starts with the next task). Check what it was working on before sending the task again`;
            }
            reject(expired);
          },
          method === 'session/prompt' ? CANCEL_GRACE_MS : 0,
        );
      };
      if (idleMs) {
        quiet?.begin();
        const started = Date.now();
        const effectiveIdleMs = idleMs;
        const effectiveFirstSignalMs = Number.isFinite(Number(firstSignalMs)) && Number(firstSignalMs) > 0 ? Number(firstSignalMs) : null;
        const effectiveToolLimit = toolLimitMs ?? stuckToolMs();
        const maxUpstreamRetries = Number(process.env.AGENTD_MAX_UPSTREAM_RETRIES ?? 3);
        const minLimit = Math.min(effectiveIdleMs, effectiveToolLimit, ...(effectiveFirstSignalMs ? [effectiveFirstSignalMs] : []));
        watch = setInterval(() => {
          const q = quiet ? quiet.quiet() : null;
          if (Date.now() - started > timeoutMs) {
            fail(`ACP ${method} timed out: still running after ${Math.round(timeoutMs / 60000)} min, cancelled`, { hardCap: true });
          } else if (
            q &&
            !q.waitingOnTool &&
            Number.isFinite(maxUpstreamRetries) &&
            maxUpstreamRetries > 0 &&
            (q.upstreamRetries ?? 0) >= maxUpstreamRetries
          ) {
            fail(
              `ACP ${method} aborted: upstream reconnected ${q.upstreamRetries} times with no progress (${q.upstreamRetryMessage || 'connection stalled'}), cancelled`,
              { upstreamStall: true },
            );
          } else if (effectiveFirstSignalMs && q && !q.hasSignal && !q.waitingOnTool && Date.now() - started > effectiveFirstSignalMs) {
            fail(
              `ACP ${method} timed out after recovery restart: no response within ${Math.round(effectiveFirstSignalMs / 1000)}s, cancelled`,
              { recoveryTimeout: true },
            );
          } else if (q && !q.waitingOnTool && q.forMs > effectiveIdleMs) {
            fail(`ACP ${method} timed out: no activity for ${Math.round(effectiveIdleMs / 1000)}s, cancelled`);
          } else if (q && q.waitingOnTool) {
            if (q.forMs > effectiveToolLimit) {
              // A tool that is open and a CLI that says nothing: usually a command that never ends (a dev server run in the foreground).
              fail(
                `ACP ${method} cancelled: a tool call has been running for ${effectiveToolLimit >= 60_000 ? `${Math.round(effectiveToolLimit / 60000)} min` : `${Math.round(effectiveToolLimit / 1000)} s`} with no sign of life (${quiet.openToolText?.() || 'unknown'}). ` +
                  `It is most likely a command that never ends (a dev server, a watcher). A process it started may still be running (check the port)`,
              );
              expired.stuckTool = true;
            }
          }
        }, Math.max(100, Math.min(5_000, minLimit / 4)));
      } else {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`ACP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.pending.set(id, {
        resolve: (v) => {
          clear();
          if (expired) reject(expired);
          else resolve(v);
        },
        reject: (e) => {
          clear();
          reject(expired ?? e);
        },
      });
      if (this.write({ jsonrpc: '2.0', id, method, params }) === false) {
        clear();
        this.pending.delete(id);
        reject(new Error(`${this.name} ACP ${method} write failed`));
      }
    });
  }

  _detach(makeError) {
    const child = this.child;
    if (!child) return null;
    this.killed.add(child);
    this.child = null;
    for (const { reject } of this.pending.values()) reject(makeError());
    this.pending.clear();
    return child;
  }

  abandon(makeError) {
    const child = this._detach(makeError);
    if (!child) return false;
    killTree(child);
    return true;
  }

  async stop() {
    const child = this._detach(() => {
      const err = new Error(`${this.name} process stopped`);
      err.stopped = true;
      err.kind = 'cancelled';
      return err;
    });
    if (!child) return;
    const closed = new Promise((resolve) => child.once('close', resolve));
    try {
      child.stdin.end();
      killTree(child);
    } catch {}
    let giveUp;
    await Promise.race([
      closed,
      new Promise((resolve) => {
        giveUp = setTimeout(resolve, 4000);
        giveUp.unref?.();
      }),
    ]);
    clearTimeout(giveUp);
  }
}
