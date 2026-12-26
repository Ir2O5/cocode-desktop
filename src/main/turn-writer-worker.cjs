'use strict';

const { parentPort } = require('node:worker_threads');
const fsp = require('node:fs').promises;
const path = require('node:path');

const queues = new Map();
const versionOf = (st) => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
const failure = (message, code) => Object.assign(new Error(message), { code });
const count = (n) => (Number.isFinite(n) && n > 0 ? n : 0);

function unique(turns) {
  const out = [];
  const pos = new Map();
  for (const turn of turns || []) {
    if (!turn) continue;
    const id = typeof turn.id === 'string' && turn.id ? turn.id : '';
    if (id && pos.has(id)) { out[pos.get(id)] = turn; continue; }
    if (id) pos.set(id, out.length);
    out.push(turn);
  }
  return out;
}

function addGeminiUsage(sum, usage) {
  if (!usage) return sum;
  const input = count(usage.input);
  const output = count(usage.output);
  const thought = count(usage.thought);
  if (!(input || output || thought)) return sum;
  const cacheReported = usage.cacheReported === true || usage.cacheReported === false
    ? usage.cacheReported
    : (sum?.cacheReported === true || sum?.cacheReported === false ? sum.cacheReported : null);
  return {
    totalTokens: (sum?.totalTokens || 0) + input + output + thought,
    inputTokens: (sum?.inputTokens || 0) + input,
    cachedInputTokens: (sum?.cachedInputTokens || 0) + Math.min(input, count(usage.cacheRead)),
    cacheReported
  };
}

function summarize(engine, turns) {
  if (engine === 'gemini') {
    let usage = null, lastContext = 0;
    for (const turn of turns) {
      usage = addGeminiUsage(usage, turn?.usage);
      if (turn?.usage?.lastContext > 0) lastContext = turn.usage.lastContext;
    }
    return { usage, lastContext };
  }
  let last = null;
  for (let i = turns.length - 1; i >= 0; i--) if (turns[i]?.usage) { last = turns[i].usage; break; }
  return { usage: last, lastContext: last?.lastContext || 0 };
}

async function versionOfFile(file) {
  try { return versionOf(await fsp.stat(file, { bigint: true })); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

async function readTurns(file, allowMissing) {
  let raw;
  try { raw = await fsp.readFile(file, 'utf8'); }
  catch (err) {
    if (err.code === 'ENOENT') {
      if (!allowMissing) throw failure('历史文件不存在，拒绝覆盖', 'HISTORY_MISSING');
      return [];
    }
    throw err;
  }
  let data;
  try { data = JSON.parse(raw); }
  catch (err) { throw failure(`历史记录损坏：${err.message}`, 'HISTORY_CORRUPT'); }
  if (!Array.isArray(data)) throw failure('历史记录根节点不是数组', 'HISTORY_FORMAT');
  return data;
}

async function writeAtomic(file, text, id) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${id}.tmp`;
  try {
    await fsp.writeFile(tmp, text, 'utf8');
    await fsp.rename(tmp, file);
  } catch (err) {
    try { await fsp.unlink(tmp); } catch (_) {}
    throw err;
  }
}

async function handle(msg) {
  if (msg.op === 'append') {
    const disk = await readTurns(msg.file, msg.allowMissing);
    const merged = unique(disk.concat(msg.pending || [], msg.turn ? [msg.turn] : []));
    const changed = merged.length !== disk.length;
    if (changed) await writeAtomic(msg.file, JSON.stringify(merged), msg.id);
    const st = await fsp.stat(msg.file);
    return {
      written: changed, duplicate: !changed, count: merged.length, bytes: st.size,
      version: await versionOfFile(msg.file), ...summarize(msg.engine, merged)
    };
  }
  if (msg.op === 'replace') {
    const current = await versionOfFile(msg.file);
    if (msg.expectedVersion !== undefined && msg.expectedVersion !== current) throw failure('历史版本已变化', 'VERSION_CONFLICT');
    const merged = unique(msg.turns || []);
    const text = JSON.stringify(merged);
    await writeAtomic(msg.file, text, msg.id);
    return { count: merged.length, bytes: Buffer.byteLength(text), version: await versionOfFile(msg.file), ...summarize(msg.engine, merged) };
  }
  if (msg.op === 'remove') {
    const current = await versionOfFile(msg.file);
    if (msg.expectedVersion !== undefined && msg.expectedVersion !== current) throw failure('历史版本已变化', 'VERSION_CONFLICT');
    await fsp.rm(msg.file, { force: true });
    return { removed: current !== null };
  }
  throw failure('未知的存储操作', 'EUNKNOWN');
}

function enqueue(key, task) {
  const next = (queues.get(key) || Promise.resolve()).catch(() => {}).then(task);
  queues.set(key, next);
  next.finally(() => { if (queues.get(key) === next) queues.delete(key); });
}

parentPort.on('message', (msg) => {
  enqueue(msg.file || '*', async () => {
    try { parentPort.postMessage({ id: msg.id, ok: true, result: await handle(msg) }); }
    catch (err) {
      parentPort.postMessage({ id: msg.id, ok: false, error: { code: err.code || err.name || 'WRITE_FAILED', message: err.message } });
    }
  });
});
