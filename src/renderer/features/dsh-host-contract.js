'use strict';

/*
 * The DSH host contract for CoCode's own window.
 *
 * DSH theme plugins (dsh-claude-style, maid-atelier, …) never key on the
 * host's hashed class names: they read a small set of stable `data-*`
 * attributes, the same ones DSH's own contract module lists
 * (packages/contracts/src/dom.ts). CoCode's window has none of them, so a
 * theme's stylesheet loads but matches nothing.
 *
 * This module adds those attributes to the elements CoCode already draws:
 * the sidebar, the chat column, the composer and the rows of a turn. It never
 * changes a class, a style or the order of nodes — attributes only — so the
 * app behaves exactly as before when no theme is installed.
 *
 * Growth is handled by one MutationObserver: streaming replies add and replace
 * rows constantly, and a row that appears without its attributes would drop
 * out of the theme mid-turn.
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.dshHostContract = function ({ deps }) {
  const set = (el, name, value) => {
    if (!el) return;
    const text = String(value == null ? '' : value);
    if (el.getAttribute(name) !== text) el.setAttribute(name, text);
  };
  const setAll = (el, attrs) => {
    for (const [k, v] of Object.entries(attrs)) set(el, k, v);
  };

  /** Static frame: the parts that exist once, before any conversation. */
  function applyFrame() {
    const app = document.getElementById('app');
    const sidebar = document.getElementById('sidebar');
    const topbar = document.querySelector('.topbar');
    const row = document.querySelector('.content-row');
    const scroller = document.getElementById('transcript');
    const flow = document.getElementById('transcript-inner');
    const composer = document.getElementById('composer');
    const input = document.getElementById('prompt');
    const overlay = document.getElementById('mention-popup');
    const permission = document.getElementById('btn-permission');
    const activity = document.querySelector('.composer-right');
    const settings = document.getElementById('settings');

    if (app) setAll(app, { 'data-slot': 'root' });
    if (sidebar) setAll(sidebar, { 'data-slot': 'sidebar' });
    if (topbar) setAll(topbar, { 'data-slot': 'conversation.header' });
    if (row) setAll(row, { 'data-slot': 'conversation' });
    if (scroller) setAll(scroller, { 'data-conversation-scroll': '' });
    if (flow) setAll(flow, {
      'data-conversation-content': '',
      'data-chat-flow': '',
      'data-slot': 'conversation.chat.flow'
    });
    if (composer) setAll(composer, {
      'data-composer-seat': '',
      'data-composer-card': '',
      'data-composer-variant': 'default'
    });
    if (input) setAll(input, { 'data-composer-input': '' });
    if (overlay) setAll(overlay, { 'data-composer-overlay': '' });
    if (permission) setAll(permission, { 'data-slot': 'conversation.input.permission' });
    if (activity) setAll(activity, { 'data-slot': 'conversation.input.activity' });
    if (settings) setAll(settings, { 'data-slot': 'settings' });

    // The frame's own phase: DSH writes `hero` before a session is chosen and
    // `active` once one is on screen.
    const active = hasTurns();
    set(document.body, 'data-phase', active ? 'active' : 'hero');
    set(document.body, 'data-platform', /Mac/i.test(navigator.platform || '') ? 'mac' : 'windows');
  }

  /** One flow row: a turn, a user message or an assistant reply. */
  function applyRow(el) {
    if (!el || el.nodeType !== 1) return;
    if (el.classList.contains('turn')) {
      const id = el.getAttribute('data-turn') || '';
      setAll(el, {
        'data-chat-flow-key': id || 'turn',
        'data-chat-turn': id,
        'data-chat-flow-kind': 'turn-process'
      });
      for (const group of el.querySelectorAll('.work-group')) {
        setAll(group, { 'data-step-process': '', 'data-turn-process': '' });
        const body = group.querySelector('.work-body');
        if (body) setAll(body, { 'data-step-process-body': '', 'data-step-process-content': '' });
      }
      for (const node of el.querySelectorAll('.user-msg, .agent-msg')) {
        const key = node.getAttribute('data-item') || '';
        set(node, 'data-slot', 'conversation.chat.node');
        set(node, 'data-chat-flow-key', key || 'node');
        set(node, 'data-chat-turn', id);
        set(node, 'data-chat-flow-kind', node.classList.contains('user-msg') ? 'user' : 'assistant-step');
        if (node.classList.contains('agent-msg')) {
          set(node, 'data-chat-group-part', 'response');
          const md = node.querySelector('.md');
          if (md) {
            set(md, 'data-markdown-variant', '');
            if (node.classList.contains('streaming')) set(md, 'data-streaming', '');
            else set(md, 'data-streaming', null);
          }
        }
      }
      for (const think of el.querySelectorAll('.think-window')) {
        setAll(think, { 'data-variant': 'think', 'data-markdown-variant': '' });
        set(think, 'data-state', think.classList.contains('live') ? 'running' : 'done');
        set(think, 'data-streaming', think.classList.contains('live') ? '' : null);
      }
      for (const step of el.querySelectorAll('.think-step')) {
        set(step, 'data-disclosure-row', '');
        set(step, 'data-expandable', 'true');
        set(step, 'data-expanded', step.classList.contains('open') ? '' : null);
      }
      for (const rowEl of el.querySelectorAll('.activity-row')) {
        const callId = rowEl.getAttribute('data-call') || '';
        set(rowEl, 'data-chat-call-id', callId || 'call');
        set(rowEl, 'data-variant', 'others');
        set(rowEl, 'data-disclosure-row', '');
        if (rowEl.querySelector('.activity-head.expandable, .activity-body')) set(rowEl, 'data-expandable', 'true');
        set(rowEl, 'data-expanded', rowEl.querySelector('.activity-body') ? '' : null);
        set(rowEl, 'data-state', rowEl.querySelector('.spinner') ? 'running' : 'done');
        const tool = rowEl.getAttribute('data-tool');
        if (tool) set(rowEl, 'data-tool', tool);
      }
      for (const err of el.querySelectorAll('.turn-error')) set(err, 'data-state', 'error');
    }
    if (el.classList.contains('md')) set(el, 'data-markdown-variant', '');
  }

  function applyAll(root) {
    applyFrame();
    const scope = root && root.querySelectorAll ? root : document;
    if (scope !== document && scope.nodeType === 1) applyRow(scope);
    for (const el of scope.querySelectorAll('.turn, .md')) applyRow(el);
  }

  // The composer's variant follows the app's own state (hero on the start
  // screen, default once a thread is open).
  // A long conversation can hold thousands of rows; asking the DOM for the
  // first one on every streaming frame is what made switching the theme hitch.
  function hasTurns() {
    const inner = document.getElementById('transcript-inner');
    return Boolean(inner && inner.firstElementChild);
  }

  function syncVariant() {
    const composer = document.getElementById('composer');
    if (!composer) return;
    const active = hasTurns();
    set(composer, 'data-composer-variant', active ? 'default' : 'hero');
    set(document.body, 'data-phase', active ? 'active' : 'hero');
    // DSH's themes gate their dark rules on this attribute on <body>.
    const theme = document.documentElement.getAttribute('data-theme');
    const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
    if (dark) document.body.setAttribute('data-ds-dark-theme', '');
    else document.body.removeAttribute('data-ds-dark-theme');
  }

  let frame = 0;
  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      applyAll(document);
      syncVariant();
    });
  }

  function start() {
    applyAll(document);
    syncVariant();
    const observer = new MutationObserver((records) => {
      let touched = false;
      for (const rec of records) {
        if (rec.type === 'childList') {
          for (const node of rec.addedNodes) {
            if (node.nodeType !== 1) continue;
            applyRow(node);
            for (const el of node.querySelectorAll('.turn, .md')) applyRow(el);
            touched = true;
          }
        } else if (rec.type === 'attributes') {
          applyRow(rec.target);
          // data-theme flipping is an attribute change, not a child change;
          // without this data-ds-dark-theme lagged a whole switch behind.
          if (rec.target === document.documentElement || rec.target === document.body) syncVariant();
        }
      }
      if (touched) syncVariant();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'data-turn', 'data-item', 'data-call', 'data-tool']
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();

  return { refresh: schedule, applyFrame };
  };
})();
