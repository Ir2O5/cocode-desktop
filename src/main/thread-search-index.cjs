'use strict';

/*
 * Fast store for conversation search.
 *
 * Scanning every rollout under codex_home/sessions walks gigabytes of JSONL to
 * find a few megabytes of user/assistant text. The same messages are already
 * projected into codex_home/thread_history_*.sqlite (thread_items), so this
 * module keeps a compact persistent copy of just that text plus the engine turn
 * files, and searches an in-memory index built from it:
 *
 *  - the first run imports thread_items once into cache/thread-search-index.sqlite
 *    (~20MB); later runs reuse it and catch up from updated_at_ordinal;
 *  - threads whose rollout is not fully projected yet are read from their
 *    rollout file (a handful, a few MB) instead of trusting partial items;
 *  - engine turn files are cached by mtime/size and only re-parsed when changed.
 *
 * When Codex's databases are missing or use an unknown schema the factory
 * returns null and thread-search.cjs keeps its original file scan as fallback.
 */

const fs = require('fs');
const path = require('path');

const SCHEMA = '1';
const MAX_CACHE_QUERIES = 8;
const TURN_DIRS = ['opencode', 'claude-sdk', 'gemini'];

const textOf = (content) => (Array.isArray(content)
  ? content.map((c) => (c && (c.text || '')) || '').join('')
  : String(content || ''));

const lowerOf = (text) => {
  const lower = text.toLowerCase();
  return lower === text ? text : lower;
};

function newestNumbered(dir, prefix) {
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return null; }
  const re = new RegExp(`^${prefix}_(\\d+)\\.sqlite$`);
  let best = null;
  for (const name of names) {
    const m = re.exec(name);
    if (m && (!best || Number(m[1]) > best.n)) best = { n: Number(m[1]), file: path.join(dir, name) };
  }
  return best && best.file;
}

function snippet(text, at, len) {
  const start = Math.max(0, at - 24);
  const end = Math.min(text.length, at + len + 56);
  // A sliced V8 string can retain the entire reply after its index was evicted.
  const slice = text.slice(start, end);
  const excerpt = text.length > 4096 ? Buffer.from(slice, 'utf16le').toString('utf16le') : slice;
  return `${start > 0 ? '…' : ''}${excerpt.replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`;
}

function turnFilesUnder(configDir) {
  const out = [];
  const walk = (dir) => {
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of list) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile() && entry.name.endsWith('.json')) out.push(p);
    }
  };
  for (const engine of TURN_DIRS) walk(path.join(configDir, 'engines', engine, 'turns'));
  return out;
}

const CACHE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS messages (
    item_key TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    role TEXT NOT NULL,
    text TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id);
  CREATE TABLE IF NOT EXISTS files (
    file TEXT PRIMARY KEY,
    mtime REAL NOT NULL,
    size INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    messages TEXT NOT NULL
  );
`;

/**
 * @param {{ codexHome: string, configDir: string, readRollout: Function, readTurns: Function, clean: Function }} deps
 * @returns {{ search(needle: string, limit: number): object[]|null, warm(): void, close(): void }|null}
 */
function createThreadIndexer({ codexHome, configDir, readRollout, readTurns, clean }) {
  let sqlite;
  try { sqlite = require('node:sqlite'); } catch (_) { return null; }
  const historyFile = newestNumbered(codexHome, 'thread_history');
  const stateFile = newestNumbered(codexHome, 'state');
  if (!historyFile || !stateFile) return null;

  let history;
  let state;
  let db;
  const close = () => {
    for (const conn of [db, history, state]) {
      try { if (conn) conn.close(); } catch (_) {}
    }
    db = null;
    history = null;
    state = null;
  };

  function openCache() {
    const file = path.join(configDir, 'cache', 'thread-search-index.sqlite');
    const open = (target) => {
      const conn = new sqlite.DatabaseSync(target);
      try { conn.prepare('PRAGMA journal_mode=WAL').get(); } catch (_) {}
      try { conn.exec('PRAGMA synchronous=NORMAL'); } catch (_) {}
      conn.exec(CACHE_SCHEMA_SQL);
      return conn;
    };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        return open(file);
      } catch (_) {
        for (const suffix of ['', '-wal', '-shm']) {
          try { fs.rmSync(file + suffix, { force: true }); } catch (_) {}
        }
        return open(file);
      }
    } catch (_) {
      return open(':memory:');
    }
  }

  // --- schema / statements ---------------------------------------------------

  const stmt = {};
  try {
    history = new sqlite.DatabaseSync(historyFile, { readOnly: true });
    state = new sqlite.DatabaseSync(stateFile, { readOnly: true });
    for (const conn of [history, state]) { try { conn.exec('PRAGMA busy_timeout=2000'); } catch (_) {} }
    db = openCache();
    stmt.maxOrdinal = history.prepare('SELECT max(updated_at_ordinal) AS m FROM thread_items');
    stmt.sinceOrdinal = history.prepare(`SELECT thread_id, turn_id, item_id, item_type, item_json FROM thread_items
      INDEXED BY idx_thread_items_updated_page
      WHERE updated_at_ordinal > ? AND updated_at_ordinal <= ?
        AND item_type IN ('userMessage','agentMessage')`);
    stmt.allMessages = history.prepare(`SELECT thread_id, turn_id, item_id, item_type, item_json FROM thread_items
      WHERE item_type IN ('userMessage','agentMessage')`);
    stmt.threadMessages = history.prepare(`SELECT turn_id, item_id, item_type, item_json FROM thread_items
      WHERE thread_id = ? AND item_type IN ('userMessage','agentMessage')`);
    stmt.offsets = history.prepare('SELECT thread_id, next_rollout_byte_offset FROM thread_history_projection_state');
    stmt.threads = state.prepare('SELECT id, rollout_path, source FROM threads');
    stmt.children = state.prepare('SELECT child_thread_id FROM thread_spawn_edges');
    stmt.getMeta = db.prepare('SELECT value FROM meta WHERE key = ?');
    stmt.setMeta = db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    stmt.clearMeta = db.prepare('DELETE FROM meta');
    stmt.clearMessages = db.prepare('DELETE FROM messages');
    stmt.insertMessage = db.prepare(`INSERT INTO messages(item_key, thread_id, role, text) VALUES(?, ?, ?, ?)
      ON CONFLICT(item_key) DO UPDATE SET thread_id = excluded.thread_id, role = excluded.role, text = excluded.text`);
    stmt.deleteMessage = db.prepare('DELETE FROM messages WHERE item_key = ?');
    stmt.deleteThread = db.prepare('DELETE FROM messages WHERE thread_id = ?');
    stmt.indexMessages = db.prepare('SELECT item_key, thread_id, role, text FROM messages');
    stmt.indexFiles = db.prepare('SELECT file, mtime, size, thread_id, messages FROM files');
    stmt.putFile = db.prepare(`INSERT INTO files(file, mtime, size, thread_id, messages) VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(file) DO UPDATE SET mtime = excluded.mtime, size = excluded.size, thread_id = excluded.thread_id, messages = excluded.messages`);
    stmt.deleteFile = db.prepare('DELETE FROM files WHERE file = ?');
    stmt.clearFiles = db.prepare('DELETE FROM files');
  } catch (_) {
    close();
    return null;
  }

  // --- in-memory state -------------------------------------------------------

  const entries = new Map(); // threadId -> Map(itemKey -> { role, text, lower })
  const files = new Map(); // turn file -> { mtimeMs, size, threadId, messages: [{ role, text, lower }] }
  let allowed = new Set();
  let rollout = new Map(); // threadId -> { size, mtimeMs } read from its rollout, not thread_items
  let lastOrdinal = 0;
  let loaded = false;
  let dead = false;
  let dirty = false;
  const queryCache = new Map();

  let origin = null;
  function originOf() {
    if (origin) return origin;
    let ino = '';
    try { ino = String(fs.statSync(historyFile).ino); } catch (_) {}
    origin = `${path.basename(historyFile)}|${ino}`;
    return origin;
  }

  const metaGet = (key) => {
    const row = stmt.getMeta.get(key);
    return row ? row.value : null;
  };

  function putMemory(threadId, key, role, text) {
    let map = entries.get(threadId);
    if (!text) {
      if (map) map.delete(key);
      return;
    }
    if (!map) entries.set(threadId, (map = new Map()));
    map.set(key, { role, text, lower: lowerOf(text) });
  }

  function messageText(type, json) {
    let item;
    try { item = JSON.parse(json); } catch (_) { return ''; }
    if (!item) return '';
    return clean(type === 'userMessage' ? textOf(item.content) : String(item.text || ''));
  }

  function loadMessageMemory() {
    entries.clear();
    for (const row of stmt.indexMessages.all()) putMemory(row.thread_id, row.item_key, row.role, row.text);
  }

  function loadFilesMemory() {
    files.clear();
    for (const row of stmt.indexFiles.all()) {
      let pairs;
      try { pairs = JSON.parse(row.messages); } catch (_) { continue; }
      const messages = (Array.isArray(pairs) ? pairs : []).map(([role, text]) => ({ role, text, lower: lowerOf(String(text)) }));
      files.set(row.file, { mtimeMs: row.mtime, size: row.size, threadId: row.thread_id, messages });
    }
  }

  function rebuild() {
    dirty = true;
    db.exec('BEGIN');
    try {
      stmt.clearMessages.run();
      stmt.clearMeta.run();
      entries.clear();
      rollout = new Map();
      for (const row of stmt.allMessages.all()) {
        const role = row.item_type === 'userMessage' ? 'user' : 'assistant';
        const text = messageText(row.item_type, row.item_json);
        if (!text) continue;
        const key = `${row.thread_id}|${row.turn_id}|${row.item_id}`;
        stmt.insertMessage.run(key, row.thread_id, role, text);
        putMemory(row.thread_id, key, role, text);
      }
      const max = Number(stmt.maxOrdinal.get().m) || 0;
      stmt.setMeta.run('schema', SCHEMA);
      stmt.setMeta.run('origin', originOf());
      stmt.setMeta.run('lastOrdinal', String(max));
      lastOrdinal = max;
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw err;
    }
  }

  function ensureLoaded() {
    if (loaded) return;
    if (metaGet('schema') !== SCHEMA) {
      // A new cache layout or a fresh cache: start over and drop the file cache too.
      db.exec('BEGIN');
      try {
        stmt.clearMessages.run();
        stmt.clearFiles.run();
        stmt.clearMeta.run();
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch (_) {}
        throw err;
      }
      rebuild();
      loadFilesMemory();
      loaded = true;
      return;
    }
    if (metaGet('origin') !== originOf() || !(Number(metaGet('lastOrdinal')) || 0)) {
      rebuild();
      loadFilesMemory();
      loaded = true;
      return;
    }
    lastOrdinal = Number(metaGet('lastOrdinal')) || 0;
    try {
      rollout = new Map((JSON.parse(metaGet('rollout') || '[]')).map(([id, size, mtimeMs]) => [id, { size, mtimeMs }]));
    } catch (_) {
      rollout = new Map();
    }
    loadMessageMemory();
    loadFilesMemory();
    loaded = true;
  }

  // --- incremental sync ------------------------------------------------------

  function syncItems() {
    const max = Number(stmt.maxOrdinal.get().m) || 0;
    if (max < lastOrdinal) {
      rebuild();
      return;
    }
    if (max === lastOrdinal) return;
    const rows = stmt.sinceOrdinal.all(lastOrdinal, max);
    dirty = true;
    db.exec('BEGIN');
    try {
      for (const row of rows) {
        if (rollout.has(row.thread_id)) continue; // that thread's text comes from its rollout
        const role = row.item_type === 'userMessage' ? 'user' : 'assistant';
        const text = messageText(row.item_type, row.item_json);
        const key = `${row.thread_id}|${row.turn_id}|${row.item_id}`;
        if (text) stmt.insertMessage.run(key, row.thread_id, role, text);
        else stmt.deleteMessage.run(key);
        putMemory(row.thread_id, key, role, text);
      }
      stmt.setMeta.run('lastOrdinal', String(max));
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw err;
    }
    lastOrdinal = max;
  }

  function replaceThread(threadId, messages) {
    stmt.deleteThread.run(threadId);
    const map = new Map();
    messages.forEach((m, index) => {
      if (!m.text) return;
      const key = m.key || `rollout|${threadId}|${index}`;
      stmt.insertMessage.run(key, threadId, m.role, m.text);
      map.set(key, { role: m.role, text: m.text, lower: lowerOf(m.text) });
    });
    entries.set(threadId, map);
  }

  function syncRollout() {
    const offsets = new Map();
    for (const row of stmt.offsets.all()) offsets.set(row.thread_id, Number(row.next_rollout_byte_offset) || 0);
    const children = new Set(stmt.children.all().map((row) => row.child_thread_id));
    const nextAllowed = new Set();
    const nextRollout = new Map();
    for (const t of stmt.threads.all()) {
      const source = String(t.source || '');
      if (source === 'subagent' || source.startsWith('{"subagent"')) continue;
      if (children.has(t.id)) continue;
      nextAllowed.add(t.id);
      if (!t.rollout_path) continue;
      let st;
      try { st = fs.statSync(t.rollout_path); } catch (_) { continue; }
      if (st.size <= (offsets.get(t.id) || 0)) continue;
      nextRollout.set(t.id, { path: t.rollout_path, size: st.size, mtimeMs: st.mtimeMs });
    }
    allowed = nextAllowed;

    const changes = [];
    for (const [id, info] of nextRollout) {
      const prev = rollout.get(id);
      if (prev && prev.size === info.size && prev.mtimeMs === info.mtimeMs) continue;
      changes.push([id, info]);
    }
    const restores = [];
    for (const id of rollout.keys()) if (!nextRollout.has(id)) restores.push(id);
    if (!changes.length && !restores.length) return;

    dirty = true;
    db.exec('BEGIN');
    try {
      for (const [id, info] of changes) {
        const { messages } = readRollout(info.path);
        replaceThread(id, messages);
        rollout.set(id, { size: info.size, mtimeMs: info.mtimeMs });
      }
      for (const id of restores) {
        const messages = [];
        for (const row of stmt.threadMessages.all(id)) {
          const text = messageText(row.item_type, row.item_json);
          if (text) messages.push({ key: `${id}|${row.turn_id}|${row.item_id}`, role: row.item_type === 'userMessage' ? 'user' : 'assistant', text });
        }
        replaceThread(id, messages);
        rollout.delete(id);
      }
      stmt.setMeta.run('rollout', JSON.stringify([...rollout].map(([id, info]) => [id, info.size, info.mtimeMs])));
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw err;
    }
  }

  function syncTurnFiles() {
    const current = new Set(turnFilesUnder(configDir));
    let changed = false;
    for (const file of [...files.keys()]) {
      if (current.has(file)) continue;
      files.delete(file);
      stmt.deleteFile.run(file);
      changed = true;
    }
    for (const file of current) {
      let st;
      try { st = fs.statSync(file); } catch (_) { continue; }
      const prev = files.get(file);
      if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) continue;
      try {
        const { threadId, messages } = readTurns(file);
        const msgs = [];
        for (const m of messages) {
          const text = m.text || '';
          if (text) msgs.push({ role: m.role, text, lower: lowerOf(text) });
        }
        files.set(file, { threadId, messages: msgs, mtimeMs: st.mtimeMs, size: st.size });
        stmt.putFile.run(file, st.mtimeMs, st.size, threadId, JSON.stringify(msgs.map((m) => [m.role, m.text])));
        changed = true;
      } catch (_) {
        // A turn file being rewritten: keep the previous text until its next complete write.
      }
    }
    if (changed) dirty = true;
  }

  function sync() {
    if (!loaded) ensureLoaded();
    syncItems();
    syncRollout();
    syncTurnFiles();
    if (dirty) {
      queryCache.clear();
      dirty = false;
    }
  }

  // --- search ----------------------------------------------------------------

  function search(needle, limit) {
    if (dead) return null;
    try {
      sync();
    } catch (_) {
      dead = true;
      return null;
    }
    const cached = queryCache.get(needle);
    if (cached) return cached.map((hit) => ({ ...hit }));
    const byThread = new Map();
    const visit = (threadId, messages) => {
      let count = 0;
      let first = null;
      for (const m of messages) {
        let at = m.lower.indexOf(needle);
        if (at < 0) continue;
        if (!first) first = { role: m.role, snippet: snippet(m.text, at, needle.length) };
        while (at >= 0) {
          count++;
          at = m.lower.indexOf(needle, at + needle.length);
        }
      }
      if (!count) return;
      const prev = byThread.get(threadId);
      if (prev) { prev.count += count; return; }
      byThread.set(threadId, { threadId, ...first, count });
    };
    for (const [threadId, msgs] of entries) {
      if (!allowed.has(threadId)) continue;
      visit(threadId, msgs.values());
    }
    for (const f of files.values()) visit(f.threadId, f.messages);
    const hits = [...byThread.values()].sort((a, b) => b.count - a.count).slice(0, limit);
    queryCache.set(needle, hits.map((hit) => ({ ...hit })));
    if (queryCache.size > MAX_CACHE_QUERIES) queryCache.delete(queryCache.keys().next().value);
    return hits;
  }

  function warm() {
    if (dead) return;
    try { sync(); } catch (_) { dead = true; }
  }

  return { search, warm, close };
}

module.exports = { createThreadIndexer };
