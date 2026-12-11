'use strict';

/*
 * Soft "prompt cache may have expired" hint.
 *
 * Every provider keeps the prefix of the previous request in a prompt cache for
 * a short while. Coming back to a long conversation after that window means the
 * whole prefix is read (and often billed) again. The hint is a divider above the
 * next turn — the same seam as the model-switch divider — and never blocks the
 * send: it only makes the cost visible.
 *
 * Lifetimes are the ones the channels actually give us:
 *  - Claude: the cache write TTL from Settings › 模型服务 (5 minutes by default,
 *    1 hour when the user picks it), which the gateway forwards upstream.
 *  - Gemini 4: implicit caching only; hits collapse after ~15 minutes.
 *  - DeepSeek: disk-backed context cache, kept for hours.
 *  - GPT / OpenAI: automatic prompt cache; mostly warm for about an hour.
 */

(function () {
  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  const STORE = 'cocode:cache-tips';
  const STORE_THREADS = 60;
  const STORE_TURNS = 40;
  // A short conversation costs little to re-read; stay quiet below this size.
  const SMALL_CONTEXT = 8000;

  const tr = (text, params) => window.I18N.t(text, params);

  function windowFor(modelId, settings) {
    const id = String(modelId || '').toLowerCase();
    if (/^(?:official\/)?(?:claude|opus|sonnet|haiku)/.test(id)) {
      const ttlMs = settings && settings.claudeCacheTtl === '1h' ? HOUR : 5 * MINUTE;
      return { ttlMs, label: ttlMs === HOUR ? tr('Claude 1 小时缓存') : tr('Claude 5 分钟缓存') };
    }
    // Measured on the gemini-official ledger (Dec 1–8, prompts ≥ 20k):
    // Gemini keeps 87% inside 10 minutes but falls to ~40% after 15; GPT keeps
    // ~90% for an hour, then 55% at 90 minutes and 23% after two.
    if (/^(?:official\/)?(?:gemini|gemma)/.test(id)) return { ttlMs: 15 * MINUTE, label: tr('Gemini 缓存') };
    if (/^(?:official\/)?deepseek/.test(id)) return { ttlMs: 2 * HOUR, label: tr('DeepSeek 缓存') };
    if (/^(?:official\/)?(?:gpt|o\d|codex|chatgpt)/.test(id)) return { ttlMs: HOUR, label: tr('GPT 缓存') };
    return { ttlMs: 15 * MINUTE, label: tr('上游缓存') };
  }

  /** Input size of a finished turn, when the engine reports usage. */
  function contextSize(turn) {
    const u = turn && turn.usage;
    if (!u || typeof u !== 'object') return 0;
    const direct = Number(u.lastContext);
    const n = Number.isFinite(direct) && direct > 0
      ? direct
      : (Number(u.input) || 0) + (Number(u.cacheRead) || 0) + (Number(u.cacheWrite) || 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  /**
   * The last real turn of this conversation. Compactions and inherited
   * handoff history are not requests that warmed this thread's cache.
   */
  function lastTurn(view) {
    const turns = (view && view.turns) || [];
    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      if (!turn || turn._placeholder || turn._inherited) continue;
      if (String(turn.id).startsWith('compact-')) continue;
      const seconds = Number(turn.completedAt) || Number(turn.startedAt);
      if (!Number.isFinite(seconds) || seconds <= 0) continue;
      return { turn, at: seconds * 1000 };
    }
    return null;
  }

  function formatGap(ms) {
    const minutes = Math.max(1, Math.round(ms / MINUTE));
    if (minutes < 60) return tr('{0} 分钟', [minutes]);
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    if (hours < 24) return rest ? tr('{0} 小时 {1} 分', [hours, rest]) : tr('{0} 小时', [hours]);
    const days = Math.floor(hours / 24);
    const restHours = hours % 24;
    return restHours ? tr('{0} 天 {1} 小时', [days, restHours]) : tr('{0} 天', [days]);
  }

  function candidate(view, modelId, settings) {
    const last = lastTurn(view);
    if (!last || last.turn.status === 'inProgress') return null;
    const size = contextSize(last.turn);
    if (size && size < SMALL_CONTEXT) return null;
    return { ...windowFor(modelId, settings), at: last.at, model: modelId };
  }

  // Leave a 30-second cushion: this is an estimate, not a backend eviction event.
  const dueAt = (tip) => tip.at + tip.ttlMs + 30_000;

  function forSend(view, modelId, settings, now = Date.now()) {
    const tip = candidate(view, modelId, settings);
    return tip && now >= dueAt(tip) ? { ...tip, gapMs: now - tip.at } : null;
  }

  function divider(tip) {
    const h = window.UI.h;
    return h('div.model-switch-divider.cache-tip-divider', {
      'data-key': 'cache-tip',
      title: tr('上游提示缓存会在空闲后淘汰；这一轮可能按全价计费。继续发送即可。')
    },
    h('span.model-switch-line'),
    h('span.model-switch-text', null,
      h('span.cache-tip-ic', { html: window.UI.icon('clock') }),
      h('span', { text: tr('距上次 {0}，{1}可能已过期', [formatGap(tip.gapMs), tip.label]) })),
    h('span.model-switch-line'));
  }

  // Only the visible conversation owns a timer. A wake always re-reads the
  // current selection, including after sleep, a model change or a thread switch.
  function watchIdle(root, read) {
    let timer, wakeAt = 0, node = null, lastLabel = '';
    function schedule(at, now) {
      if (wakeAt === at) return;
      clearTimeout(timer);
      wakeAt = at;
      if (at) timer = setTimeout(() => { wakeAt = 0; refresh(); }, Math.min(at - now, 2147483647));
    }
    function refresh() {
      const state = read();
      const tip = state && candidate(state.view, state.model, state.settings);
      const now = Date.now();
      if (!tip || now < dueAt(tip)) {
        node?.remove();
        node = null;
        schedule(tip ? dueAt(tip) : 0, now);
        return;
      }
      const gapMs = now - tip.at;
      const label = `${tip.label}|${formatGap(gapMs)}`;
      if (!node || label !== lastLabel) {
        node?.remove();
        node = divider({ ...tip, gapMs });
        node.classList.add('cache-tip-idle');
        lastLabel = label;
      }
      if (root.lastElementChild !== node) root.appendChild(node);
      // formatGap rounds to the nearest minute. Update the visible text only
      // when that rounded value can change, without polling other conversations.
      schedule(tip.at + (Math.round(gapMs / MINUTE) + 0.5) * MINUTE, now);
    }
    return refresh;
  }

  function readStore() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORE) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch (_) {
      return {};
    }
  }

  function writeStore(all) {
    try {
      localStorage.setItem(STORE, JSON.stringify(all));
    } catch (_) {}
  }

  /** Keep the hint across repaints, reloads and reopening the conversation. */
  function remember(threadId, turnId, tip) {
    if (!threadId || !turnId || !tip || tip.__remembered) return;
    const all = readStore();
    const row = all[threadId] && typeof all[threadId] === 'object' ? all[threadId] : {};
    row[turnId] = { gapMs: tip.gapMs, ttlMs: tip.ttlMs, label: tip.label, at: tip.at };
    const ids = Object.keys(row);
    if (ids.length > STORE_TURNS) {
      ids.sort((a, b) => (Number(row[a].at) || 0) - (Number(row[b].at) || 0));
      for (const id of ids.slice(0, ids.length - STORE_TURNS)) delete row[id];
    }
    all[threadId] = row;
    const threads = Object.keys(all);
    if (threads.length > STORE_THREADS) {
      threads.sort((a, b) => {
        const latest = (id) => Math.max(0, ...Object.values(all[id] || {}).map((t) => Number(t.at) || 0));
        return latest(a) - latest(b);
      });
      for (const id of threads.slice(0, threads.length - STORE_THREADS)) delete all[id];
    }
    writeStore(all);
    tip.__remembered = true;
  }

  function recall(threadId, turnId) {
    if (!threadId || !turnId) return null;
    const all = readStore();
    const tip = all[threadId] && all[threadId][turnId];
    return tip && Number(tip.gapMs) > 0 ? tip : null;
  }

  /** Tip attached to a turn, live or from storage (read once per turn). */
  function forTurn(view, turn) {
    if (!view || !turn) return null;
    if (turn._cacheTip !== undefined) return turn._cacheTip;
    turn._cacheTip = recall(view.id, turn.id);
    return turn._cacheTip;
  }

  window.CacheTip = { windowFor, contextSize, lastTurn, formatGap, forSend, forTurn, divider, remember, recall, watchIdle };
})();
