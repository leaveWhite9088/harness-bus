import { CONFIG, acpMcpServers, effortOf, flattenOptions, isEffortOption, log, normPath } from '../../env/index.mjs';
import { entry, noteSession, saveStore, saved, savedAll } from '../support/index.mjs';

const DEFAULT_MODEL_RETRY_DELAYS_MS = [500, 1500, 3000];

function resolveModelRetryDelays(override) {
  if (Array.isArray(override)) return override.map((n) => Math.max(0, Number(n) || 0));
  const raw = process.env.AGENTD_MODEL_RETRY_DELAYS_MS;
  if (raw !== undefined) {
    if (!raw.trim()) return [];
    return raw
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 0);
  }
  return DEFAULT_MODEL_RETRY_DELAYS_MS;
}

export class Sessions {
  constructor({ agent, request, init, enqueue, rulesMeta, modelRetryDelaysMs }) {
    this.agent = agent;
    this.request = request;
    this.init = init;
    this.enqueue = enqueue;
    this.rulesMeta = rulesMeta;
    this.modelRetryDelaysMs = resolveModelRetryDelays(modelRetryDelaysMs);
    this.mcpServers = () => acpMcpServers(agent.spec);
    const spec = agent.spec;
    this.sessionId = null;
    this.cwd = spec.defaultCwd;
    this.preferSession = spec.sessionId ?? null;
    this.preferModel = spec.model ?? CONFIG?.defaultModels?.[spec.type ?? agent.name] ?? null;
    this.preferEffort = spec.effort ?? null;
    this.models = null;
    this.live = new Set();
    this.sessionConfig = new Map();
    this.configOptions = [];
  }

  forgetProcess() {
    this.sessionId = null;
    this.live.clear();
  }

  captureConfig(result) {
    const opts = result?.configOptions;
    if (Array.isArray(opts)) {
      this.configOptions = opts;
      if (this.sessionId) this.sessionConfig.set(this.sessionId, opts);
    }
  }

  currentModel() {
    if (!this.sessionId) return null;
    return this.configOptions?.find((o) => o.id === 'model')?.currentValue ?? null;
  }

  _modelSwitchError(want, detail) {
    const actual = this.currentModel() ?? '(unknown)';
    const err = new Error(
      `[${this.agent.name}] failed to switch model to "${want}" (active model is "${actual}")${detail ? `: ${detail}` : ''}`,
    );
    err.code = 'MODEL_SWITCH_FAILED';
    err.expectedModel = want;
    err.actualModel = this.currentModel();
    return err;
  }

  async _refreshSession() {
    if (!this.sessionId) return;
    try {
      const res = await this.request('session/resume', {
        sessionId: this.sessionId,
        cwd: this.cwd,
        mcpServers: this.mcpServers(),
        ...this.rulesMeta(),
      });
      this.models = res?.models ?? this.models;
      this.captureConfig(res);
    } catch (err) {
      log(`[${this.agent.name}] could not refresh session ${this.sessionId} before model retry: ${err.message}`);
    }
  }

  async _setModelWithRetry(want, { reason = 'apply', force = false, refreshOnRetry = true } = {}) {
    if (!want || !this.sessionId) return false;
    const opt = this.configOptions?.find((o) => o.id === 'model');
    if (!force) {
      if (!opt) return false;
      if (opt.currentValue === want) return false;
    }

    const delays = this.modelRetryDelaysMs;
    const totalAttempts = 1 + delays.length;
    let lastErr = null;

    for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
      if (attempt > 0) {
        const waitMs = delays[attempt - 1];
        log(
          `[${this.agent.name}] retrying ${reason} model=${want} (${attempt + 1}/${totalAttempts}) after ${waitMs}ms: ` +
            `${lastErr?.message ?? `active model is "${this.currentModel() ?? '(unknown)'}"`}`,
        );
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
        if (refreshOnRetry) {
          await this._refreshSession();
          const refreshedOpt = this.configOptions?.find((o) => o.id === 'model');
          if (!force && refreshedOpt && refreshedOpt.currentValue === want) return true;
        }
      }
      try {
        const r = await this.request('session/set_config_option', {
          sessionId: this.sessionId,
          configId: 'model',
          value: want,
        });
        this.captureConfig(r);
        const afterOpt = this.configOptions?.find((o) => o.id === 'model');
        if (!afterOpt || afterOpt.currentValue === want) return true;
        lastErr = new Error(`CLI kept active model "${afterOpt.currentValue ?? '(unknown)'}" instead of "${want}"`);
      } catch (err) {
        lastErr = err;
      }
    }

    const fatal = this._modelSwitchError(want, lastErr?.message);
    log(fatal.message);
    throw fatal;
  }

  noteActive() {
    if (!this.sessionId || this.preferSession === this.sessionId) return;
    this.preferSession = this.sessionId;
    try {
      this.agent.onSession?.(this.sessionId);
    } catch (err) {
      log(`[${this.agent.name}] onSession failed: ${err.message}`);
    }
  }

  async applyPreferredModel() {
    if (!this.sessionId) return;
    const want = this.preferModel;
    const opt = this.configOptions?.find((o) => o.id === 'model');
    if (!want || !opt || opt.currentValue === want) return;
    const changed = await this._setModelWithRetry(want, { reason: 'apply' });
    if (!changed) return;
    log(`[${this.agent.name}] applied instance model ${want}`);
  }

  async applyPreferredEffort() {
    const want = this.preferEffort;
    const opt = this.configOptions?.find(isEffortOption);
    if (!want || !opt || opt.currentValue === want || !this.sessionId) return;
    if (!effortOf(this.configOptions)?.options.some((o) => o.value === want)) return;
    try {
      const r = await this.request('session/set_config_option', { sessionId: this.sessionId, configId: opt.id, value: want });
      this.captureConfig(r);
      log(`[${this.agent.name}] applied reasoning level ${want}`);
    } catch (err) {
      log(`[${this.agent.name}] could not apply reasoning level ${want}: ${err.message}`);
    }
  }

  async ensureReady(cwd, { skipModel = false } = {}) {
    await this.init();
    const wantCwd = cwd || this.agent.spec.defaultCwd || this.cwd;
    if (this.sessionId && wantCwd === this.cwd) {
      if (!skipModel) await this.applyPreferredModel();
      return this.sessionId;
    }

    if (!this.sessionId && this.preferSession) {
      try {
        await this.attach(this.preferSession, wantCwd, { skipModel });
        return this.sessionId;
      } catch (err) {
        if (err?.code === 'MODEL_SWITCH_FAILED') throw err;
        log(`[${this.agent.name}] could not resume ${this.preferSession}: ${err.message}; starting a new session`);
        this.preferSession = null;
      }
    }

    const t0 = Date.now();
    const servers = this.mcpServers();
    const sess = await this.request('session/new', { cwd: wantCwd, mcpServers: servers, ...this.rulesMeta() });
    if (servers.length && this.agent.child) await new Promise((r) => setTimeout(r, 300));
    this.sessionId = sess?.sessionId;
    this.cwd = wantCwd;
    if (this.sessionId) this.live.add(this.sessionId);
    this.captureConfig(sess);
    noteSession(this.agent.name, this.sessionId, { cwd: wantCwd, updatedAt: new Date().toISOString() });
    log(`[${this.agent.name}] new session ${this.sessionId} in ${Date.now() - t0}ms`);
    if (!skipModel) await this.applyPreferredModel();
    await this.applyPreferredEffort();
    this.noteActive();
    return this.sessionId;
  }

  async attach(sessionId, cwd, { skipModel = false } = {}) {
    const res = await this.attachRaw(sessionId, cwd);
    if (!skipModel) await this.applyPreferredModel();
    await this.applyPreferredEffort();
    this.noteActive();
    return res;
  }

  async attachRaw(sessionId, cwd) {
    const wantCwd = cwd || saved(this.agent.name, sessionId)?.cwd || this.cwd;

    if (this.live.has(sessionId)) {
      this.sessionId = sessionId;
      this.cwd = wantCwd;
      if (this.sessionConfig.has(sessionId)) this.configOptions = this.sessionConfig.get(sessionId);
      return { sessionId, cwd: wantCwd, resumed: false, live: true };
    }

    let resumed = true;
    try {
      const res = await this.request('session/resume', { sessionId, cwd: wantCwd, mcpServers: this.mcpServers(), ...this.rulesMeta() });
      this.sessionId = res?.sessionId ?? sessionId;
      this.cwd = wantCwd;
      this.models = res?.models ?? this.models;
      this.live.add(this.sessionId);
      this.captureConfig(res);
      noteSession(this.agent.name, this.sessionId, { cwd: wantCwd, updatedAt: new Date().toISOString() });
    } catch (err) {
      if (!/already active/i.test(err.message)) throw err;
      resumed = false;
      this.sessionId = sessionId;
      this.cwd = wantCwd;
      this.live.add(sessionId);
      if (this.sessionConfig.has(sessionId)) this.configOptions = this.sessionConfig.get(sessionId);
    }
    return { sessionId: this.sessionId, cwd: wantCwd, resumed, live: true };
  }

  async setConfigOption(configId, value, sessionId) {
    return this.enqueue(async () => {
      await this.init();
      const skipModel = configId === 'model';
      if (sessionId && sessionId !== this.sessionId) await this.attach(sessionId, undefined, { skipModel });
      else if (!this.sessionId) await this.ensureReady(undefined, { skipModel });

      if (configId === 'model') {
        await this._setModelWithRetry(value, { reason: 'set', force: true });
      } else {
        const r = await this.request('session/set_config_option', {
          sessionId: this.sessionId,
          configId,
          value,
        });
        this.captureConfig(r);
      }

      return { sessionId: this.sessionId, configOptions: this.configOptions };
    });
  }

  async describeModels(sessionId) {
    if (this.agent.busy && this.sessionId && this.configOptions && (!sessionId || sessionId === this.sessionId)) {
      return { sessionId: this.sessionId, configOptions: this.configOptions.map((opt) => ({ ...opt, options: flattenOptions(opt.options) })) };
    }
    return this.enqueue(async () => {
      await this.init();
      if (sessionId && sessionId !== this.sessionId) await this.attach(sessionId);
      else await this.ensureReady();
      return {
        sessionId: this.sessionId,
        configOptions: this.configOptions.map((opt) => ({
          ...opt,
          options: flattenOptions(opt.options),
        })),
      };
    });
  }

  async useSession(sessionId, cwd) {
    return this.enqueue(async () => {
      await this.init();
      return this.attach(sessionId, cwd);
    });
  }

  async newSession(cwd) {
    return this.enqueue(async () => {
      await this.init();
      this.sessionId = null;
      this.preferSession = null; // an explicit "new" must not fall back to the remembered session
      return this.ensureReady(cwd);
    });
  }

  async list({ remote: askCli = false } = {}) {
    let remote = [];
    let remoteError = null;
    if (askCli) {
      await this.init();
      try {
        const res = await this.request('session/list', {}, { timeoutMs: this.agent.busy ? 5_000 : 60_000 });
        remote = res?.sessions ?? (Array.isArray(res) ? res : []);
      } catch (err) {
        remoteError = err.message;
      }
    }

    const local = savedAll(this.agent.name);
    const byId = new Map();

    const hidden = (id) => Boolean(local[id]?.hidden);
    for (const s of remote) {
      if (hidden(s.sessionId)) continue;
      if (s.cwd && normPath(s.cwd) !== normPath(this.agent.spec.defaultCwd)) continue;
      byId.set(s.sessionId, {
        sessionId: s.sessionId,
        cwd: s.cwd ?? local[s.sessionId]?.cwd ?? null,
        title: s.title ?? null,
        updatedAt: s.updatedAt ?? local[s.sessionId]?.updatedAt ?? null,
        label: local[s.sessionId]?.label ?? null,
        source: 'agent',
      });
    }
    for (const [id, meta] of Object.entries(local)) {
      if (byId.has(id) || meta.hidden) continue;
      byId.set(id, {
        sessionId: id,
        cwd: meta.cwd ?? null,
        title: null,
        updatedAt: meta.updatedAt ?? null,
        label: meta.label ?? null,
        source: 'local',
      });
    }
    for (const id of this.live) {
      if (byId.has(id) || hidden(id)) continue;
      byId.set(id, {
        sessionId: id,
        cwd: local[id]?.cwd ?? this.cwd,
        title: null,
        updatedAt: local[id]?.updatedAt ?? null,
        label: local[id]?.label ?? null,
        source: 'live',
      });
    }
    if (this.sessionId && !byId.has(this.sessionId)) {
      byId.set(this.sessionId, {
        sessionId: this.sessionId,
        cwd: this.cwd,
        title: null,
        updatedAt: local[this.sessionId]?.updatedAt ?? null,
        label: local[this.sessionId]?.label ?? null,
        source: 'local',
      });
    }

    const rows = [...byId.values()].map((r) => ({ ...r, active: r.sessionId === this.sessionId }));
    rows.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
    return { sessions: rows, remoteError };
  }

  remove(sessionId) {
    if (!sessionId) throw new Error('sessionId is required');
    if (sessionId === this.sessionId) throw new Error('cannot delete the active session; switch to another first');
    const e = entry(this.agent.name, sessionId);
    e.hidden = true;
    delete e.label;
    this.live.delete(sessionId);
    saveStore(this.agent.name);
    return { sessionId, deleted: true };
  }

  rename(sessionId, label) {
    const id = sessionId || this.sessionId;
    if (!id) throw new Error('no active session to rename');
    const e = entry(this.agent.name, id);
    if (label === null || label === '') delete e.label;
    else e.label = label;
    if (!e.cwd) e.cwd = this.cwd;
    saveStore(this.agent.name);
    return { sessionId: id, label: e.label ?? null };
  }
}
