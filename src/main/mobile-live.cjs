'use strict';

const MAX_ITEMS = 160;
const MAX_DELTA = 20_000;

/** Copy the public part of a live native turn; runtime objects must stay on the desktop. */
function nativeLiveTurn(state, compactItem) {
  if (!state) return null;
  const open = new Set([...state.open.values()].map((item) => item.id));
  return {
    id: state.turnId, status: 'inProgress', startedAt: state.startedAt, model: state.model || '',
    items: state.items.slice(-MAX_ITEMS).map((raw) => {
      const item = compactItem(raw);
      return item && { ...item, streaming: open.has(item.id) };
    }).filter(Boolean)
  };
}

class LiveMobileTurns {
  constructor(compactItem) {
    this.turns = new Map();
    this.settled = new Map();
    this.compact = compactItem;
  }

  notification(method, params) {
    const { threadId, turnId, turn } = params;
    if (!threadId) return;
    if (method === 'turn/started' && turn?.id) {
      this.settled.delete(threadId);
      this.turns.set(threadId, { id: turn.id, startedAt: turn.startedAt || Date.now(), model: turn.model || '',
        status: 'inProgress', items: (turn.items || []).map(this.compact).filter(Boolean) });
      return;
    }
    if (method === 'thread/deleted') this.settled.delete(threadId);
    const current = this.turns.get(threadId);
    if (!current) return;
    if ((method === 'turn/completed' && (!turn?.id || current.id === turn.id)) || method === 'thread/deleted') {
      if (method === 'turn/completed') {
        const final = { ...current, status: turn?.status || 'completed', completedAt: turn?.completedAt || Date.now(),
          items: current.items.map((item) => ({ ...item, streaming: false })) };
        this.settled.delete(threadId);
        this.settled.set(threadId, { at: Date.now(), turn: final });
        if (this.settled.size > 32) this.settled.delete(this.settled.keys().next().value);
      }
      this.turns.delete(threadId);
      return;
    }
    if (current.id !== turnId) return;
    const id = params.item?.id || params.itemId;
    if (!id) return;
    const slot = current.items.findIndex((item) => item.id === id);
    const old = current.items[slot];
    let item;
    if (method === 'item/started' || method === 'item/completed') {
      const value = this.compact(params.item);
      if (!value) return;
      item = { ...old, ...value, streaming: method === 'item/started' };
      if (!value.text && old?.text) item.text = old.text;
      if (!value.output && old?.output) item.output = old.output;
    } else if (method === 'item/agentMessage/delta' || /item\/reasoning\/(?:summaryTextDelta|textDelta)$/.test(method)) {
      const type = method.includes('reasoning') ? 'reasoning' : 'agentMessage';
      // Only the prefix is retained for reconnects. Live delivery is separate.
      if (old?.streaming && old.type === type && old.text?.length === MAX_DELTA) return;
      item = { ...old, id, type,
        text: ((old?.text || '') + String(params.delta || '')).slice(0, MAX_DELTA), streaming: true };
    } else if (method === 'item/commandExecution/outputDelta' && old) {
      item = { ...old, output: ((old.output || '') + String(params.delta || '')).slice(-8000) };
    }
    if (!item) return;
    if (slot >= 0) current.items[slot] = item;
    else if (current.items.length < MAX_ITEMS) current.items.push(item);
  }

  get(threadId) {
    const turn = this.turns.get(threadId);
    return turn ? { ...turn, items: turn.items.slice() } : null;
  }

  recentlySettled(threadId) {
    const entry = this.settled.get(threadId);
    if (!entry) return null;
    if (Date.now() - entry.at < 30_000) return entry.turn;
    this.settled.delete(threadId);
    return null;
  }
}

module.exports = { LiveMobileTurns, nativeLiveTurn };
