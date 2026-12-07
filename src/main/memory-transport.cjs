'use strict';

const header = '<cocode_memory>\n';
const strip = (text) => typeof text === 'string' && text.includes(header)
  ? text.replace(/<cocode_memory>\n(?:Current reference snapshot;|本 CoBot 的参考笔记，)[\s\S]*?(?:<\/cocode_memory>|$)\s*/g, '').trimEnd() : text;

// Sanitize just protocol envelopes; arbitrary tool results and quoted assistant
// examples are not conversation metadata. Preserve object identity if unchanged.
function publicView(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((v) => { const next = publicView(v); changed ||= next !== v; return next; });
    return changed ? out : value;
  }
  let out = value;
  function put(k, v) { if (v !== value[k]) { if (out === value) out = { ...value }; out[k] = v; } }
  if (value.type === 'userMessage' && Array.isArray(value.content)) {
    if (value.content.some((p) => typeof p?.text === 'string' && p.text.includes(header))) {
      put('content', value.content.flatMap((p) => {
        const text = strip(p?.text);
        return text === p?.text ? [p] : (text ? [{ ...p, text }] : []);
      }));
    }
  }
  if (typeof value.preview === 'string') put('preview', strip(value.preview));
  for (const k of ['thread', 'threads', 'turn', 'turns', 'item', 'items', 'data']) {
    if (value[k] && typeof value[k] === 'object') put(k, publicView(value[k]));
  }
  return out;
}

// Remember only the digest of an accepted turn, never the private text. Refresh
// after compaction/resume and periodically for engines that compact silently.
class MemoryDelivery {
  constructor() { this.sent = new Map(); }
  reset(id) { this.sent.delete(id); }
  plan(params) {
    const part = params.input?.at(-1);
    if (!part?.text?.startsWith(header)) return { params };
    const id = params.threadId;
    const hash = require('node:crypto').createHash('sha256').update(part.text).digest('base64');
    const prev = this.sent.get(id);
    const omit = prev?.hash === hash && prev.age < 5;
    return {
      params: omit ? { ...params, input: params.input.slice(0, -1) } : params,
      accepted: () => {
        if (this.sent.get(id) !== prev) return;
        this.sent.delete(id);
        this.sent.set(id, { hash, age: omit ? prev.age + 1 : 0 });
        if (this.sent.size > 500) this.sent.delete(this.sent.keys().next().value);
      }
    };
  }
}

// Never pass memory to autonomous/plugin traffic. Cwd is obtained from the
// owning engine, never from message text, the active tab, or a plugin parameter.
async function prepareTurn(params, { personal, pluginOwned, home, cwdOf, projects, worktreeOf }) {
  if (!personal || pluginOwned || params?._cocodePeerMessage || !params?.threadId || !params.input?.length) return params;
  const cwd = await cwdOf(params.threadId);
  const wt = cwd && worktreeOf(cwd);
  const path = require('node:path');
  const dir = wt ? path.join(wt.repo, path.relative(wt.path, cwd)) : cwd;
  return require('./memory.cjs').withMemory(params, home, projectForMemory(dir, projects()));
}

function projectForMemory(cwd, projects) {
  const path = require('node:path');
  if (!cwd || !path.isAbsolute(cwd)) return null;
  // A project may include secondary folders. An ambiguous shared root belongs
  // to neither; do not guess from the selected sidebar entry or last project.
  const matches = projects.flatMap((p) => [p.path, ...(p.folders || [])].map((root) => {
    const rel = path.relative(root, cwd);
    return !rel || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel)) ? { id: p.id, root } : null;
  }).filter(Boolean)).sort((a, b) => b.root.length - a.root.length);
  return matches.length && !matches.some((p) => p.root.length === matches[0].root.length && p.id !== matches[0].id) ? matches[0].id : null;
}

module.exports = { publicView, strip, projectForMemory, prepareTurn, MemoryDelivery };
