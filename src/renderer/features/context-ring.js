'use strict';

/*
 * The context ring next to the model picker: how full the window is, what fills
 * it, the auto-compaction point (also sent to codex as per-thread config) and
 * 「立即压缩」. Usage per thread is kept in localStorage across restarts.
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.contextRing = function ({ S, api, $, h, popover, toast, tr, isRunning }) {
    // ---- Context window & compaction -----------------------------------------
    // codex reports 95% of the configured window as usable (`modelContextWindow`).
    const DEFAULT_EFFECTIVE_WINDOW = 258400; // codex default for unknown models (272K)

    /*
     * Last known usage per thread, kept across restarts.
     *
     * Engines only report usage after a request completes. Quit the app, or stop
     * a reply before its first usage event, and the next look at the thread had
     * nothing to show, so the ring fell back to a transcript estimate that only
     * counts the visible text (412 tokens for a 130k conversation). The last real
     * number is still the best answer until the engine sends a new one.
     */
    const USAGE_KEY = 'cocode:ctx-usage';
    let usageStore = null;
    const usageTurns = new Map();

    function usageMap() {
      if (usageStore) return usageStore;
      try { usageStore = JSON.parse(localStorage.getItem(USAGE_KEY) || '{}') || {}; } catch (_) { usageStore = {}; }
      return usageStore;
    }

    const contextOf = (u) => (u && u.last ? (u.last.inputTokens != null && u.last.inputTokens > 0 ? u.last.inputTokens : u.last.totalTokens || 0) : 0);

    /**
     * Fold a usage event into what we already know. An interrupted request can
     * report zero context (opencode writes an empty assistant row on abort);
     * that must not wipe a real measurement.
     */
    function mergeUsage(threadId, next) {
      if (!threadId || !next) return null;
      const map = usageMap();
      const prev = map[threadId] || null;
      const turn = usageTurns.get(threadId);
      let merged = next;
      const before = contextOf(prev);
      const incoming = contextOf(next);
      // A small nonzero partial sample can arrive before the failed/interrupt
      // notification. Defer only a drastic drop until the turn's outcome is known.
      const suspiciousDrop = before >= 10000 && incoming > 0 && incoming < before * 0.2;
      if (suspiciousDrop && (turn || (prev && prev.interrupted))) {
        if (turn) turn.pending = next;
        merged = { ...next, last: prev.last, modelContextWindow: next.modelContextWindow || prev.modelContextWindow };
      } else if (!contextOf(next) && contextOf(prev)) {
        merged = { ...next, last: prev.last, modelContextWindow: next.modelContextWindow || prev.modelContextWindow };
      } else if (turn && incoming) {
        turn.pending = null;
      }
      const interrupted = !!(prev && prev.interrupted);
      if (next.total === undefined && prev?.total) merged = { ...merged, total: prev.total };
      // `cacheReported` is the provider's own statement, not an inference from a
      // zero hit count: true = it returned cache fields, false = it did not,
      // null = this usage source cannot tell (e.g. a context-only event).
      const cacheReported = next.cacheReported === true || next.cacheReported === false
        ? next.cacheReported
        : (next.total === undefined && prev && prev.cacheReported !== undefined ? prev.cacheReported : null);
      map[threadId] = { total: merged.total || null, last: merged.last || null, cacheReported, modelContextWindow: merged.modelContextWindow || null, interrupted, at: Date.now() };
      const ids = Object.keys(map);
      if (ids.length > 300) {
        ids.sort((a, b) => (map[a].at || 0) - (map[b].at || 0));
        for (const id of ids.slice(0, ids.length - 300)) delete map[id];
      }
      try { localStorage.setItem(USAGE_KEY, JSON.stringify(map)); } catch (_) {}
      return { ...merged, cacheReported, interrupted };
    }

    function storedUsage(threadId) {
      return usageMap()[threadId] || null;
    }

    function startUsageTurn(threadId) {
      usageTurns.set(threadId, { pending: null });
    }

    function finishUsageTurn(threadId, status, compacted) {
      const turn = usageTurns.get(threadId);
      usageTurns.delete(threadId);
      const map = usageMap();
      const prev = map[threadId];
      if (!prev) return null;
      const didCompact = compacted;
      prev.interrupted = status !== 'completed' && !didCompact;
      if ((status === 'completed' || didCompact) && turn && turn.pending) {
        prev.interrupted = false;
        return mergeUsage(threadId, turn.pending);
      }
      try { localStorage.setItem(USAGE_KEY, JSON.stringify(map)); } catch (_) {}
      return prev;
    }

    /**
     * Context size recorded on the newest finished turn, in either shape the
     * engines write: opencode stores `{ lastContext }`, the Agent SDK stores the
     * raw provider block (`input_tokens` + cache fields).
     */
    function usageFromTurns(view) {
      const turns = (view && view.turns) || [];
      for (let i = turns.length - 1; i >= 0; i--) {
        const u = turns[i].usage;
        if (!u) continue;
        const cacheWriteTokens = Number(u.cache_creation_input_tokens) || Number(u.cache_write_input_tokens) || Number(u.cache_creation_tokens) || 0;
        const cacheReadTokens = Number(u.cache_read_input_tokens) || Number(u.cache_read_tokens) || Number(u.prompt_tokens_details?.cached_tokens) || 0;
        const ctx = Number(u.lastContext)
          || (Number(u.input_tokens) || 0) + cacheWriteTokens + cacheReadTokens;
        if (ctx > 0) return { total: view.meta?.engine === 'gemini' ? null : { totalTokens: Number(u.total) || 0 },
          last: { inputTokens: ctx, totalTokens: ctx }, modelContextWindow: null };
      }
      return null;
    }

    function forgetUsage(threadId) {
      const map = usageMap();
      usageTurns.delete(threadId);
      if (!map[threadId]) return;
      delete map[threadId];
      try { localStorage.setItem(USAGE_KEY, JSON.stringify(map)); } catch (_) {}
    }

    /** Configured context window in tokens (registered in codex's model catalog). */
    function windowOverride() {
      return S.settings.contextWindow || null;
    }

    /**
     * The window a thread should plan for: the configured one, or the provider's
     * real window when it rejected a request and said so — a user's own endpoint may
     * serve a 128K model while the setting says 1M. Same rule as the main process
     * (context-windows.cjs · threadConfig).
     */
    function modelWindow(modelId) {
      const ow = windowOverride();
      const learned = S.learnedWindows[modelId] || null;
      return learned && ow ? Math.min(learned, ow) : (learned || ow);
    }

    function effectiveWindow(modelId) {
      const w = modelWindow(modelId);
      if (w) return Math.round(w * 0.95);
      return S.knownWindows[modelId] || DEFAULT_EFFECTIVE_WINDOW;
    }

    /**
     * Auto-compaction trigger, as a percentage of the window: the user's setting,
     * for every model. A model-specific lower trigger would compact behind the
     * user's back; models that degrade early get a visible hint instead
     * (longContextHint) and the user decides.
     */
    function compactPercentFor(threadId) {
      return threadPercent(threadId) || S.settings.autoCompactPercent || 80;
    }

    /*
     * Per-conversation threshold (the popover's 「本对话压缩阈值」), kept in
     * localStorage. It never compacts behind the user's back: the popover always
     * shows the point that is really in force (effectiveLimit), and every
     * compaction it causes is announced.
     *
     * Where it takes effect:
     *  - codex reads the compaction limit only when a conversation is loaded
     *    ("thread/resume overrides ignored for loaded thread"), so threadConfig
     *    sends it on start · resume; for the open conversation CoCode compacts
     *    at the lower point itself, between turns (afterTurn).
     *  - Claude and Gemini native engines compact per process at the global
     *    setting; a lower per-conversation point is enforced the same way, a
     *    higher one cannot be.
     */
    const THRESH_KEY = 'cocode:ctx-threshold';
    let threshStore = null;
    function threshMap() {
      if (threshStore) return threshStore;
      try { threshStore = JSON.parse(localStorage.getItem(THRESH_KEY) || '{}') || {}; } catch (_) { threshStore = {}; }
      return threshStore;
    }
    function threadPercent(threadId) {
      const v = threadId ? threshMap()[threadId] : null;
      return Number.isFinite(v) && v >= 10 && v <= 95 ? v : null;
    }
    function setThreadPercent(threadId, pct) {
      const map = threshMap();
      if (pct) map[threadId] = pct;
      else delete map[threadId];
      try { localStorage.setItem(THRESH_KEY, JSON.stringify(map)); } catch (_) {}
    }

    // Compaction limit each codex conversation was loaded with (what codex will act on).
    const loadedLimit = new Map();
    const limitFor = (modelId, pct) => Math.round(effectiveWindow(modelId) * pct / 100);

    /** The engine's own compaction point for this conversation, in tokens. */
    function engineLimit(view, modelId) {
      const native = view && view.meta && (view.meta.engine === 'claude' || view.meta.engine === 'gemini');
      if (!native && view && loadedLimit.has(view.id)) return loadedLimit.get(view.id);
      return limitFor(modelId, S.settings.autoCompactPercent || 80);
    }

    /** { limit, wanted, engine, pending } — `limit` is the point really in force. */
    function effectiveLimit(view, modelId) {
      const wanted = limitFor(modelId, compactPercentFor(view && view.id));
      const engine = engineLimit(view, modelId);
      return { limit: Math.min(wanted, engine), wanted, engine, pending: wanted > engine };
    }

    // Threads CoCode compacted for their own threshold and that were still over it afterwards.
    const overAfterCompact = new Set();

    /**
     * Called when a turn completes. Compacts now when this conversation's own
     * threshold is below the engine's and the context reached it. Returns true
     * when a compaction was started (the caller holds queued work until it ends).
     */
    function afterTurn(threadId) {
      const view = S.views.get(threadId);
      if (!view || !threadPercent(threadId)) return false;
      const model = (view.meta && view.meta.model) || S.settings.model;
      const used = contextOf(view.tokenUsage || storedUsage(threadId));
      const { limit, engine } = effectiveLimit(view, model);
      if (!used || used < limit) { overAfterCompact.delete(threadId); return false; }
      if (limit >= engine) return false; // the engine does it at the same point
      if (overAfterCompact.has(threadId)) return false; // compaction could not bring it under; do not loop
      overAfterCompact.add(threadId);
      toast(tr('本对话上下文达到你设的 {0}%（约 {1} tokens），正在压缩较早的对话', [compactPercentFor(threadId), window.UI.formatTokens(limit)]), { kind: 'info', timeout: 5000 });
      api.rpc('thread/compact/start', { threadId }).catch((err) => {
        overAfterCompact.delete(threadId);
        toast(tr("压缩失败：{0}", [err.message]), { kind: 'error' });
      });
      return true;
    }

    /**
     * Measured quality cliffs, shown in the popover once a conversation passes
     * them. DeepSeek V4.1 Flash: repeat loops from ~370K input tokens (2026-11-03,
     * two sessions at 377K and 397K).
     */
    const THREAD_PCTS = [30, 40, 50, 60, 70, 75, 80, 85, 90, 95];

    const LONG_CONTEXT_HINTS = [
      { re: /deepseek|深度求索/i, at: 350000, name: 'DeepSeek', from: '37' }
    ];

    /**
     * Shown only for a model in LONG_CONTEXT_HINTS, and only while the point in
     * force (`limit`) is past its cliff: once the conversation is there, say so;
     * before that, warn that the chosen threshold lets it get there.
     */
    function longContextHint(modelId, used, limit) {
      const hit = LONG_CONTEXT_HINTS.find((x) => x.re.test(String(modelId || '')));
      if (!hit || !(limit > hit.at)) return '';
      if (used >= hit.at) {
        return tr('{0} 在上下文超过约 {1} 万 tokens 后容易复读、出现幻觉。现在没有到你设置的压缩点，CoCode 不会自动压缩；需要时可以点「立即压缩」，或调低上面的本对话压缩阈值。', [hit.name, hit.from]);
      }
      const safe = THREAD_PCTS.filter((p) => limitFor(modelId, p) <= hit.at).pop();
      if (!safe) return '';
      return tr('当前压缩点约 {0} tokens，偏高。{1} 的长上下文已多次引发死循环和复读（实测约 {2} 万 tokens 起），建议把本对话压缩阈值调到 {3}% 或更低（约 {4} tokens）。', [window.UI.formatTokens(limit), hit.name, hit.from, safe, window.UI.formatTokens(limitFor(modelId, safe))]);
    }

    /** Per-thread codex config: window override + percentage-based auto-compaction. */
    function threadConfig(modelId, threadId) {
      const cfg = {};
      const w = modelWindow(modelId);
      if (w) cfg.model_context_window = w;
      cfg.model_auto_compact_token_limit = limitFor(modelId, compactPercentFor(threadId));
      if (threadId) loadedLimit.set(threadId, cfg.model_auto_compact_token_limit);
      return cfg;
    }

    /**
     * Token cost of one inline image.
     *
     * Providers bill images by pixels, not by bytes: roughly one token per 750 px²,
     * measured after the 1568 px longest-edge downscale we apply before sending.
     * Counting base64 characters instead — the old shortcut — made a single
     * generated image look like a million tokens and pinned the ring at 100%.
     */
    const IMAGE_TOKEN_CACHE = new Map();

    function imageDimensions(head) {
      const b = (i) => head.charCodeAt(i) & 0xff;
      if (head.length > 24 && b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4e && b(3) === 0x47) {
        const w = ((b(16) << 24) | (b(17) << 16) | (b(18) << 8) | b(19)) >>> 0;
        const h = ((b(20) << 24) | (b(21) << 16) | (b(22) << 8) | b(23)) >>> 0;
        return { w, h };
      }
      if (head.length > 10 && b(0) === 0x47 && b(1) === 0x49 && b(2) === 0x46) {
        return { w: b(6) | (b(7) << 8), h: b(8) | (b(9) << 8) };
      }
      if (head.length > 4 && b(0) === 0xff && b(1) === 0xd8) {
        let i = 2;
        while (i + 9 < head.length) {
          if (b(i) !== 0xff) { i++; continue; }
          const marker = b(i + 1);
          const len = (b(i + 2) << 8) | b(i + 3);
          if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            return { w: (b(i + 7) << 8) | b(i + 8), h: (b(i + 5) << 8) | b(i + 6) };
          }
          i += 2 + (len > 1 ? len : 2);
        }
      }
      return null;
    }

    function imageTokenCost(dataUrl) {
      const comma = dataUrl.indexOf(',');
      if (comma < 0) return 1024;
      const key = `${dataUrl.length}:${dataUrl.slice(comma + 1, comma + 65)}`;
      const cached = IMAGE_TOKEN_CACHE.get(key);
      if (cached) return cached;
      let cost = 1024; // unknown format: assume a 1024² image
      try {
        const head = atob(dataUrl.slice(comma + 1, comma + 1 + 4096));
        const dim = imageDimensions(head);
        if (dim && dim.w > 0 && dim.h > 0) {
          const edge = Math.max(dim.w, dim.h);
          const scale = edge > 1568 ? 1568 / edge : 1;
          cost = Math.min(1600, Math.max(85, Math.round((dim.w * scale * dim.h * scale) / 750)));
        }
      } catch (_) {}
      if (IMAGE_TOKEN_CACHE.size > 512) IMAGE_TOKEN_CACHE.clear();
      IMAGE_TOKEN_CACHE.set(key, cost);
      return cost;
    }

    /**
     * Token cost and count of the inline images in the transcript.
     *
     * `budget` caps the total at what the live window can actually hold. Older
     * pictures fall out of the context when codex compacts, but they stay in the
     * transcript, so counting them all made the popover claim 图片 ×10 / 100%
     * while the whole window was 69k. Walking newest-first stops at the budget,
     * which matches what the provider still bills: the recent images.
     */
    function imageStats(view, budget = Infinity) {
      let tokens = 0;
      let count = 0;
      if (!view || !Array.isArray(view.turns)) return { tokens, count };
      const turns = view.turns;
      for (let ti = turns.length - 1; ti >= 0; ti--) {
        const items = turns[ti].items || [];
        for (let ii = items.length - 1; ii >= 0; ii--) {
          const item = items[ii];
          if (tokens >= budget) return { tokens: Math.min(tokens, budget), count };
          // codex reports a viewed image as its own item carrying only a path:
          // {"type":"ImageView","path":"file:///…/shot.png"}. The base64 never
          // reaches the renderer, so scanning `text` for `data:image/` missed
          // every one of them and the popover said 图片 0.0% while three
          // screenshots were what filled the window.
          if (item.type === 'ImageView' || item.type === 'image') {
            // Measured, not guessed: in a real session two phone screenshots
            // pushed input_tokens from 59k to 174k and then 318k — roughly 120k
            // tokens per image. codex sends the original bytes as base64 without
            // resizing, and neither `supports_image_detail_original: false` nor
            // any catalog field changes that (verified by capturing the request
            // with both settings: identical payload). So the honest estimate is
            // "a screenshot costs about as much as 120k tokens", not 1600.
            tokens = Math.min(budget, tokens + 120000);
            count += 1;
            continue;
          }
          const t = item.text;
          if (!t || t.indexOf('data:image/') === -1) continue;
          const found = t.match(/data:image\/[^;]+;base64,[A-Za-z0-9+/=]+/g) || [];
          for (const s of found) {
            tokens = Math.min(budget, tokens + imageTokenCost(s));
            count += 1;
          }
        }
      }
      return { tokens, count };
    }

    /**
     * codex reports token usage from its own estimator, which assumes roughly four
     * characters per token. A failed turn also never emits `thread/tokenUsage/updated`,
     * so the ring would freeze at the last successful value. Estimating from the
     * transcript keeps the number honest in both cases; we take the larger of the two.
     *
     * Images are counted by pixels, not by bytes — see imageTokenCost().
     */
    function estimateTokensFromView(view) {
      if (!view || !Array.isArray(view.turns)) return 0;
      const signature = viewSignature(view);
      if (view._tokenEstimateFor === signature && view._tokenEstimate != null) {
        return view._tokenEstimate;
      }
      let text = 0;
      for (const turn of view.turns) {
        for (const item of turn.items || []) {
          const t = item.text;
          if (!t) continue;
          if (t.indexOf('data:image/') === -1) {
            text += t.length;
            continue;
          }
          const found = t.match(/data:image\/[^;]+;base64,[A-Za-z0-9+/=]+/g) || [];
          text += t.length - found.reduce((n, s) => n + s.length, 0);
        }
      }
      const estimate = Math.round(text / 4 + imageStats(view).tokens);
      view._tokenEstimate = estimate;
      view._tokenEstimateFor = signature;
      return estimate;
    }

    /** Changes whenever the transcript grows, including mid-turn (new image arrives). */
    function viewSignature(view) {
      let items = 0;
      for (const turn of view.turns || []) items += (turn.items || []).length;
      return `${view.turns ? view.turns.length : 0}:${items}`;
    }

    function contextStats() {
      const view = S.views.get(S.activeThreadId);
      const u = (view && view.tokenUsage) || (S.activeThreadId ? storedUsage(S.activeThreadId) : null) || usageFromTurns(view);
      const model = (view && view.meta && view.meta.model) || S.settings.model;
      const windowSize = (u && u.modelContextWindow) || effectiveWindow(model);
      // What fills the window is the *input of the latest request*. `total` is the
      // running sum across the whole session — measured on this machine it reached
      // 13.7M while the real context sat near 170k — so it must never be used as a
      // window figure. It used to be the fallback when `last` was momentarily
      // missing, which is exactly when the ring pinned at 100% and read "1.3M /
      // 950K". Fall through to the transcript estimate instead.
      const reported = contextOf(u);
      // The transcript estimate is a fallback, never a competitor. It prices every
      // image in the transcript at ~120k tokens, so a session that attached a
      // dozen screenshots over its lifetime estimates >1.3M even though the live
      // context is 170k — older images were dropped by compaction and the provider
      // no longer bills them. Taking Math.max() let that stale estimate win and
      // printed "1.3M / 950K · 对话 139.7%". Trust codex's own number whenever it
      // exists; estimate only when no usage event has arrived (e.g. a failed turn).
      const estimated = reported ? 0 : estimateTokensFromView(view);
      // A reported number smaller than the last turn's own text is impossible: the
      // request that produced it carried at least that much. Seen as "819 / 950K"
      // after a provider reported a partial sample; clamp to the floor instead.
      const lastTurn = (view && view.turns && view.turns.length) ? view.turns[view.turns.length - 1] : null;
      const floor = lastTurn ? estimateTokensFromView({ turns: [lastTurn] }) : 0;
      const used = Math.max(reported || estimated, floor);
      const pct = windowSize ? Math.min(1, used / windowSize) : 0;
      const eff = effectiveLimit(view, model);
      const threshold = windowSize ? Math.min(1, eff.limit / windowSize) : compactPercentFor(view && view.id) / 100;
      // True only when codex has not reported usage yet and the number comes from
      // the transcript (a failed turn, or a thread that has not sampled once).
      // Surfaced in the popover so it is never mistaken for a measurement.
      const isEstimate = !reported && estimated > 0;
      // `spent` is the running total for the whole session (billing), not a window
      // figure; the popover labels it as such so the two numbers cannot be confused.
      const spent = u?.total?.totalTokens;
      const input = u?.total?.inputTokens;
      const cached = u?.total?.cachedInputTokens;
      // null means the usage source never said whether cache fields exist (old
      // records, codex before the gateway reports it); false means it said "no".
      const cacheReported = u?.cacheReported === true || u?.cacheReported === false ? u.cacheReported : null;
      const cache = Number.isFinite(input) && input > 0 && Number.isFinite(cached) && cached >= 0 && cached <= input
        ? { input, cached, reported: cacheReported } : null;
      return { view, used, windowSize, pct, threshold, spent, cache, isEstimate, interrupted: !!(u && u.interrupted), model, eff };
    }

    function renderContextRing() {
      const ring = $('context-ring');
      const { pct, threshold } = contextStats();
      const c = 2 * Math.PI * 7.5;
      const fg = $('context-ring-fg');
      fg.style.strokeDasharray = `${c}`;
      // Follow the real number: a fresh conversation shows an empty ring. The
      // track underneath keeps the control visible, so no minimum arc is needed.
      fg.style.strokeDashoffset = `${c * (1 - pct)}`;
      ring.classList.toggle('warn', pct >= threshold - 0.1);
      ring.setAttribute('aria-label', tr("上下文已用 {0}%", [Math.round(pct * 100)]));
      if (ringPopover && ringPopover.isConnected) fillContextPopover(ringPopover);
    }

    let ringPopover = null;
    let ringPinned = false;
    let ringHoverTimer = null;

    /**
     * codex reports a single total, so the split below is an estimate: system
     * prompt and tool schemas are near-constant, MCP and skills scale with what is
     * loaded, and the conversation absorbs whatever is left.
     *
     * Inline images get their own row on purpose. They are priced by pixels, not by
     * base64 length, so a single attachment no longer looks like the whole window —
     * but the user still needs to see that images are what is filling it.
     */
    function contextBreakdown(used) {
      const view = S.views.get(S.activeThreadId);
      const mcp = ((S.mcpServers || []).length || 0) * 450;
      // Measured against a captured request (bench/capture_request.py): a bare
      // "hi" turn on DeepSeek was 7,212 input tokens, split as ~3,350 system
      // prompt, ~1,550 skill list, ~1,500 tool schemas, ~700 permissions plus
      // AGENTS.md and environment. The previous constants (2,600 system / 6,200
      // tools) were both wrong in opposite directions, which pushed ~5k tokens
      // of phantom weight into 工具 and starved 系统提示.
      const skills = ((S.skills || []).filter((x) => x && x.enabled).length || 0) * 150;
      const system = 4200;
      const tools = 1500;
      // Images can never own the whole window: a request with no room left for
      // text is not a request any model would answer. The per-image constant
      // (120k) was measured on OpenAI's raw base64 path, and gateway models that
      // downscale attachments bill far less, so an uncapped scan claims 100% of a
      // 69k window. Cap the image share at 80% of what is actually left after the
      // fixed costs; the remainder stays with 对话, which is what the reader is
      // really asking about.
      const room = Math.max(0, used - system - tools - mcp - skills);
      const img = imageStats(view, Math.round(room * 0.8));
      const images = img.tokens;
      const conv = Math.max(0, used - system - tools - mcp - skills - images);
      const parts = [
        { label: tr('系统提示'), value: system, color: '#b3a7dc' },
        { label: tr('工具'), value: tools, color: '#9ecbb4' },
        { label: tr('对话'), value: conv, color: '#e8c48f' },
        { label: 'MCP', value: mcp, color: '#89b8db' },
        { label: tr('技能'), value: skills, color: '#e8aac2' },
        { label: img.count > 1 ? `${tr('图片')} ×${img.count}` : tr('图片'), value: images, color: '#d98f6a' }
      ];
      // Scale the estimated fixed costs down when the actual prompt is small.
      const total = parts.reduce((sum, part) => sum + part.value, 0);
      const scale = Math.min(1, used / total);
      return parts.map((part) => ({ ...part, value: part.value * scale })).filter((part) => part.value > 0);
    }

    function formatShare(share) {
      return `${share > 0 && share < 0.05 ? '<0.1' : share.toFixed(1)}%`;
    }

    function fillContextPopover(pop) {
      const { view, used, windowSize, pct, threshold, isEstimate, interrupted, spent, cache, model, eff } = contextStats();
      const limit = eff.limit;
      pop.querySelector('.ctx-pct').textContent = `${Math.round(pct * 100)}%`;
      pop.querySelector('.ctx-mark').style.left = `${threshold * 100}%`;
      pop.querySelector('.ctx-used').textContent =
        `${window.UI.formatTokens(used)} / ${window.UI.formatTokens(windowSize)} tokens${isEstimate ? tr('（估算，含图片）') : ''}${interrupted ? tr('（中断前的最近记录）') : ''}`;

      pop.querySelector('.ctx-fill').style.width = `${pct * 100}%`;
      const format = window.UI.formatTokens;
      const spentEl = pop.querySelector('.ctx-spent');
      spentEl.hidden = !view;
      spentEl.textContent = tr('本会话累计消耗 {0} tokens', [format(spent)]);
      spentEl.title = Number.isFinite(spent) ? '' : tr('暂无会话累计用量');

      const cacheRate = pop.querySelector('.ctx-cache-rate');
      const cacheDetail = pop.querySelector('.ctx-cache-detail');
      const cacheUnreported = Boolean(cache && cache.reported === false);
      cacheRate.textContent = cacheUnreported ? tr('未报告')
        : cache ? formatShare(cache.cached / cache.input * 100) : '—';
      cacheDetail.textContent = cacheUnreported ? tr('上游没有返回缓存用量')
        : cache ? tr('命中 {0} / {1} 输入 tokens', [format(cache.cached), format(cache.input)])
          : tr('暂无缓存用量数据');

      const chart = pop.querySelector('.ctx-chart');
      const legend = pop.querySelector('.ctx-legend');
      legend.textContent = '';
      const parts = contextBreakdown(used);
      const segments = [];
      let stop = 0;
      for (const part of parts) {
        const share = part.value / used * 100;
        const next = Math.min(100, stop + share);
        segments.push(`${part.color} ${stop}% ${next}%`);
        stop = next;
        const row = h('div.ctx-leg', { title: `≈ ${format(Math.round(part.value))} tokens` });
        row.appendChild(h('i', { style: `background:${part.color}` }));
        row.appendChild(h('span', { text: part.label }));
        row.appendChild(h('b', { text: formatShare(share) }));
        legend.appendChild(row);
      }
      chart.style.backgroundImage = segments.length ? `conic-gradient(${segments.join(', ')})` : '';
      chart.querySelector('.ctx-chart-value').textContent = format(used);
      if (!parts.length) legend.appendChild(h('div.ctx-empty', { text: tr('暂无上下文用量') }));
      pop.querySelector('.ctx-note').textContent = tr("达到 {0}%（约 {1} tokens）时，CoCode 会自动压缩较早的对话。", [Math.round(threshold * 100), window.UI.formatTokens(limit)]);
      const sel = pop.querySelector('.ctx-thread-pct');
      if (sel) {
        const own = view ? threadPercent(view.id) : null;
        const global = S.settings.autoCompactPercent || 80;
        sel.disabled = !view;
        sel.innerHTML = '';
        sel.appendChild(h('option', { value: '', text: tr('跟随全局（{0}%）', [global]) }));
        for (const p of THREAD_PCTS) sel.appendChild(h('option', { value: String(p), text: `${p}%` }));
        sel.value = own ? String(own) : '';
        const hint = pop.querySelector('.ctx-thread-note');
        const native = view && view.meta && (view.meta.engine === 'claude' || view.meta.engine === 'gemini');
        hint.textContent = !eff.pending ? ''
          : native ? tr('Claude、Gemini 原生对话由引擎统一压缩，最高按全局 {0}% 执行。', [global])
            : tr('提高后的阈值在这个对话下次打开时生效，在那之前仍在约 {0} tokens 压缩。', [window.UI.formatTokens(eff.engine)]);
        hint.hidden = !hint.textContent;
      }
      const warn = pop.querySelector('.ctx-warn');
      if (warn) {
        warn.textContent = used < limit ? longContextHint(model, used, limit) : '';
        warn.hidden = !warn.textContent;
      }
      const running = isRunning();
      const btn = pop.querySelector('.ctx-compact');
      btn.disabled = !view || !view.resumed || running;
      btn.title = !view ? tr('开始会话后可用') : running ? tr('当前任务结束后可用') : '';
    }

    function openContextPopover({ pinned }) {
      clearTimeout(ringHoverTimer);
      ringPinned = ringPinned || pinned;
      if (ringPopover && ringPopover.isConnected) return;
      const content = h('div.ctx-pop', null,
        h('div.ctx-head', null, h('span', { text: tr('上下文窗口') }), h('span.ctx-pct')),
        h('div.ctx-bar', null, h('span.ctx-fill'), h('span.ctx-mark', { title: tr('自动压缩阈值') })),
        h('div.ctx-used'), h('div.ctx-spent', { hidden: true }),
        h('section.ctx-section', { 'aria-label': tr('上下文构成（估算）') },
          h('div.ctx-section-title', { text: tr('上下文构成（估算）') }),
          h('div.ctx-composition', null,
            h('div.ctx-chart', { 'aria-hidden': 'true' },
              h('div.ctx-chart-center', null, h('b.ctx-chart-value'), h('span', { text: 'tokens' }))),
            h('div.ctx-legend'))),
        h('section.ctx-section', { 'aria-label': tr('会话缓存命中率') },
          h('div.ctx-cache-head', null, h('span.ctx-section-title', { text: tr('会话缓存命中率') }), h('b.ctx-cache-rate')),
          h('div.ctx-cache-detail')),
        h('div.ctx-note'),
        h('div.ctx-warn', { hidden: true }));
      const pick = h('select.ctx-thread-pct', {
        onchange: (e) => {
          const view = S.views.get(S.activeThreadId);
          if (!view) return;
          const v = Number(e.target.value) || null;
          setThreadPercent(view.id, v);
          overAfterCompact.delete(view.id);
          fillContextPopover(ringPopover);
          renderContextRing();
          toast(v ? tr('本对话改为在 {0}% 压缩', [v]) : tr('本对话改回跟随全局阈值'), { timeout: 2500 });
          // Already over the new, lower point: compact now rather than after the next reply.
          if (!isRunning()) afterTurn(view.id);
        }
      });
      const note = content.querySelector('.ctx-note');
      content.insertBefore(h('label.ctx-thread', null, h('span', { text: tr('本对话压缩阈值') }), pick), note);
      content.insertBefore(h('div.ctx-thread-note', { hidden: true }), note);
      const actions = h('div.ctx-actions', null,
        h('button.btn.small.ctx-compact', { type: 'button', text: tr('立即压缩'), onclick: compactNow }),
        h('button.btn.small', { type: 'button', text: tr('全局设置'), onclick: () => { window.UI.closePopover(); window.Settings.open('provider'); } }));
      content.appendChild(actions);
      ringPopover = popover($('context-ring'), { content, align: 'end', placement: 'above', width: 304, className: 'ctx-popover' });
      if (!ringPopover) return;
      fillContextPopover(ringPopover);
      refreshContextUsage();
      ringPopover.addEventListener('mouseenter', () => clearTimeout(ringHoverTimer));
      ringPopover.addEventListener('mouseleave', scheduleRingClose);
    }

    /**
     * Ask the engine to re-measure the active thread. The Claude channel only
     * learns its context size from opencode's records, which it otherwise reads
     * when a turn ends — so the number could be a whole turn stale. The engine
     * answers by pushing `thread/tokenUsage/updated`, which re-renders the ring
     * and the open popover; no reply handling is needed here.
     */
    let usageRefreshing = null;
    function refreshContextUsage() {
      const threadId = S.activeThreadId;
      if (!threadId || usageRefreshing === threadId) return;
      usageRefreshing = threadId;
      api.rpc('thread/tokenUsage/refresh', { threadId })
        .catch(() => {})
        .finally(() => { if (usageRefreshing === threadId) usageRefreshing = null; });
    }

    function scheduleRingClose() {
      if (ringPinned) return;
      clearTimeout(ringHoverTimer);
      ringHoverTimer = setTimeout(() => {
        if (ringPopover && ringPopover.isConnected && !ringPinned) window.UI.closePopover();
      }, 220);
    }

    async function compactNow() {
      const view = S.views.get(S.activeThreadId);
      if (!view) return;
      window.UI.closePopover();
      try {
        await api.rpc('thread/compact/start', { threadId: view.id });
      } catch (err) {
        toast(tr("压缩失败：{0}", [err.message]), { kind: 'error' });
      }
    }

    function bindContextRing() {
      const ring = $('context-ring');
      ring.addEventListener('mouseenter', () => {
        clearTimeout(ringHoverTimer);
        ringHoverTimer = setTimeout(() => openContextPopover({ pinned: false }), 180);
      });
      ring.addEventListener('mouseleave', scheduleRingClose);
      // Keep the global "click outside closes" handler from treating the ring as outside.
      ring.addEventListener('mousedown', (e) => e.stopPropagation());
      ring.addEventListener('click', () => {
        if (ringPopover && ringPopover.isConnected && ringPinned) {
          ringPinned = false;
          window.UI.closePopover();
          return;
        }
        openContextPopover({ pinned: true });
      });
      document.addEventListener('mousedown', (e) => {
        if (!(ringPopover && ringPopover.contains(e.target))) ringPinned = false;
      });
      renderContextRing();
    }

    return { bindContextRing, forgetUsage, mergeUsage, startUsageTurn, finishUsageTurn, renderContextRing, storedUsage, threadConfig, afterTurn, threadPercent, setThreadPercent, longContextHint };
  };
})();
