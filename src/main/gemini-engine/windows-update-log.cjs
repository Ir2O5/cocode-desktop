'use strict';

const fs = require('node:fs/promises');

// Windows can spend more time opening the diagnostic log than delivering
// an ACP chunk. Keep only the recent event kinds, never prompt/output data.
function createWindowsUpdateLog(file) {
  const limit = 300;
  const tmp = `${file}.${process.pid}.tmp`;
  let pending = [], timer = null, writing = null;

  function record(kind) {
    if (typeof kind !== 'string' || !/^[a-zA-Z0-9_./-]{1,80}$/.test(kind)) return;
    pending.push(`${new Date().toISOString()} ${kind}`);
    if (pending.length >= limit * 2) pending = pending.slice(-limit);
    if (!timer && !writing) {
      timer = setTimeout(flush, 500);
      timer.unref();
    }
  }

  async function write(lines) {
    if (lines.length < limit) {
      const stat = await fs.stat(file).catch(() => null);
      const previous = stat && stat.size <= 65536 ? await fs.readFile(file, 'utf8') : '';
      if (previous) lines = previous.trimEnd().split('\n').slice(lines.length - limit).concat(lines);
    }
    await fs.writeFile(tmp, `${lines.join('\n')}\n`, 'utf8');
    await fs.rename(tmp, file);
  }

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (writing) return writing;
    if (!pending.length) return Promise.resolve();
    const lines = pending.slice(-limit);
    pending = [];
    writing = write(lines).catch(() => fs.unlink(tmp).catch(() => {})).then(() => {
      writing = null;
      if (pending.length) return flush();
    });
    return writing;
  }

  return { record, flush };
}

module.exports = { createWindowsUpdateLog };
