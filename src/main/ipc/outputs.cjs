'use strict';

const path = require('path');

function registerOutputIpc({ handle, projectRoots, outputs }) {
  const controllers = new Map();

  handle('outputs:scan', async (cwd, sinceMs, opts) => {
    if (typeof cwd !== 'string') return { items: [], complete: true };
    const roots = projectRoots().map((root) => path.resolve(root));
    const inWorkspace = (file) => roots.includes(path.resolve(file)) || outputs.isInside(file, roots);
    if (!inWorkspace(cwd)) return { items: [], complete: true };

    const include = [];
    if (Array.isArray(opts?.include)) {
      for (const file of opts.include) {
        if (typeof file === 'string' && path.isAbsolute(file) && inWorkspace(file)) include.push(file);
        if (include.length === 500) break;
      }
    }

    const threadId = typeof opts?.threadId === 'string' ? opts.threadId : null;
    const turnId = typeof opts?.turnId === 'string' ? opts.turnId : '';
    const key = threadId && JSON.stringify([threadId, turnId]);
    const controller = new AbortController();
    if (key) {
      const previous = controllers.get(key);
      // Abort listeners can start another scan synchronously.
      controllers.set(key, controller);
      previous?.abort();
    }
    try {
      const items = await outputs.scanAsync(cwd, Number(sinceMs) || 0, {
        include, threadId, onlyAgent: opts?.onlyAgent !== false, signal: controller.signal
      });
      return { items, complete: items.complete !== false };
    } finally {
      if (key && controllers.get(key) === controller) controllers.delete(key);
    }
  });

  handle('outputs:load', (threadId) => outputs.load(threadId));
  handle('outputs:save', (threadId, list) => outputs.save(threadId, Array.isArray(list) ? list : []));
  handle('outputs:existing', (paths) => outputs.existingPaths(paths));
}

module.exports = { registerOutputIpc };
