'use strict';

const path = require('node:path');

function createThreadSearch({
  fork = () => require('electron').utilityProcess.fork(path.join(__dirname, 'thread-search.cjs'), [], { serviceName: 'CoCode Conversation Search' }),
  idleMs = 5 * 60_000
} = {}) {
  let child = null;
  let idleTimer;
  let nextId = 0;
  const pending = new Map();

  function armIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(stop, idleMs).unref();
  }

  function release(error) {
    clearTimeout(idleTimer);
    child = null;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }

  function stop() {
    const current = child;
    release(new Error('Conversation search stopped'));
    current?.kill();
  }

  function start() {
    const current = fork();
    child = current;
    current.once('error', (type) => {
      if (child === current) release(new Error(`Conversation search failed (${type})`));
    });
    current.once('exit', (code) => {
      if (child === current) release(new Error(`Conversation search exited (${code})`));
    });
    current.on('message', ({ id, hits, error }) => {
      if (child !== current || !pending.has(id)) return;
      const request = pending.get(id);
      pending.delete(id);
      if (error) request.reject(new Error(error));
      else request.resolve(hits);
      if (!pending.size) armIdle();
    });
    return current;
  }

  /**
   * Start loading the index before the first query arrives (the search box
   * calls this when it opens). The worker stays alive for a few idle minutes so
   * follow-up searches reuse the loaded index.
   */
  function warm() {
    clearTimeout(idleTimer);
    if (child) { armIdle(); return; }
    const current = start();
    try {
      current.postMessage({ id: 'warm', warm: true });
    } catch (err) {
      release(err);
      try { current.kill(); } catch (_) {}
    }
    armIdle();
  }

  async function search(query) {
    query = String(query || '').slice(0, 200).trim();
    if (query.toLowerCase().length < 2) return [];
    clearTimeout(idleTimer);
    for (const request of pending.values()) {
      if (request.query === query) return request.promise;
    }
    const current = child || start();
    const id = ++nextId;
    const request = Promise.withResolvers();
    pending.set(id, { ...request, query });
    try {
      current.postMessage({ id, query });
    } catch (err) {
      release(err);
      current.kill();
    }
    return request.promise;
  }

  return { search, warm, stop };
}

module.exports = { createThreadSearch };
