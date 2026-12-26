'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');

/**
 * Main-thread side of the persistent turn-history writer. The worker does the
 * whole read/JSON parse/merge/stringify/write/replace cycle per file. Callers
 * only pass the new turn and any unsaved deltas, never a full transcript.
 */
class TurnWriter {
  constructor() {
    this.seq = 0;
    this.pending = new Map();
    this.byKey = new Map();
    this.worker = null;
    this.closed = false;
    this._open();
  }

  _open() {
    if (this.worker || this.closed) return this.worker;
    const worker = new Worker(path.join(__dirname, 'turn-writer-worker.cjs'));
    this.worker = worker;
    worker.on('message', (msg) => {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(Object.assign(new Error(msg.error?.message || '历史写入失败'), { code: msg.error?.code || 'WRITE_FAILED' }));
    });
    const fail = (err) => {
      if (this.worker === worker) this.worker = null;
      if (!this.pending.size) return;
      const error = Object.assign(new Error(err?.message || '后台历史写入线程已退出'), { code: err?.code || 'WRITER_EXITED' });
      for (const entry of [...this.pending.values()]) entry.reject(error);
    };
    worker.on('error', fail);
    worker.on('exit', (code) => fail(new Error(`后台历史写入线程已退出（${code}）`)));
    return worker;
  }

  _call(key, payload) {
    if (this.closed) return Promise.reject(Object.assign(new Error('后台历史写入器已关闭'), { code: 'WRITER_CLOSED' }));
    const worker = this._open();
    const id = ++this.seq;
    let entry;
    const promise = new Promise((resolve, reject) => { entry = { resolve, reject }; });
    this.pending.set(id, entry);
    let set = this.byKey.get(key);
    if (!set) this.byKey.set(key, (set = new Set()));
    set.add(promise);
    const cleanup = () => {
      const list = this.byKey.get(key);
      if (list) { list.delete(promise); if (!list.size) this.byKey.delete(key); }
      this.pending.delete(id);
    };
    promise.then(cleanup, cleanup);
    worker.postMessage({ id, ...payload });
    return promise;
  }

  appendTurn({ key, file, engine, turn, pending = [], allowMissing = false }) {
    return this._call(key, { op: 'append', file, engine, turn, pending, allowMissing });
  }

  replaceTurns({ key, file, engine, turns, expectedVersion }) {
    return this._call(key, { op: 'replace', file, engine, turns, expectedVersion });
  }

  removeFile({ key, file, expectedVersion }) {
    return this._call(key, { op: 'remove', file, expectedVersion });
  }

  async waitFor(key) {
    for (;;) {
      const set = this.byKey.get(key);
      if (!set || !set.size) return;
      await Promise.allSettled([...set]);
    }
  }

  async drain() {
    for (;;) {
      if (!this.pending.size) return;
      await Promise.allSettled([...this.pending.values()].map((entry) => new Promise((resolve) => {
        const original = entry.resolve;
        const prevReject = entry.reject;
        entry.resolve = (v) => { original(v); resolve(); };
        entry.reject = (e) => { prevReject(e); resolve(); };
      })));
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.drain();
    const worker = this.worker;
    this.worker = null;
    if (worker) await worker.terminate().catch(() => {});
  }
}

module.exports = { TurnWriter };
