'use strict';

const fs = require('fs');
const path = require('path');
const { CONFIG_DIR, CODEX_HOME } = require('./paths.cjs');
const { utf8Lines } = require('./utf8-lines.cjs');
const { parse: parsePeerMessage } = require('../shared/agent-message.js');
const { strip: stripMemory } = require('./memory-transport.cjs');

/*
 * Search inside conversations, not just their titles.
 *
 * The stores hold codex rollouts (sessions/**.jsonl, one per thread, growing
 * as it runs) and engine turn files (engines/<engine>/turns/<id>.json).
 * Only what the user wrote and what the assistant answered is indexed: tool
 * output, reasoning and injected instructions would drown the real hits.
 *
 * In the desktop app the entire index lives in a disposable utility process.
 * Unchanged files reuse both their original text and their lowercase text.
 */

const NOTES_RE = /<(previous_conversation|auto_continue|plugin_context|skill_context)>[\s\S]*?<\/\1>\s*/g;
const WORKDIR_RE = /(?:^|\n\n?)(?:工作区文件夹|附件)（本机路径[^\n]*）：\n(?:[ \t]*- [^\n]+(?:\n|$))+/g;
const MAX_HITS = 80;

const cache = new Map();

function clean(text) {
  const plain = stripMemory(String(text || '')).replace(NOTES_RE, '').trim();
  return parsePeerMessage(plain)?.text ?? plain.replace(WORKDIR_RE, '').trim();
}

const textOf = (content) => (Array.isArray(content) ? content.map((c) => (c && (c.text || '')) || '').join('') : String(content || ''));

/** Messages of one codex rollout, plus the thread id it belongs to. */
function readRollout(file) {
  const messages = [];
  let threadId = null;
  let sawItems = false;
  const fallback = [];
  for (const line of utf8Lines(file)) {
    if (!line || (!line.includes('Message"') && !line.includes('_message"') && !line.includes('session_meta'))) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch (_) {
      continue;
    }
    const p = e.payload || {};
    if (e.type === 'session_meta' && p.id && !threadId) threadId = p.id;
    if (p.type === 'item_completed' && p.item) {
      if (p.thread_id && !threadId) threadId = p.thread_id;
      const role = p.item.type === 'UserMessage' ? 'user' : p.item.type === 'AgentMessage' ? 'assistant' : null;
      if (role) {
        if (!sawItems) fallback.length = 0;
        sawItems = true;
        messages.push({ role, text: clean(textOf(p.item.content)) });
      }
    } else if (!sawItems && (p.type === 'user_message' || p.type === 'agent_message')) {
      // Older rollouts only have the event stream.
      fallback.push({ role: p.type === 'user_message' ? 'user' : 'assistant', text: clean(p.message) });
    }
  }
  if (!threadId) {
    const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(file);
    threadId = m ? m[1] : null;
  }
  return { threadId, messages: (sawItems ? messages : fallback).filter((m) => m.text) };
}

/** Messages of one Claude-engine turn file; the thread id is the file name. */
function readTurns(file) {
  const turns = JSON.parse(fs.readFileSync(file, 'utf-8'));
  const messages = [];
  for (const turn of Array.isArray(turns) ? turns : []) {
    for (const item of turn.items || []) {
      if (item.type === 'userMessage') messages.push({ role: 'user', text: clean(textOf(item.content)) });
      else if (item.type === 'agentMessage') messages.push({ role: 'assistant', text: clean(item.text) });
    }
  }
  return { threadId: path.basename(file, '.json'), messages: messages.filter((m) => m.text) };
}

function walk(dir, ext, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, ext, out);
    else if (e.isFile() && e.name.endsWith(ext)) out.push(p);
  }
  return out;
}

function sources(home) {
  const codexHome = home ? path.join(home, 'codex_home') : CODEX_HOME;
  const base = home || CONFIG_DIR;
  return [
    // Sub-agent rollouts are named `<parent>_<child>`: they roll up into the parent and are not listed.
    ...walk(path.join(codexHome, 'sessions'), '.jsonl', []).filter((f) => !/_[0-9a-f-]{36}\.jsonl$/i.test(f)).map((f) => [f, readRollout]),
    ...walk(path.join(base, 'engines', 'opencode', 'turns'), '.json', []).map((f) => [f, readTurns]),
    ...walk(path.join(base, 'engines', 'claude-sdk', 'turns'), '.json', []).map((f) => [f, readTurns]),
    ...walk(path.join(base, 'engines', 'gemini', 'turns'), '.json', []).map((f) => [f, readTurns])
  ];
}

function load(file, reader) {
  let st;
  try {
    st = fs.statSync(file);
  } catch (_) {
    cache.delete(file);
    return null;
  }
  const hit = cache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit;
  try {
    const entry = { size: st.size, mtimeMs: st.mtimeMs, ...reader(file) };
    for (const message of entry.messages) {
      const lower = message.text.toLowerCase();
      message.lower = lower === message.text ? message.text : lower;
    }
    cache.set(file, entry);
    return entry;
  } catch (_) {
    cache.delete(file);
    return null;
  }
}

function snippet(text, at, len) {
  const start = Math.max(0, at - 24);
  const end = Math.min(text.length, at + len + 56);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`;
}

/**
 * @param {string} query  at least two characters
 * @returns {{ threadId: string, snippet: string, role: string, count: number }[]}
 *          one entry per conversation, best (most matches) first
 */
function search(query, { home, limit = MAX_HITS } = {}) {
  const needle = String(query || '').trim().toLowerCase();
  if (needle.length < 2) return [];
  const byThread = new Map();
  const files = sources(home);
  const live = new Set(files.map(([file]) => file));
  for (const file of cache.keys()) if (!live.has(file)) cache.delete(file);
  for (const [file, reader] of files) {
    const entry = load(file, reader);
    if (!entry || !entry.threadId) continue;
    let count = 0;
    let first = null;
    for (const m of entry.messages) {
      const low = m.lower;
      let at = low.indexOf(needle);
      if (at < 0) continue;
      if (!first) first = { role: m.role, snippet: snippet(m.text, at, needle.length) };
      while (at >= 0) {
        count += 1;
        at = low.indexOf(needle, at + needle.length);
      }
    }
    if (!count) continue;
    const prev = byThread.get(entry.threadId);
    if (prev) prev.count += count;
    else byThread.set(entry.threadId, { threadId: entry.threadId, ...first, count });
  }
  return [...byThread.values()].sort((a, b) => b.count - a.count).slice(0, limit);
}

module.exports = { search, readRollout, readTurns, _cache: cache };

if (require.main === module && process.parentPort) {
  process.parentPort.on('message', ({ data: { id, query } }) => {
    try {
      process.parentPort.postMessage({ id, hits: search(query) });
    } catch (err) {
      process.parentPort.postMessage({ id, error: err.message });
    }
  });
}
