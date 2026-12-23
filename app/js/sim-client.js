// Talks to the simulation worker. Runs are "latest wins": while one run is in progress, a newer
// request replaces any older one still waiting, so dragging a point never builds up a backlog.

export class SimClient {
  constructor() {
    this.worker = new Worker(new URL("./sim-worker.js", import.meta.url));
    this.nextId = 1;
    this.callbacks = new Map();
    this.busy = false;
    this.pending = null;
    this.worker.onmessage = (e) => {
      const { id, ok, result, error } = e.data;
      const cb = this.callbacks.get(id);
      this.callbacks.delete(id);
      if (cb) ok ? cb.resolve(result) : cb.reject(new Error(error));
    };
  }

  call(type, payload) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.callbacks.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, payload });
    });
  }

  init(options = {}) {
    return this.call("init", options);
  }

  setUnPaths(paths) {
    return this.call("unPaths", paths);
  }

  forecast() {
    return this.call("forecast");
  }

  // Queue a run. onResult is called with the result, or not at all if a newer request replaces it.
  run(request, onResult, onError) {
    this.pending = { request, onResult, onError };
    this.pump();
  }

  async pump() {
    if (this.busy || !this.pending) return;
    const { request, onResult, onError } = this.pending;
    this.pending = null;
    this.busy = true;
    let result, error;
    try {
      result = await this.call("run", request);
    } catch (err) {
      error = err;
    }
    this.busy = false;
    if (error) onError ? onError(error) : console.error(error);
    else if (onResult) onResult(result);
    this.pump();
  }

  get idle() {
    return !this.busy && !this.pending;
  }
}
