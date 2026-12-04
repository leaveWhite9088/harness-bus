import { CANCEL_GRACE_MS, idleRunMs } from '../../env/index.mjs';
import { getProvider } from '../../providers/index.mjs';
import { entry, modelName, noteSession, runMetrics, saved } from '../support/index.mjs';
import { StopHealth } from './health.mjs';
import { forceStopProcess, handleProcessClose, initProcess, shutdownProcess, spawnProcess } from './process.mjs';
import { PromptQueue } from './prompt-queue.mjs';
import { RulesChannel } from './rules-channel.mjs';
import { RunTracker } from './run-tracker.mjs';
import { RunLog, refusedRun } from './runs.mjs';
import { Sessions } from './sessions.mjs';
import { AcpTransport } from './transport.mjs';
import { executeTurn, waitUntilQuiet } from './turn-runner.mjs';

export class AcpClient {
  constructor(name, spec, opts = {}) {
    this.name = name;
    this.spec = spec;
    this.type = spec.type ?? name;
    this.project = spec.project ?? null;
    this.shortId = spec.shortId ?? name;
    this.role = spec.role ?? null;
    this.onSession = spec.onSession ?? null;
    this.assertProcessLimit = opts.assertProcessLimit ?? spec.assertProcessLimit ?? (() => {});
    this.ensureProcessSlot = opts.ensureProcessSlot ?? spec.ensureProcessSlot ?? null;
    this.withStartLock = opts.withStartLock ?? spec.withStartLock ?? ((_key, fn) => fn());
    this.onCompact = null;
    this.lastActive = Date.now();
    this.stopping = false;
    this._shuttingDown = false;
    this._initializing = false;
    this._lastDriverUsageAt = 0;

    this.transport = new AcpTransport({
      name,
      onNotification: (m) => this._onNotification(m),
      onClose: (e) => this._onClose(e),
      onPermission: (p) => this.tracker.onPermission(p),
    });

    this.initPromise = null;
    this.spawnCount = 0;

    this.line = new PromptQueue({
      touch: () => (this.lastActive = Date.now()),
      switcher: {
        current: () => this.sessionId,
        use: async (id) => {
          await this._init();
          return this.sessions.attach(id);
        },
      },
    });
    this.agentInfo = null;
    this.capabilities = null;

    this.sessions = new Sessions({
      agent: this,
      request: (method, params, reqOpts) => this._request(method, params, reqOpts),
      init: () => this._init(),
      enqueue: (fn, meta) => this._enqueue(fn, meta),
      rulesMeta: () => this.rulesChannel.meta(),
    });

    this.runs = new RunLog({ name });
    this.tracker = new RunTracker({
      name,
      getRun: () => this.run,
      getContextSize: () => this.configuredContextSize(),
      onAutoCompact: (info) => this.onCompact?.(info),
    });

    this.onExit = null;
    this.health = new StopHealth();
    this.onForcedStop = null;
    this.onRunStart = null;
    this.rulesChannel = new RulesChannel({ type: this.type, name, spec });
  }

  get rules() {
    return this.rulesChannel.text;
  }

  get primed() {
    return this.rulesChannel.primed;
  }

  _inj() {
    return this.rulesChannel.injection();
  }

  _viaRules() {
    return this.rulesChannel.via();
  }

  _meta() {
    return this.rulesChannel.meta();
  }

  _withRules(text) {
    return this.rulesChannel.withRules(text, this.sessionId);
  }

  resetRulesChannel() {
    this.rulesChannel.reset();
  }

  _spawn() {
    spawnProcess(this);
  }

  get child() {
    return this.transport.child;
  }
  get stderrTail() {
    return this.transport.stderrTail;
  }
  get lastError() {
    return this.transport.lastError;
  }
  set lastError(v) {
    this.transport.lastError = v;
  }

  _onClose(ev) {
    handleProcessClose(this, ev);
  }

  _onNotification(msg) {
    if (msg.method !== 'session/update') return;
    const u = msg.params?.update;
    if (!u) return;
    if (u.sessionUpdate === 'config_option_update' && Array.isArray(u.configOptions)) this.configOptions = u.configOptions;
    this.tracker.onUpdate(u, msg.params?.sessionId ?? null);
    if ((u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') && Date.now() - this._lastDriverUsageAt >= 2000) {
      this._lastDriverUsageAt = Date.now();
      this._syncDriverUsage();
    }
  }

  _syncDriverUsage() {
    if (!this.sessionId || !this.spec.driver?.sessionUsage) return;
    const usage = this.spec.driver.sessionUsage({ sessionId: this.sessionId, env: this.spawnedEnv });
    if (!usage?.used) return;
    this.tracker.onUpdate({ sessionUpdate: 'usage_update', used: usage.used, size: usage.size ?? null }, this.sessionId);
    if (Number(usage.compactions) > 0) {
      const e = entry(this.name, this.sessionId);
      if ((e.compactions ?? 0) < usage.compactions) {
        noteSession(this.name, this.sessionId, { compactions: usage.compactions, compactedAt: e.compactedAt ?? Date.now() });
      }
    }
  }

  _write(obj) {
    this.transport.write(obj);
  }

  _request(method, params, { timeoutMs = 300_000, idleMs = null } = {}) {
    return this.transport.request(method, params, { timeoutMs, idleMs, quiet: this.tracker, forceStop: (reason) => this._forceStop(reason) });
  }

  _forceStop(reason) {
    return forceStopProcess(this, reason);
  }

  get unstable() {
    return this.health.unstable;
  }

  recover() {
    this.health.recover();
    return { agent: this.name, unstable: false };
  }

  _enqueue(task, meta) {
    return this.line.enqueue(task, meta);
  }

  get run() {
    return this.runs.run;
  }
  get jobs() {
    return this.runs.jobs;
  }
  get durationHistory() {
    return this.runs.durationHistory;
  }

  get quietMs() {
    const q = this.tracker.quiet();
    return q.waitingOnTool ? q.forMs : 0;
  }
  get openTools() {
    return this.tracker.openTools;
  }
  get lastUsage() {
    return this.tracker.lastUsage;
  }

  configuredContextSize() {
    const choice = typeof this.spec.provider === 'function' ? this.spec.provider() : this.spec.provider;
    if (!choice?.id) return null;
    try {
      const p = getProvider(choice.id);
      const model = choice.model || p.models?.[0];
      const n = model ? Number(p.contexts?.[model]) : NaN;
      return Number.isFinite(n) && n >= 1000 ? n : null;
    } catch {
      return null;
    }
  }

  get inflight() {
    return this.line.inflight;
  }
  get queuedJobs() {
    return this.line.queuedJobs;
  }
  get cancelledJobs() {
    return this.line.cancelledJobs;
  }
  get earlyCancel() {
    return this.line.earlyCancel;
  }

  get sessionId() {
    return this.sessions.sessionId;
  }
  set sessionId(v) {
    this.sessions.sessionId = v;
  }
  get cwd() {
    return this.sessions.cwd;
  }
  set cwd(v) {
    this.sessions.cwd = v;
  }
  get preferSession() {
    return this.sessions.preferSession;
  }
  set preferSession(v) {
    this.sessions.preferSession = v;
  }
  get preferModel() {
    return this.sessions.preferModel;
  }
  set preferModel(v) {
    this.sessions.preferModel = v;
  }
  get modelDirty() {
    return this.sessions.modelDirty;
  }
  set modelDirty(v) {
    this.sessions.modelDirty = v;
  }
  get configOptions() {
    return this.sessions.configOptions;
  }
  set configOptions(v) {
    this.sessions.configOptions = v;
  }
  get models() {
    return this.sessions.models;
  }
  get live() {
    return this.sessions.live;
  }

  currentModel() {
    return this.sessions.currentModel();
  }
  chooseEffort(value) {
    return this.sessions.chooseEffort(value);
  }
  get preferEffort() {
    return this.sessions.preferEffort;
  }
  set preferEffort(v) {
    this.sessions.preferEffort = v;
  }
  chooseModel(value) {
    return this.sessions.chooseModel(value);
  }
  ensureReady(cwd) {
    return this.sessions.ensureReady(cwd);
  }
  setConfigOption(configId, value, sessionId) {
    return this.sessions.setConfigOption(configId, value, sessionId);
  }
  describeModels(sessionId) {
    return this.sessions.describeModels(sessionId);
  }
  useSession(sessionId, cwd) {
    return this.sessions.useSession(sessionId, cwd);
  }
  newSession(cwd) {
    return this.sessions.newSession(cwd);
  }
  listSessions(opts) {
    return this.sessions.list(opts);
  }
  deleteSession(sessionId) {
    return this.sessions.remove(sessionId);
  }
  renameSession(sessionId, label) {
    return this.sessions.rename(sessionId, label);
  }

  serialized(fn) {
    return this._enqueue(fn);
  }

  _init() {
    return initProcess(this);
  }

  prompt(text, opts = {}) {
    return this.startPrompt(text, opts).done;
  }

  setProgressSink(fn) {
    this.tracker.sink = fn;
  }

  startPrompt(text, { timeoutMs = idleRunMs(this.preferEffort), cwd, reset, sessionId, callDepth = 1, callChain = null, meta = null, display = null } = {}) {
    const jobId = `${this.name}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const { done, ahead } = this.line.submit(
      jobId,
      display ?? text,
      () => executeTurn(this, jobId, text, { timeoutMs, cwd, reset, sessionId, callDepth, callChain, meta, display }),
      () => refusedRun(jobId, 'cancelled', 'cancelled before it started', { health: 'warn', text: 'the run was cancelled before it started', neverStarted: true }),
      { session: reset ? { kind: 'other' } : sessionId ? { kind: 'use', id: sessionId } : null },
    );
    return { jobId, done, ahead };
  }

  _untilQuiet(run, idleMs) {
    return waitUntilQuiet(this, run, idleMs);
  }

  _beginRun(jobId, opts = {}) {
    const run = this.runs.begin(jobId, {
      sessionId: this.sessionId,
      model: this.currentModel(),
      callDepth: opts.callDepth ?? 1,
      callChain: opts.callChain ?? null,
    });
    this.tracker.lastProgressAt = 0;
    return run;
  }

  _finishRun(run) {
    return this.runs.finish(run, (r) => this._metrics(r));
  }

  _metrics(run) {
    return runMetrics(this, run);
  }

  _modelName(value) {
    return modelName(this, value);
  }

  tail(jobId) {
    return this.runs.tail(jobId, (r) => this._metrics(r));
  }

  status() {
    const lastRun = [...this.jobs.values()].pop();
    const lastAttention = lastRun ? this._metrics(lastRun).attention : [];
    return {
      agent: this.name,
      type: this.type,
      label: this.spec.label,
      alive: Boolean(this.child),
      sessionId: this.sessionId,
      sessionLabel: this.sessionId ? (saved(this.name, this.sessionId)?.label ?? null) : null,
      model: this.currentModel(),
      modelName: this._modelName(this.currentModel()),
      cwd: this.cwd,
      defaultCwd: this.spec.defaultCwd ?? null,
      spawns: this.spawnCount,
      liveSessions: [...this.live],
      pid: this.child?.pid ?? null,
      agentInfo: this.agentInfo,
      lastError: this.lastError,
      unstable: this.unstable,
      forcedStops: this.health.count,
      rules: this.rules ? { via: this._viaRules(), file: this._inj().file } : null,
      lastJobId: lastRun?.jobId ?? null,
      attention: lastAttention,
      health: lastAttention.some((a) => a.severity === 'error')
        ? 'error'
        : lastAttention.some((a) => a.severity === 'warn')
          ? 'warn'
          : 'ok',
    };
  }

  cancel(jobId = null) {
    if (jobId) {
      if (this.line.cancelWaiting(jobId)) return { cancelled: true, jobId, queued: true };
      if (this.run?.jobId !== jobId) return { cancelled: false, jobId, reason: 'not running: it is over, or unknown' };
    }
    if (!this.sessionId) return { cancelled: false, reason: 'no active session' };
    this._write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } });
    const run = this.run;
    if (run) {
      run.cancelRequested = true;
      const t = setTimeout(() => {
        if (this.run === run) this._forceStop(`no answer ${CANCEL_GRACE_MS / 1000}s after the cancel`);
      }, CANCEL_GRACE_MS);
      t.unref?.();
    }
    return { cancelled: true, sessionId: this.sessionId };
  }

  promote(jobId) {
    const r = this.line.promote(jobId);
    return r.promoted ? { promoted: true, jobId, position: r.position } : { promoted: false, jobId, reason: r.reason };
  }

  waitingJobs() {
    return this.line.waiting();
  }

  clearQueue() {
    return { agent: this.name, cleared: this.line.clearWaiting() };
  }

  get busy() {
    return Boolean(this.run);
  }

  get inUse() {
    return this.busy || this.waitingJobs().length > 0;
  }

  currentSessionLabel() {
    const id = this.sessionId ?? this.preferSession;
    return id ? (saved(this.name, id)?.label ?? null) : null;
  }

  async probe({ timeoutMs = 45_000 } = {}) {
    if (this.inUse) throw new Error(`${this.name} is busy; wait for it to finish before probing`);
    const prevSession = this.sessionId ?? this.preferSession ?? null;
    const savedOnSession = this.onSession;
    this.onSession = null;
    const t0 = Date.now();
    let probeSid = null;
    try {
      probeSid = await this.newSession();
      const res = await this.startPrompt('【连通性预检】请勿调用任何工具、请勿读写任何文件，直接仅回复 OK 两个字母即可。', { timeoutMs }).done;
      return {
        ok: true,
        agent: this.name,
        type: this.type,
        ms: Date.now() - t0,
        model: res.metrics?.modelName ?? res.metrics?.model ?? this.currentModel(),
        reply: String(res.text ?? '').trim().slice(0, 80),
      };
    } catch (err) {
      return {
        ok: false,
        agent: this.name,
        type: this.type,
        ms: Date.now() - t0,
        model: this.currentModel(),
        error: err?.message ?? String(err),
      };
    } finally {
      this.onSession = savedOnSession;
      if (prevSession && prevSession !== probeSid) {
        await this.useSession(prevSession).catch(() => {});
      } else if (!prevSession) {
        this.sessionId = null;
        this.preferSession = null;
      }
      if (probeSid && probeSid !== this.sessionId) {
        try {
          this.deleteSession(probeSid);
        } catch {
        }
      }
    }
  }

  shutdown(opts) {
    return shutdownProcess(this, opts);
  }
}
