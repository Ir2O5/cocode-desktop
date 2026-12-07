'use strict';

(function (root) {
  function preferences(storage) {
    const key = 'cocode:cobot-conversations:v1';
    let data;
    try { data = JSON.parse(storage?.getItem(key)); } catch (_) { /* Optional storage. */ }
    const strings = (values) => [...new Set(Array.isArray(values) ? values.filter((v) => typeof v === 'string') : [])];
    const order = strings(data?.order);
    const pins = new Set(strings(data?.pins));
    const read = new Map(Object.entries(data?.read || {}).filter(([, v]) => Number.isSafeInteger(v) && v >= 0));
    let primed = data?.primed === true;
    const save = () => {
      try { storage?.setItem(key, JSON.stringify({ order, pins: [...pins], read: Object.fromEntries(read), primed })); } catch (_) { /* Session still works. */ }
    };
    const sequence = (cursor) => Number.isSafeInteger(cursor?.seq) && cursor.seq >= 0 ? cursor.seq : 0;
    return {
      pinned: (id) => pins.has(id),
      pin(id) { if (pins.has(id)) pins.delete(id); else pins.add(id); save(); },
      observe(rows) {
        let dirty = false;
        for (const { key, cursor } of rows) {
          if (read.has(key)) continue;
          read.set(key, primed ? 0 : sequence(cursor));
          dirty = true;
        }
        if (!primed || dirty) { primed = true; save(); }
      },
      unread: (id, cursor) => Math.max(0, sequence(cursor) - (read.get(id) || 0)),
      mark(id, cursor) {
        if (sequence(cursor) <= (read.get(id) || 0)) return false;
        read.set(id, sequence(cursor)); save(); return true;
      },
      sorted(rows) {
        const positions = new Map(order.map((id, i) => [id, i]));
        return [...rows].sort((a, b) => Number(pins.has(b.key)) - Number(pins.has(a.key)) ||
          (positions.get(a.key) ?? Infinity) - (positions.get(b.key) ?? Infinity));
      },
      move(rows, id, target, after) {
        if (id === target || pins.has(id) !== pins.has(target)) return false;
        const ids = rows.map((row) => row.key);
        if (!ids.includes(id) || !ids.includes(target)) return false;
        ids.splice(ids.indexOf(id), 1);
        ids.splice(ids.indexOf(target) + Number(after), 0, id);
        order.splice(0, order.length, ...ids); save(); return true;
      },
      arrange(keys) {
        order.splice(0, order.length, ...keys.filter((key) => typeof key === 'string')); save();
      }
    };
  }

  // A normal reply may contain Markdown whose meaning crosses paragraphs (a fenced
  // program, list, quote, table…). Only explicit bubbles or short prose are split.
  function bubbles(message, incoming) {
    const text = typeof message.text === 'string' ? message.text : '';
    if (!incoming) return [text];
    if (Array.isArray(message.bubbles)) {
      const parts = message.bubbles.filter((s) => typeof s === 'string' && s.trim());
      if (parts.length) return parts;
    }
    if (text.length > 1600 || /^(?:\s{2,}|\s*(?:```|~~~|[#>|]|\$\$|\\\[|[-*+] |\d+[.)] ))/m.test(text)) return [text];
    const parts = text.trim().split(/\n[ \t]*\n+/);
    return parts.length <= 6 && parts.every((p) => p.length <= 320 && !p.includes('\n')) ? parts : [text];
  }

  const activityLabels = { read: '正在阅读文件', edit: '正在修改文件', search: '正在查找资料', execute: '正在执行命令',
    network: '正在查询网络', communication: '正在联络成员', task: '正在处理任务', settings: '正在更新设置', desktop: '正在操作应用', schedule: '正在整理日程', other: '正在使用工具' };
  const stateLabels = { thinking: '正在思考', replying: '正在组织回复' };
  // Short waits read as noise; the clock appears once a status has lasted a few seconds.
  function elapsed(since, now, tr) {
    const seconds = Number.isFinite(since) ? Math.floor((now - since) / 1000) : 0;
    if (seconds < 5) return '';
    const minutes = Math.floor(seconds / 60);
    return minutes ? tr('{0}分{1}秒', [minutes, seconds % 60]) : tr('{0}秒', [seconds]);
  }
  function phrase(progress, tr, now = Date.now()) {
    const step = progress?.steps?.at(-1);
    const summary = typeof progress?.summary === 'string' ? [...progress.summary.trim().split(/\r?\n/)[0]].slice(0, 64).join('') : '';
    const running = step?.status === 'running';
    const state = !running && stateLabels[progress?.state];
    let text, since;
    if (progress?.phase === 'completed') text = tr('刚刚完成');
    else if (progress?.phase === 'failed') text = tr('刚才没有完成');
    else if (state && (progress.state === 'replying' || !summary)) [text, since] = [tr(state), progress.stateAt];
    else if (summary) [text, since] = [tr(summary), running ? step.at : progress?.stateAt];
    else if (running) [text, since] = [tr(activityLabels[step.kind] || activityLabels.other), step.at];
    else if (progress?.phase === 'waiting') text = tr('正在等待');
    else if (progress?.phase === 'starting') [text, since] = [tr('正在准备回复'), progress.startedAt];
    else if (step?.status === 'failed') text = tr('遇到点问题，正在调整');
    else text = tr(step?.status === 'completed' ? '正在整理回复' : '正在思考');
    const clock = elapsed(since, now, tr);
    return clock ? tr('{0} · {1}', [text, clock]) : text;
  }
  function activity(progress, name, tr, now) {
    return tr('{0} · {1}', [name, phrase(progress, tr, now)]);
  }

  /**
   * What a run has done so far as short lines: the Bot's own words where it reported
   * them, a generic label otherwise. A tool finishing closes the line it opened.
   */
  function timeline(progress, tr, limit = 5) {
    const items = [];
    for (const step of Array.isArray(progress?.steps) ? progress.steps : []) {
      if (!step || typeof step !== 'object') continue;
      const spoken = typeof step.summary === 'string' && step.summary.trim()
        ? [...step.summary.trim().split(/\r?\n/)[0]].slice(0, 64).join('') : '';
      const text = spoken ? tr(spoken) : tr(activityLabels[step.kind] || activityLabels.other);
      const last = items.at(-1);
      if (last && last.kind === step.kind && !spoken) {
        if (last.status === 'running') { last.status = step.status; continue; }
        if (step.status === 'running' && last.text === text) { last.status = 'running'; continue; }
      }
      if (last && last.text === text && last.kind === step.kind) { last.status = step.status; continue; }
      items.push({ kind: step.kind, text, status: step.status });
    }
    return items.slice(-limit);
  }

  function historyQuery(value) {
    return value.normalize('NFKC').toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  }

  function historyMatches(text, terms) {
    const normalized = text.normalize('NFKC').toLocaleLowerCase();
    return terms.every((term) => normalized.includes(term));
  }

  // Use the app's Markdown syntax, but CoBot has no active CoCode project. Do not
  // inherit its local-file open handlers or silently fetch remote tracking images.
  function markdown(content, text) {
    const template = document.createElement('template');
    template.innerHTML = window.Markdown.render(text);
    const tags = new Set('P BR H1 H2 H3 H4 H5 H6 BLOCKQUOTE HR UL OL LI EM STRONG DEL S A CODE PRE DIV SPAN TABLE THEAD TBODY TR TH TD BUTTON'.split(' '));
    const classes = new Set('md-table-wrap code-block code-head code-copy md-math-error'.split(' '));
    for (const el of template.content.querySelectorAll('*')) {
      if (!tags.has(el.tagName)) {
        el.replaceWith(document.createTextNode(el.tagName === 'IMG' ? (el.getAttribute('alt') || '') : el.textContent));
        continue;
      }
      const href = el.tagName === 'A' ? el.getAttribute('href') : null;
      const css = [...el.classList].filter((value) => classes.has(value));
      for (const attr of [...el.attributes]) el.removeAttribute(attr.name);
      if (css.length) el.classList.add(...css);
      if (href && /^(?:https?:\/\/|mailto:)/i.test(href)) {
        el.setAttribute('href', href); el.dataset.external = '1';
      }
      if (el.tagName === 'BUTTON') el.type = 'button';
    }
    content.replaceChildren(template.content);
  }
  const helpers = { preferences, bubbles, activity, phrase, timeline, historyQuery, historyMatches, markdown };
  if (typeof module === 'object' && module.exports) module.exports = helpers;
  else root.CobotChat = helpers;
})(typeof window !== 'undefined' ? window : globalThis);
