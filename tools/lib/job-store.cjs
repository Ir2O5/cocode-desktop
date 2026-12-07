'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Cross-process bakery lock. A writer publishes an empty ticket before choosing
// its number, so simultaneous arrivals cannot both enter. A crashed writer
// leaves only its own unique ticket; nobody ever has to break a live lock.
function updateJobs(file, change) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const name = `.job-writer-${process.pid}-${randomUUID()}`;
  const slot = path.join(dir, name);
  const fd = fs.openSync(slot, 'wx', 0o600);
  const peers = () => {
    const found = [];
    for (const other of fs.readdirSync(dir)) {
      const match = /^\.job-writer-(\d+)-[\da-f-]+$/.exec(other);
      if (!match || other === name) continue;
      const peer = path.join(dir, other);
      try {
        process.kill(Number(match[1]), 0);
      } catch (err) {
        if (err.code === 'ESRCH') {
          try { fs.unlinkSync(peer); } catch (e) { if (e.code !== 'ENOENT') throw e; }
          continue;
        }
        if (err.code !== 'EPERM') throw err;
      }
      try { found.push([other, Number(fs.readFileSync(peer, 'utf8'))]); }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    return found;
  };
  try {
    const n = Math.max(0, ...peers().map(([, t]) => t)) + 1;
    fs.writeSync(fd, String(n));
    const deadline = Date.now() + 3000;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    while (peers().some(([p, t]) => !t || t < n || (t === n && p < name))) {
      if (Date.now() >= deadline) throw new Error('Timed out updating the background job registry');
      Atomics.wait(pause, 0, 0, 5);
    }
    let jobs;
    try { jobs = JSON.parse(fs.readFileSync(file, 'utf8')).jobs; }
    catch (err) { if (err.code !== 'ENOENT') throw err; jobs = []; }
    if (!Array.isArray(jobs)) throw new Error('Invalid background job registry');
    const result = change(jobs);
    if (result !== null) {
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, jobs }, null, 2), { flag: 'wx', mode: 0o600 });
        fs.renameSync(tmp, file);
      } finally { try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
    }
    return result;
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(slot);
  }
}

module.exports = { updateJobs };
