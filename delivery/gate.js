/** Counting semaphore with a bounded wait. acquire() resolves to a release function, or null if no slot freed up in time. */
export class Gate {
  constructor(max) { this.max = max; this.active = 0; this.waiters = []; }
  get queued() { return this.waiters.length; }
  acquire(waitMs, signal) {
    if (signal?.aborted) return Promise.resolve(null);
    if (this.active < this.max) { this.active++; return Promise.resolve(this.#releaser()); }
    if (this.waiters.length >= this.max * 4) return Promise.resolve(null);
    return new Promise((resolve) => {
      const finish = (value) => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); resolve(value); };
      const waiter = () => finish(this.#releaser());
      const cancel = () => { const i = this.waiters.indexOf(waiter); if (i >= 0) this.waiters.splice(i, 1); finish(null); };
      const timer = setTimeout(cancel, waitMs);
      signal?.addEventListener("abort", cancel, { once: true });
      this.waiters.push(waiter);
    });
  }
  #releaser() {
    let done = false;
    return () => { if (done) return; done = true; const next = this.waiters.shift(); if (next) next(); else this.active--; };
  }
}
