/** Workers running one script; each task goes to the least busy one. Messages carry {id, ok, result | error},
 *  or {id, progress, same} along the way. */
export class Pool {
  constructor(url, size, options) {
    this.size = size;
    this.workers = Array.from({length: size}, () => {
      const w = new Worker(url, options);
      w.busy = 0;
      w.onmessage = ({data}) => {
        const p = this.pending.get(data.id);
        if (data.progress !== undefined) { p.onProgress?.(data.progress, data.same); return; }
        this.pending.delete(data.id);
        w.busy--;
        if (data.ok) p.resolve(data.result);
        else p.reject(new Error(data.error.replace(/^Error: /, '')));  // the worker's stack, then ours
      };
      return w;
    });
    this.pending = new Map();
    this.next = 0;
  }

  run(msg, transfer = [], onProgress) {
    const id = this.next++, w = this.workers.reduce((a, b) => (b.busy < a.busy ? b : a));
    w.busy++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject, onProgress});
      w.postMessage({...msg, id}, transfer);
    });
  }
}
