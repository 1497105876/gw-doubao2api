'use strict';

/**
 * 并发限流：最多 maxConcurrent 个 CLI 任务同时运行，其余 FIFO 排队；
 * 队列超过 maxQueue 时立即拒绝（由 HTTP 层转成 429）。
 */

class QueueFullError extends Error {
  constructor() {
    super('服务繁忙，请稍后重试');
    this.name = 'QueueFullError';
    this.code = 'queue_full';
  }
}

class Limiter {
  constructor(maxConcurrent, maxQueue) {
    this.maxConcurrent = Math.max(1, Number(maxConcurrent) | 0 || 1);
    this.maxQueue = Math.max(0, Number(maxQueue) | 0 || 0);
    this.active = 0;
    this.queue = [];
  }

  setMaxConcurrent(n) {
    const v = Math.max(1, Math.floor(Number(n) || 0));
    this.maxConcurrent = v;
    this._pump();
  }

  acquire(signal) {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve(this._makeRelease());
    }
    if (this.queue.length >= this.maxQueue) return Promise.reject(new QueueFullError());
    return new Promise((resolve, reject) => {
      const entry = { resolve };
      this.queue.push(entry);
      if (signal) {
        const onAbort = () => {
          const i = this.queue.indexOf(entry);
          if (i < 0) return;
          this.queue.splice(i, 1);
          const err = new Error('客户端已断开');
          err.code = 'client_aborted';
          reject(err);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  _makeRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this._pump();
    };
  }

  _pump() {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift();
      this.active += 1;
      next.resolve(this._makeRelease());
    }
  }
}

module.exports = { Limiter, QueueFullError };