import { forcedStopLimit, forcedStopWindowMs } from '../../env/index.mjs';

export class StopHealth {
  constructor({ limit = forcedStopLimit(), windowMs = forcedStopWindowMs() } = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.stops = [];
  }

  _prune(now = Date.now()) {
    this.stops = this.stops.filter((t) => now - t < this.windowMs);
    return this.stops;
  }

  note(now = Date.now()) {
    this.stops = [...this.stops.filter((t) => now - t < this.windowMs), now];
    return this.stops.length;
  }

  get count() {
    return this._prune().length;
  }

  get unstable() {
    return this._prune().length >= this.limit;
  }

  recover() {
    this.stops = [];
  }

  get windowMinutes() {
    return Math.round(this.windowMs / 60_000);
  }
}
