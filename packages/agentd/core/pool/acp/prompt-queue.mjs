export class PromptQueue {
  constructor({ touch = () => {} } = {}) {
    this.touch = touch;
    this.running = false;
    this.activeJobId = null;
    this.items = [];
    this.inflight = 0;
    this.queuedJobs = new Map();
  }

  markRunning(jobId) {
    if (this.activeJobId && (!jobId || this.activeJobId === jobId)) this.activeJobId = null;
  }

  _pump() {
    if (this.running) return;
    const item = this.items.shift();
    if (!item) return;
    this.running = true;
    this.activeJobId = item.jobId ?? null;
    if (item.jobId) this.queuedJobs.delete(item.jobId);
    const finish = (ok, out) => {
      this.running = false;
      this.activeJobId = null;
      item.onSettle?.();
      this.touch();
      if (ok) item.resolve(out);
      else item.reject(out);
      if (this.items.length) Promise.resolve().then(() => this._pump());
    };
    Promise.resolve()
      .then(item.run)
      .then(
        (val) => finish(true, val),
        (err) => finish(false, err),
      );
  }

  _add(item) {
    this.touch();
    const done = new Promise((resolve, reject) => {
      item.resolve = resolve;
      item.reject = reject;
    });
    this.items.push(item);
    Promise.resolve().then(() => this._pump());
    return done;
  }

  enqueue(task) {
    return this._add({ jobId: null, run: task });
  }

  submit(jobId, label, task, cancelled) {
    const ahead = this.inflight;
    this.inflight += 1;
    this.queuedJobs.set(jobId, { text: String(label).slice(0, 300), at: Date.now() });
    let settled = false;
    const onSettle = () => {
      if (settled) return;
      settled = true;
      this.inflight -= 1;
    };
    const done = this._add({ jobId, priority: false, cancelled, run: task, onSettle });
    return { done, ahead };
  }

  cancelWaiting(jobId) {
    const i = this.items.findIndex((x) => x.jobId === jobId);
    if (i < 0) return false;
    const [item] = this.items.splice(i, 1);
    this.queuedJobs.delete(jobId);
    item.onSettle?.();
    item.reject(item.cancelled());
    return true;
  }

  clearWaiting(onDrop = null) {
    if (!this.items.length) return 0;
    const removed = this.items.splice(0, this.items.length);
    let dropped = 0;
    for (const item of removed) {
      if (item.jobId) {
        this.queuedJobs.delete(item.jobId);
        dropped += 1;
        onDrop?.(item.jobId);
        item.onSettle?.();
        item.reject(item.cancelled());
      } else {
        const err = new Error('cancelled before it started');
        err.kind = 'cancelled';
        err.neverStarted = true;
        item.onSettle?.();
        item.reject(err);
      }
    }
    this.touch();
    return dropped;
  }

  promote(jobId) {
    const i = this.items.findIndex((x) => x.jobId === jobId);
    if (i < 0) return { promoted: false, reason: 'not waiting: it is running, over, or unknown' };
    const item = this.items[i];
    if (item.priority) {
      return { promoted: true, position: this.items.slice(0, i).filter((x) => x.jobId).length + 1 };
    }
    this.items.splice(i, 1);
    item.priority = true;
    let at = 0;
    while (at < this.items.length && this.items[at].priority) at += 1;
    this.items.splice(at, 0, item);
    return { promoted: true, position: this.items.slice(0, at).filter((x) => x.jobId).length + 1 };
  }

  waiting() {
    return this.items.filter((x) => x.jobId).map((x) => ({ jobId: x.jobId, ...this.queuedJobs.get(x.jobId), priority: Boolean(x.priority) })).map(({ jobId, text, at, priority }) => ({ jobId, text, at, priority }));
  }
}
