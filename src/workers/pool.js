// Worker pool for toolpath/simulation jobs. Jobs run in job-worker.js.
// const pool = new WorkerPool(); pool.run('ping', {value: 1}, {onProgress})
//
// Starting a worker is expensive and the cost is invisible, which is a bad
// combination. Each one loads and compiles the whole engine module graph on its
// own: measured here, a *trivial* job on a cold worker takes 2.1 seconds and 5
// milliseconds on a warm one. Generating a ten-operation program therefore
// spent nineteen seconds, of which about one was arithmetic — the pool spawned
// ten workers at once and they fought each other to compile the same code.
//
// Two things follow. The pool is capped well below the core count, because past
// a handful of workers each extra one costs a full compile and buys a slice of
// a job that runs in milliseconds. And it is warmed at boot, so the compiling
// happens while the user is importing a model instead of while they are waiting
// for a toolpath.

/**
 * More than this many workers has never paid for itself: a program is five to
 * fifteen operations, most of them milliseconds of work, and each extra worker
 * is another full compile of the engine.
 */
const MAX_WORKERS = 6;

export class WorkerPool {
  constructor(size = defaultSize()) {
    this.size = size;
    this.idle = [];
    this.all = [];
    this.queue = [];
    this.active = new Map();   // id -> { resolve, reject, onProgress, worker }
    this.nextId = 1;
    this.warming = null;
  }

  spawn() {
    const worker = new Worker(new URL('./job-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => this.onMessage(worker, e.data);
    worker.onerror = (e) => this.onWorkerError(worker, e);
    // A result the page cannot deserialize raises this and not `error`, and the
    // job it belonged to would wait for an answer that has already come.
    worker.onmessageerror = () => this.onWorkerError(worker, {
      message: 'a result came back that the page could not read',
    });
    this.all.push(worker);
    return worker;
  }

  /**
   * Start the workers and make them compile their modules, now, in the
   * background. Idempotent, and safe to ignore — the returned promise is only
   * there for anything that wants to wait for a warm pool.
   */
  warm() {
    this.warming ??= Promise.all(
      Array.from({ length: this.size }, () => this.run('ping', { value: 0 })),
    ).then(() => true, () => false);
    return this.warming;
  }

  /**
   * @param signal an AbortSignal that gives this one job up — see `cancel`
   * @param onStart called when a worker takes it, which on a busy pool is not at once
   * @param onTook called with how long the job ran, in ms, once it has; the wait
   *   for a free worker is not in it
   */
  run(job, args, {
    transfer = [], onProgress = null, signal = null, onStart = null, onTook = null,
  } = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(abandoned(signal.reason)); return; }
      const task = {
        id, job, args, transfer, resolve, reject, onProgress, onStart, onTook,
      };
      signal?.addEventListener('abort', () => this.cancel(id, signal.reason), { once: true });
      const worker = this.idle.pop() ?? (this.all.length < this.size ? this.spawn() : null);
      if (worker) this.dispatch(worker, task);
      else this.queue.push(task);
    });
  }

  dispatch(worker, task) {
    this.active.set(task.id, { ...task, worker });
    try {
      worker.postMessage({ id: task.id, job: task.job, args: task.args }, task.transfer);
      task.onStart?.();
    } catch (err) {
      this.active.delete(task.id);
      task.reject(err);
      const next = this.queue.shift();
      if (next) this.dispatch(worker, next);
      else this.idle.push(worker);
    }
  }

  onMessage(worker, msg) {
    const entry = this.active.get(msg.id);
    if (!entry) return;
    if (msg.progress !== undefined) {
      entry.onProgress?.(msg.progress);
      return;
    }
    this.active.delete(msg.id);
    if (msg.took !== undefined) entry.onTook?.(msg.took);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.error));
    const next = this.queue.shift();
    if (next) this.dispatch(worker, next);
    else this.idle.push(worker);
  }

  onWorkerError(worker, e) {
    for (const [id, entry] of this.active) {
      if (entry.worker === worker) {
        entry.reject(new Error(e.message || 'worker crashed'));
        this.active.delete(id);
      }
    }
    this.discard(worker);
    // A job waiting in the queue was waiting for *this* worker to finish, and it
    // never will. Nothing else dispatches the queue until another job is run,
    // so a crash with work queued behind it left Generate on "Generating…"
    // for good. A replacement takes the next one.
    const next = this.queue.shift();
    if (next) {
      try { this.dispatch(this.spawn(), next); }
      catch (err) {
        next.reject(err);
        for (const task of this.queue.splice(0)) task.reject(err);
      }
    }
  }

  /** Put a worker out of the pool, whatever it is in the middle of. */
  discard(worker) {
    const i = this.idle.indexOf(worker);
    if (i >= 0) this.idle.splice(i, 1);
    const j = this.all.indexOf(worker);
    if (j >= 0) this.all.splice(j, 1);
    worker.terminate();
  }

  /**
   * Give up one job and leave the others running.
   *
   * For a path nobody wants any more, because the setting it was being made from
   * has been changed again. One still in the queue costs nothing to drop. One that
   * is running takes its worker with it — see cancelAll for why there is no asking
   * — and a fresh worker starts compiling at once, under the warm ones, so that
   * the next job only lands on it when the rest are busy.
   *
   * @returns whether there was such a job
   */
  cancel(id, reason) {
    const waiting = this.queue.findIndex((t) => t.id === id);
    const task = waiting >= 0 ? this.queue.splice(waiting, 1)[0] : this.active.get(id);
    if (!task) return false;
    if (waiting < 0) {
      this.active.delete(id);
      this.discard(task.worker);
      const fresh = this.spawn();
      const next = this.queue.shift();
      if (next) this.dispatch(fresh, next);
      else this.idle.unshift(fresh);
    }
    task.reject(abandoned(reason));
    return true;
  }

  /**
   * Abandon everything that is running or waiting, and start again clean.
   *
   * The only way out of a job that does not come back. A strategy is one long
   * synchronous call and never gets to hear a message sent to it, so the worker
   * is terminated outright and the next job spawns a fresh one. Every caller
   * waiting on a job gets a rejection rather than silence, which is what lets
   * Generate and Simulate finish their own bookkeeping: the spinner stops and
   * the operation says why it has no path. The rejection is marked
   * `cancelled`, so a caller can tell a Stop from a job that failed.
   */
  cancelAll(reason = 'stopped by you') {
    const waiting = [...this.active.values(), ...this.queue];
    this.active.clear();
    this.queue.length = 0;
    this.terminate();
    for (const task of waiting) task.reject(abandoned(reason));
    return waiting.length;
  }

  terminate() {
    for (const w of this.all) w.terminate();
    this.all.length = 0;
    this.idle.length = 0;
    this.warming = null;
  }
}

/** What a caller gets for a job that was given up rather than one that failed. */
function abandoned(reason) {
  const said = typeof reason === 'string' ? reason : 'no longer wanted';
  return Object.assign(new Error(said), { cancelled: true });
}

function defaultSize() {
  const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
  return Math.max(1, Math.min(MAX_WORKERS, cores - 1));
}
