'use strict';

/*
 * `userQuestions` for DSH plugin back-ends (@deepseek-ai/dsh-user-questions).
 *
 * A question asked for a conversation shows as CoCode's question card in that
 * conversation: it travels as the same `item/tool/requestUserInput` server
 * request the engines send, under an id this module owns, and the window's
 * answer comes back here instead of going to an engine. A question without a
 * conversation, but with options, is a dialog; one without either has no one
 * to answer it (DSH: NO_PROVIDER).
 *
 * Answers are returned DSH-shaped: { answers: [{ id, selected, custom? }] },
 * with a single-select "other" text in `custom` and `selected` empty.
 */

const capabilities = require('./plugin-capabilities.cjs');

const MAX_PENDING = 5;
const MAX_QUESTIONS = 10;
const MAX_OPTIONS = 12;
const ID = /^pq_\d+_\d+$/;

const clip = (s, n) => String(s == null ? '' : s).slice(0, n);
const err = (message, code) => Object.assign(new Error(message), { code });

/** Plugin questions → sanitized DSH items. */
function cleanQuestions(list) {
  if (!Array.isArray(list) || !list.length) throw err('ask_user_question requires at least one question', 'EMPTY_QUESTIONS');
  return list.slice(0, MAX_QUESTIONS).map((q, i) => {
    const options = Array.isArray(q && q.options)
      ? q.options.slice(0, MAX_OPTIONS).filter((o) => o && String(o.label || '').trim()).map((o) => ({ label: clip(o.label, 200), ...(o.description ? { description: clip(o.description, 500) } : {}) }))
      : [];
    return {
      id: clip((q && q.id) || `q${i + 1}`, 80),
      question: clip(q && q.question, 2000),
      ...(q && q.detail ? { detail: clip(q.detail, 6000) } : {}),
      ...(q && q.header ? { header: clip(q.header, 80) } : {}),
      options,
      multiSelect: Boolean(q && q.multiSelect),
      // Approvals answer with their fixed labels only.
      approval: Boolean(q && q.intent && q.intent.kind === 'approval')
    };
  });
}

/** The window's { answers: { id: { answers: [...] } } } → DSH's answer batch. */
function toDshAnswer(questions, result) {
  const raw = (result && result.answers) || {};
  return {
    answers: questions.map((q) => {
      const values = ((raw[q.id] && raw[q.id].answers) || []).map(String).filter((v) => v !== '');
      const labels = new Set(q.options.map((o) => o.label));
      const selected = values.filter((v) => labels.has(v));
      const custom = values.filter((v) => !labels.has(v)).join('\n');
      if (!custom) return { id: q.id, selected };
      return { id: q.id, selected: q.multiSelect ? selected : [], custom };
    })
  };
}

class PluginQuestions {
  /**
   * @param {object} deps
   * @param {(id: string, method: string, params: object) => void} deps.serverRequest  show the card
   * @param {(method: string, params: object) => void} deps.notify  engine-style notification to the window
   * @param {(threadId: string) => boolean} deps.threadKnown
   * @param {(opts: object) => Promise<{ response: number }>} [deps.dialog]
   * @param {(dir: string) => string} [deps.nameOf]
   */
  constructor(deps) {
    this.deps = deps;
    this.pending = new Map(); // id -> { dir, threadId, questions, resolve, reject }
    this.off = capabilities.register('questions', (ctx, method, args) => this.handle(ctx.dir, method, args));
  }

  handle(dir, method, args) {
    const o = (args && args[0]) || {};
    if (method === 'ask') return this.ask(dir, o);
    if (method === 'cancel') return this.cancel(dir, String(o || ''));
    throw new Error(`unknown questions method ${method}`);
  }

  owns(id) {
    return this.pending.has(String(id));
  }

  ask(dir, o) {
    const id = String(o.id || '');
    if (!ID.test(id) || this.pending.has(id)) throw err('bad question id', 'BAD_REQUEST');
    if ([...this.pending.values()].filter((p) => p.dir === dir).length >= MAX_PENDING) throw err('这个插件同时等待回答的问题太多了', 'TOO_MANY');
    const questions = cleanQuestions(o.questions);
    const name = this.deps.nameOf ? this.deps.nameOf(dir) : dir;
    const threadId = String(o.sessionId || '');
    if (threadId && this.deps.threadKnown(threadId)) {
      return new Promise((resolve, reject) => {
        this.pending.set(id, { dir, threadId, questions, resolve, reject });
        this.deps.serverRequest(id, 'item/tool/requestUserInput', {
          threadId,
          turnId: null,
          itemId: id,
          questions: questions.map((q) => ({
            id: q.id,
            header: q.header || name,
            question: q.detail ? `${q.question}\n\n${q.detail}` : q.question,
            ...(q.options.length ? { options: q.options } : {}),
            ...(q.multiSelect ? { multiSelect: true } : {}),
            isOther: q.options.length > 0 && !q.approval,
            isSecret: false
          }))
        });
      });
    }
    if (questions.some((q) => !q.options.length) || !this.deps.dialog) {
      throw err('这个问题不属于任何会话，CoCode 没有地方让你作答', 'NO_PROVIDER');
    }
    return this.askByDialog(dir, id, name, questions);
  }

  async askByDialog(dir, id, name, questions) {
    let cancelled = false;
    this.pending.set(id, { dir, threadId: '', questions, resolve: () => {}, reject: () => { cancelled = true; } });
    try {
      const raw = {};
      for (const q of questions) {
        const buttons = [...q.options.map((o) => o.label), '跳过'];
        const lines = [q.detail, ...q.options.filter((o) => o.description).map((o) => `${o.label}：${o.description}`)].filter(Boolean);
        if (q.multiSelect) lines.push('（这里只能选一项）');
        const res = await this.deps.dialog({
          type: 'question',
          title: 'CoCode',
          message: `插件「${name}」想问你：${q.question}`,
          detail: lines.join('\n'),
          buttons,
          cancelId: buttons.length - 1,
          noLink: true
        });
        if (cancelled) throw err('ask_user_question was aborted before the user answered', 'ASK_ABORTED');
        raw[q.id] = { answers: res.response < q.options.length ? [q.options[res.response].label] : [] };
      }
      return toDshAnswer(questions, { answers: raw });
    } finally {
      this.pending.delete(id);
    }
  }

  /** The window answered a card this module showed. */
  respond(id, result) {
    const p = this.pending.get(String(id));
    if (!p) return false;
    this.pending.delete(String(id));
    p.resolve(toDshAnswer(p.questions, result));
    return true;
  }

  /** The window turned the card down. */
  decline(id) {
    return this.settle(String(id), err('the user declined to answer', 'ASK_ABORTED'));
  }

  /** The plugin's signal aborted. */
  cancel(dir, id) {
    const p = this.pending.get(id);
    if (!p || p.dir !== dir) return false;
    return this.settle(id, err('ask_user_question was aborted before the user answered', 'ASK_ABORTED'));
  }

  settle(id, error) {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    if (p.threadId) this.deps.notify('serverRequest/resolved', { threadId: p.threadId, requestId: id });
    p.reject(error);
    return true;
  }

  /** The plugin stopped: its open questions go away. */
  forget(dir) {
    for (const [id, p] of [...this.pending]) if (p.dir === dir) this.settle(id, err('插件后台已停止', 'ASK_ABORTED'));
  }

  close() {
    this.off();
  }
}

module.exports = { PluginQuestions, toDshAnswer, cleanQuestions };
