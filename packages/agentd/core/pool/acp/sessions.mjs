import { CONFIG, effortOf, flattenOptions, isEffortOption, log } from '../../env/index.mjs';
import { noteSession, saved } from '../support/index.mjs';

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

function isDeadOrCancelled(agent, err) {
  return Boolean(
    agent?._shuttingDown ||
      agent?._disposed ||
      agent?.run?.cancelRequested ||
      err?.stopped ||
      err?.forced ||
      err?.kind === 'cancelled' ||
      err?.kind === 'timeout' ||
      /ACP exited|ACP process is not running|process stopped|timed out/i.test(err?.message ?? ''),
  );
}

export class Sessions {
  constructor({ agent, request, init, enqueue, rulesMeta, modelRetryDelaysMs }) {
    this.agent = agent;
    this.request = request;
    this.init = init;
    this.enqueue = enqueue;
    this.rulesMeta = rulesMeta;
    this.modelRetryDelaysMs = resolveModelRetryDelays(modelRetryDelaysMs);
    const spec = agent.spec;
    const initProv = typeof spec.provider === 'function' ? spec.provider() : spec.provider;
    this.sessionId = null;
    this.cwd = spec.defaultCwd;
    this.preferSession = spec.sessionId ?? null;
    this.preferModel = initProv ? null : (spec.model ?? CONFIG?.defaultModels?.[spec.type ?? agent.name] ?? null);
    this.preferEffort = spec.effort ?? null;
    this.models = null;
    this.configOptions = [];
    this.loadingSession = false;
    this.startError = null;
    this._sessionFinalizedId = null;
  }

  _resumeMethod() {
    const declared = this.agent.spec?.driver?.capabilities?.resumeMethod;
    if (declared) return declared;
    if (this.agent.capabilities && !this.agent.capabilities.sessionCapabilities?.resume && this.agent.capabilities.loadSession) {
      return 'session/load';
    }
    return 'session/resume';
  }

  async _requestResume(params) {
    const method = this._resumeMethod();
    if (method !== 'session/load') return this.request(method, params);
    this.loadingSession = true;
    try {
      return await this.request(method, params);
    } finally {
      this.loadingSession = false;
    }
  }

  forgetProcess() {
    this.sessionId = null;
    this._sessionFinalizedId = null;
  }

  captureConfig(result) {
    const opts = result?.configOptions;
    if (Array.isArray(opts)) {
      this.configOptions = opts;
    }
  }

  currentModel() {
    if (!this.sessionId) return null;
    return this.configOptions?.find((o) => o.id === 'model')?.currentValue ?? null;
  }

  currentEffort() {
    if (!this.sessionId) return null;
    return effortOf(this.configOptions)?.current ?? null;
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
      const res = await this._requestResume({
        sessionId: this.sessionId,
        cwd: this.cwd,
        mcpServers: [],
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
    if (!opt) return false;
    if (!force && opt.currentValue === want) return false;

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
        if (!this.sessionId || isDeadOrCancelled(this.agent, lastErr)) {
          throw lastErr ?? new Error(`${this.agent.name} ACP process is not running`);
        }
        if (refreshOnRetry) {
          await this._refreshSession();
          if (!this.sessionId || isDeadOrCancelled(this.agent, lastErr)) {
            throw lastErr ?? new Error(`${this.agent.name} ACP process is not running`);
          }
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
        if (!this.sessionId || isDeadOrCancelled(this.agent, err)) throw err;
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
    const offered = effortOf(this.configOptions)?.options ?? [];
    if (!offered.some((o) => o.value === want)) {
      log(
        `[${this.agent.name}] requested reasoning level "${want}" is not offered by CLI (available: ${offered.map((o) => o.value).join(', ') || 'none'}; active: "${opt.currentValue ?? 'unknown'}")`,
      );
      return;
    }
    try {
      const r = await this.request('session/set_config_option', { sessionId: this.sessionId, configId: opt.id, value: want });
      this.captureConfig(r);
      log(`[${this.agent.name}] applied reasoning level ${want}`);
    } catch (err) {
      log(`[${this.agent.name}] could not apply reasoning level ${want}: ${err.message}`);
    }
  }

  async ensureReady(cwd, opts) {
    this.startError = null;
    try {
      return await this._openSession(cwd, opts);
    } catch (err) {
      // No transcript exists yet at this point, so the thread view is the only place left to show the failure.
      if (!err?.stopped && err?.kind !== 'cancelled' && !this.agent.run?.cancelRequested) this.startError = err.message;
      throw err;
    }
  }

  async _finalizeSession() {
    if (!this.sessionId || this._sessionFinalizedId === this.sessionId) return;
    await this.applyPreferredEffort();
    this.noteActive();
    this._sessionFinalizedId = this.sessionId;
  }

  async _openSession(cwd, { skipModel = false } = {}) {
    await this.init();
    const wantCwd = cwd || (this.sessionId ? this.cwd : this.agent.spec.defaultCwd) || this.cwd;
    if (this.sessionId) {
      if (wantCwd !== this.cwd) {
        throw new Error(
          `[${this.agent.name}] active session ${this.sessionId} is bound to cwd "${this.cwd}" and cannot switch to "${wantCwd}" mid-session; use a new --topic or reset the thread while idle`,
        );
      }
      if (!skipModel) await this.applyPreferredModel();
      await this._finalizeSession();
      return this.sessionId;
    }

    if (!this.sessionId && this.preferSession) {
      try {
        await this.attach(this.preferSession, wantCwd, { skipModel });
        return this.sessionId;
      } catch (err) {
        if (this.agent.spec.driver?.capabilities?.strictResume || err?.code === 'MODEL_SWITCH_FAILED' || isDeadOrCancelled(this.agent, err)) throw err;
        log(`[${this.agent.name}] could not resume ${this.preferSession}: ${err.message}; starting a new session`);
        this.preferSession = null;
      }
    }

    const t0 = Date.now();
    const sess = await this.request('session/new', { cwd: wantCwd, mcpServers: [], ...this.rulesMeta() });
    this.sessionId = sess?.sessionId;
    this._sessionFinalizedId = null;
    this.cwd = wantCwd;
    this.captureConfig(sess);
    noteSession(this.agent.name, this.sessionId, { cwd: wantCwd, updatedAt: new Date().toISOString() });
    log(`[${this.agent.name}] new session ${this.sessionId} in ${Date.now() - t0}ms`);
    if (!skipModel) await this.applyPreferredModel();
    await this._finalizeSession();
    return this.sessionId;
  }

  async attach(sessionId, cwd, { skipModel = false } = {}) {
    const res = await this.attachRaw(sessionId, cwd);
    if (!skipModel) await this.applyPreferredModel();
    await this._finalizeSession();
    return res;
  }

  async attachRaw(sessionId, cwd) {
    const wantCwd = cwd || saved(this.agent.name, sessionId)?.cwd || this.cwd;

    if (this.sessionId === sessionId) {
      this.cwd = wantCwd;
      return { sessionId, cwd: wantCwd, resumed: false, live: true };
    }

    let resumed = true;
    const t0 = Date.now();
    try {
      const res = await this._requestResume({ sessionId, cwd: wantCwd, mcpServers: [], ...this.rulesMeta() });
      this.sessionId = res?.sessionId ?? sessionId;
      this._sessionFinalizedId = null;
      this.cwd = wantCwd;
      this.models = res?.models ?? this.models;
      this.captureConfig(res);
      noteSession(this.agent.name, this.sessionId, { cwd: wantCwd, updatedAt: new Date().toISOString() });
      log(`[${this.agent.name}] resumed session ${this.sessionId} in ${Date.now() - t0}ms`);
    } catch (err) {
      if (!/already active/i.test(err.message)) throw err;
      resumed = false;
      this.sessionId = sessionId;
      this._sessionFinalizedId = null;
      this.cwd = wantCwd;
    }
    return { sessionId: this.sessionId, cwd: wantCwd, resumed, live: true };
  }

  async describeModels({ forceModel = false } = {}) {
    if (this.agent.busy && this.sessionId && this.configOptions && !forceModel) {
      return { sessionId: this.sessionId, configOptions: this.configOptions.map((opt) => ({ ...opt, options: flattenOptions(opt.options) })) };
    }
    return this.enqueue(async () => {
      await this.init();
      await this.ensureReady();
      if (forceModel && this.preferModel) {
        await this._setModelWithRetry(this.preferModel, { reason: 'probe', force: true });
      }
      return {
        sessionId: this.sessionId,
        configOptions: this.configOptions.map((opt) => ({
          ...opt,
          options: flattenOptions(opt.options),
        })),
      };
    });
  }
}
