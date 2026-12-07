'use strict';

/*
 * The part of DSH's `conversationEvents` service that a floating overlay needs.
 *
 * Plugins such as deepseek-harness-pets register a node definition
 * ({ match, start, update }) instead of listening to `session/event`
 * themselves. DSH's fold engine turns each event into a start / update for one
 * node key; the overlay never produces chat nodes (buildViewNode is null), so
 * only that routing has to be reproduced here.
 *
 * A match is { id, role } for exactly one event: `start` opens the node for
 * that id, `update` continues it. Events that match nothing are ignored — an
 * update is never folded into "the last open turn".
 *
 * Browser global: window.ConversationEvents. Node: module.exports.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ConversationEvents = api;
})(typeof self !== 'undefined' ? self : this, function () {
  function createConversationEvents(opts) {
    const onError = (opts && opts.onError) || (() => {});
    const defs = [];
    const contexts = new Map(); // definition -> Map(key -> { key, state })

    function register(def) {
      if (!def || typeof def.match !== 'function') return () => {};
      defs.push(def);
      contexts.set(def, new Map());
      return () => {
        const i = defs.indexOf(def);
        if (i >= 0) defs.splice(i, 1);
        contexts.delete(def);
      };
    }

    function dispatch(event) {
      if (!event || typeof event.type !== 'string') return;
      for (const def of defs) {
        let m;
        try {
          m = def.match(event);
        } catch (err) {
          onError(err, def, event);
          continue;
        }
        if (!m || m.id == null) continue;
        const key = String(m.id);
        const byKey = contexts.get(def);
        if (!byKey) continue;
        const match = Object.assign({}, m, { event });
        if (m.role === 'start') {
          const ctx = { key, state: undefined };
          byKey.set(key, ctx);
          try {
            ctx.state = def.start ? def.start(ctx, match) : undefined;
          } catch (err) {
            onError(err, def, event);
          }
        } else if (m.role === 'update') {
          const ctx = byKey.get(key);
          if (!ctx || typeof def.update !== 'function') continue;
          try {
            const next = def.update(ctx, match);
            if (next !== undefined) ctx.state = next;
          } catch (err) {
            onError(err, def, event);
          }
        }
      }
    }

    return { register, dispatch };
  }

  return { createConversationEvents };
});
