'use strict';

const path = require('node:path');

function createThreadSearch({
  fork = () => require('electron').utilityProcess.fork(path.join(__dirname, 'thread-search.cjs'), [], { serviceName: 'CoCode Conversation Search' }),
  idleMs = 60_000
} = {}) {
  let child = null;
  let idleTimer;
  let nextId = 0;
  const pending = new Map();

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
      if (!pending.size) idleTimer = setTimeout(stop, idleMs).unref();
    });
    return current;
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

  return { search, stop };
}

module.exports = { createThreadSearch };
