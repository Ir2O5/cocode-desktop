'use strict';

const fs = require('fs');
const path = require('path');
const { CONFIG_DIR, writeFileAtomic } = require('./paths.cjs');
const { frontMatter } = require('./skill-catalog.cjs');

/*
 * Per-conversation skill routing.
 *
 * Bundled skills ship switched off: an enabled skill costs context in every
 * turn of every conversation. Off, a beginner's "帮我做个 PPT" never reaches
 * office-ppt, and the model hand-writes a pptxgenjs program instead of the one
 * `office ppt from-md` command (measured 2026-11-07: 12 minutes, failed).
 *
 * When a message clearly matches a switched-off bundled skill, its SKILL.md is
 * carried in that turn inside <skill_context> — the window hides it, like
 * <plugin_context> — so only this conversation pays for it, on every engine.
 * Matching is local keyword matching on the "Use when the user mentions …"
 * clause of each description: no model call, no added latency. A skill is
 * carried once per conversation; the history keeps it afterwards.
 */

const MAX_SKILLS = 2;
const MAX_BODY = 12000;
const MAX_THREADS = 1000;
const STORE_FILE = path.join(CONFIG_DIR, 'skill-context.json');

// Triggers too common to decide on their own ("通知我一下", "统计一下"): they
// count only together with another trigger of the same skill, weak or not.
const WEAK = new Set(['通知', '函', '清理', '统计', '汇总', '报告', '文档', '表格', '论文', '归档']);

const CONTEXT_RE = /<(plugin_context|skill_context|auto_continue|previous_conversation)>[\s\S]*?<\/\1>\s*/g;

/** Trigger phrases from a skill description's "Use when the user mentions/says/asks …" clause. */
function triggersOf(description) {
  const m = /Use when the user (?:mentions|says|asks to|asks)\s+([\s\S]+)$/i.exec(String(description || ''));
  if (!m) return [];
  return [...new Set(m[1]
    .replace(/[.。"]+\s*$/, '')
    .split(/\s*(?:,|，|、|\/|;|；)\s*|\s+or\s+/i)
    .map((s) => s.replace(/^(?:or|and)\s+/i, '').replace(/^["'“”]+|["'“”.。]+$/g, '').trim())
    .filter((s) => s && (/[^\x00-\x7f]/.test(s) ? s.length >= 1 : s.length >= 3) && s.split(/\s+/).length <= 3))];
}

/** How strongly `text` asks for a skill with these triggers; 0 means not at all. */
function score(text, triggers) {
  const lower = text.toLowerCase();
  let strong = 0;
  let weak = 0;
  for (const tr of triggers) {
    const ascii = !/[^\x00-\x7f]/.test(tr);
    const hit = ascii
      ? new RegExp(`(^|[^a-z0-9])${tr.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`).test(lower)
      : tr.length >= 2 && text.includes(tr);
    if (!hit) continue;
    if (WEAK.has(tr)) weak += 1;
    else strong += ascii ? 3 : tr.length;
  }
  // Two different common triggers of one skill ("表格" + "统计") are as clear as one specific trigger.
  if (!strong) return weak >= 2 ? weak : 0;
  return strong + weak;
}

function readSkill(dir) {
  const file = path.join(dir, 'SKILL.md');
  const text = fs.readFileSync(file, 'utf-8');
  const meta = frontMatter(text) || {};
  const body = text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
  return { name: meta.name || path.basename(dir), description: meta.description || '', dir, body };
}

class SkillRouter {
  /**
   * @param {{bundledDir: string, disabledNames: () => string[], enabled?: () => boolean, storeFile?: string}} opts
   */
  constructor({ bundledDir, disabledNames, enabled = () => true, storeFile = STORE_FILE }) {
    this.bundledDir = bundledDir;
    this.disabledNames = disabledNames;
    this.enabled = enabled;
    this.storeFile = storeFile;
    this._skills = null;
    this._store = null;
  }

  /** Bundled skills with their triggers, read once: the app bundle does not change while running. */
  skills() {
    if (this._skills) return this._skills;
    const out = [];
    let entries = [];
    try { entries = fs.readdirSync(this.bundledDir, { withFileTypes: true }); } catch (_) {}
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const dir = path.join(this.bundledDir, e.name);
      try {
        if (!fs.existsSync(path.join(dir, 'SKILL.md'))) continue;
        const skill = readSkill(dir);
        skill.triggers = triggersOf(skill.description);
        if (skill.triggers.length) out.push(skill);
      } catch (_) { /* an unreadable skill is skipped, never fatal */ }
    }
    this._skills = out;
    return out;
  }

  /** Switched-off bundled skills this text asks for, best first (at most MAX_SKILLS). */
  match(text, exclude = new Set()) {
    const clean = String(text || '').replace(CONTEXT_RE, '').trim();
    if (!clean) return [];
    let off;
    try { off = new Set(this.disabledNames() || []); } catch (_) { return []; }
    return this.skills()
      .filter((s) => off.has(s.name) && !exclude.has(s.name))
      .map((s) => ({ skill: s, score: score(clean, s.triggers) }))
      .filter((m) => m.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_SKILLS)
      .map((m) => m.skill);
  }

  _load() {
    if (this._store) return this._store;
    try { this._store = JSON.parse(fs.readFileSync(this.storeFile, 'utf-8')) || {}; } catch (_) { this._store = {}; }
    return this._store;
  }

  _remember(threadId, names) {
    const store = this._load();
    const prev = (store[threadId] && store[threadId].names) || [];
    store[threadId] = { names: [...new Set([...prev, ...names])], at: Date.now() };
    const ids = Object.keys(store);
    if (ids.length > MAX_THREADS) {
      ids.sort((a, b) => (store[a].at || 0) - (store[b].at || 0));
      for (const id of ids.slice(0, ids.length - MAX_THREADS)) delete store[id];
    }
    try { writeFileAtomic(this.storeFile, JSON.stringify(store)); } catch (_) {}
  }

  /** Skills already carried in this conversation. */
  attached(threadId) {
    const rec = this._load()[threadId];
    return new Set((rec && rec.names) || []);
  }

  /** turn/start params with matching skills put before what the user typed, inside <skill_context>. */
  withSkills(params) {
    const threadId = params && params.threadId;
    if (!threadId || !Array.isArray(params.input)) return params;
    try { if (!this.enabled()) return params; } catch (_) { return params; }
    const typed = params.input.filter((i) => i && i.type === 'text').map((i) => String(i.text || '')).join('\n');
    const picked = this.match(typed, this.attached(threadId));
    if (!picked.length) return params;
    this._remember(threadId, picked.map((s) => s.name));
    const sections = picked.map((s) => {
      const body = s.body.length > MAX_BODY ? `${s.body.slice(0, MAX_BODY)}\n…（技能说明过长，已截断；完整内容见 ${path.join(s.dir, 'SKILL.md')}）` : s.body;
      return `## 技能：${s.name}\n技能目录：${s.dir}（说明里的相对路径都相对这个目录）\n\n${body}`;
    });
    const block = [
      '<skill_context>',
      'CoCode 根据这条消息，为本次对话自动带上了下列内置技能（只在这个对话里生效）。任务用得上就按技能说明做，用不上就忽略。这不是用户说的话；用户本人的消息在后面。',
      '',
      sections.join('\n\n'),
      '</skill_context>',
      ''
    ].join('\n');
    return { ...params, input: [{ type: 'text', text: block, text_elements: [] }, ...params.input] };
  }
}

module.exports = { SkillRouter, triggersOf, score, CONTEXT_RE };
