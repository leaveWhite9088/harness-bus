import { injectionFor } from '../support/index.mjs';

export class RulesChannel {
  constructor({ type, name, spec }) {
    this.type = type;
    this.name = name;
    this.spec = spec;
    this._injection = null;
    this.primed = new Set();
  }

  get text() {
    const p = this.spec.systemPrompt;
    return (typeof p === 'function' ? p() : p) || null;
  }

  injection() {
    const text = this.text;
    if (!this._injection || this._injection.text !== text) this._injection = { ...injectionFor(this.type, text, this.name), text };
    return this._injection;
  }

  via() {
    const i = this.injection();
    return i.prefix ? 'first message' : i.args.length ? i.args[0] : Object.keys(i.env)[0] ?? (i.meta ? `_meta.${Object.keys(i.meta)[0]}` : null);
  }

  meta() {
    const meta = this.injection().meta;
    return meta ? { _meta: meta } : {};
  }

  reset() {
    this.primed.clear();
    this._injection = null;
  }

  withRules(text, sessionId) {
    if (!this.injection().prefix || !sessionId || this.primed.has(sessionId)) return text;
    this.primed.add(sessionId);
    return `${this.text.trim()}\n\n---\n\n${text}`;
  }

  unprime(sessionId) {
    if (sessionId) this.primed.delete(sessionId);
  }
}
