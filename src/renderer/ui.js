'use strict';

/* Shared DOM helpers, icons, popovers, dialogs and toasts. */
(function () {
  const esc = window.Markdown.escapeHtml;

  function $(id) {
    return document.getElementById(id);
  }

  /** h('div.cls1.cls2', {attr}, ...children) */
  /**
   * Listeners are kept on the element (`__on<type>`) behind one dispatcher, so
   * morph() can hand an updated element the handlers of its freshly built twin.
   */
  function on(node, type, fn) {
    const key = `__on${type}`;
    if (!node[key]) node.addEventListener(type, (e) => { const f = node[key]; if (f) return f.call(node, e); });
    node[key] = fn;
  }

  // Keyed children are matched by these attributes instead of by position.
  const MORPH_KEYS = ['data-item', 'data-turn', 'data-key', 'data-peer-message'];
  function keyOf(node) {
    if (node.nodeType === 1) {
      for (const name of MORPH_KEYS) {
        const key = node.getAttribute(name);
        if (key !== null) return key || null;
      }
    }
    return null;
  }
  const stripDelay = (s) => (s || '').replace(/animation-delay:[^;]*;?/g, '').trim();

  /**
   * Update `a` in place to look like `b` (a freshly rendered copy). Unchanged nodes
   * are kept, so hover, text selection, images and running animations survive
   * streaming re-renders.
   */
  function morph(a, b) {
    if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) {
      fillShells(b);
      a.replaceWith(b);
      return b;
    }
    if (a.nodeType === 3 || a.nodeType === 8) {
      if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue;
      return a;
    }
    if (a.nodeType !== 1) return a;
    // Attributes. A changed animation-delay alone is ignored: the running animation already has its timing.
    // A control holding a transient visual state (a copy button's check) reserves
    // its attributes until its own timer releases them.
    const held = a.__heldAttrs;
    for (const { name } of [...a.attributes]) if (!b.hasAttribute(name) && !held?.has(name)) a.removeAttribute(name);
    for (const { name, value } of [...b.attributes]) {
      if (held?.has(name)) continue;
      const cur = a.getAttribute(name);
      if (cur === value) continue;
      if (name === 'style' && stripDelay(cur) === stripDelay(value) && a.classList.contains('enter') === b.classList.contains('enter')) continue;
      a.setAttribute(name, value);
    }
    for (const k of Object.keys(b)) if (k.startsWith('__on')) a[k] = b[k];
    for (const k of Object.keys(a)) if (k.startsWith('__on') && !(k in b)) a[k] = null;
    // Form fields keep what the user typed.
    if (a.nodeName === 'TEXTAREA' || a.nodeName === 'INPUT') return a;
    // A subtree built from identical source (rendered markdown, a command's
    // output) is already correct; walking it node by node every streaming frame
    // is what made a long turn feel stuck. The signature travels with the node.
    // A streaming Markdown node may carry just the still-changing tail.
    // Only reuse the exact parser checkpoint installed on this live node.
    let skip = 0;
    if (b.__prefix) {
      if (a.__stable === b.__prefix && a.childNodes.length > b.__prefix.count) skip = b.__prefix.count;
      else fillShells(b);
    } else if (b.__mdStableCount > 0) {
      const count = b.__mdStableCount;
      let rows = a.childNodes.length >= count;
      for (let i = 0; rows && i < count; i++) rows = a.childNodes[i].nodeName === 'TR';
      if (rows) skip = count;
      else if (a.nodeName === 'TBODY') {
        a.innerHTML = (b.__mdStableHtml || '') + (b.__mdTailHtml || '');
        return a;
      } else fillShells(b);
    }
    if (a.__stable || b.__stable) a.__stable = b.__stable;
    if (b.__sig !== undefined) {
      if (a.__sig === b.__sig) return a;
      // An empty shell (see activityRow) only makes sense against its twin;
      // anywhere else, fill it from the signature instead of blanking `a`.
      if (b.__shell === 'morph') {
        // A changing label can contain a transition already running on the
        // live node. Parse only the changed shell, then reconcile its children.
        fillShells(b);
      } else if (b.__shell) {
        a.innerHTML = b.__sig;
        a.__sig = b.__sig;
        return a;
      }
      a.__sig = b.__sig;
    } else if (a.__sig !== undefined) {
      a.__sig = undefined;
    }
    // Most streaming updates leave siblings in place. Patch the matching
    // prefix directly, then build the key map only for a changed suffix.
    let oldChild = skip ? a.childNodes[skip] : a.firstChild;
    let newChild = b.firstChild;
    const tail = a.__fadeTail;
    if (tail) a.__fadeTail = undefined;
    let tokenIndex = 0;
    while (oldChild && newChild) {
      if (b.__fadeRuns && newChild.__fadeRun) {
        // A single incoming text node represents several live animation spans.
        const { tokens, className } = newChild.__fadeRun;
        // A growing paragraph can have hundreds of spans. Compare the last
        // run in JS and touch only its unfinished word and the new spans.
        // Any structural change or edit goes through normal reconciliation.
        const first = oldChild;
        if (!newChild.nextSibling && first === tail?.first && a.lastChild === tail.last &&
            tail.className === className && tail.tokens.length <= tokens.length &&
            a.childNodes.length === skip + tail.tokens.length) {
          const last = tail.tokens.length - 1;
          let i = 0;
          while (i < last && tokens[i] === tail.tokens[i]) i++;
          if (i === last) {
            oldChild = tail.last;
            tokenIndex = last;
            skip += last;
          }
        }
        while (tokenIndex < tokens.length && oldChild?.className === className) {
          const text = oldChild.firstChild;
          if (text?.nodeType !== 3 || text.nextSibling) break;
          if (text.nodeValue !== tokens[tokenIndex]) text.nodeValue = tokens[tokenIndex];
          oldChild = oldChild.nextSibling;
          tokenIndex++;
          skip++;
        }
        if (!oldChild && !newChild.nextSibling && tokenIndex) {
          if (tokenIndex < tokens.length) a.append(...fadeSpans(newChild.__fadeRun, tokenIndex));
          a.__fadeTail = { first, last: a.lastChild, tokens, className };
          return a;
        }
        if (tokenIndex < tokens.length) break;
        tokenIndex = 0;
      } else {
        if (oldChild.nodeName !== newChild.nodeName || keyOf(oldChild) !== keyOf(newChild)) break;
        morph(oldChild, newChild);
        oldChild = oldChild.nextSibling;
        skip++;
      }
      newChild = newChild.nextSibling;
    }
    if (!oldChild && !newChild) return a;
    const oldKids = skip ? Array.prototype.slice.call(a.childNodes, skip) : [...a.childNodes];
    const newKids = [];
    for (let child = newChild; child; child = child.nextSibling) {
      if (child.__fadeRun) {
        newKids.push(...fadeSpans(child.__fadeRun, tokenIndex));
        tokenIndex = 0;
      } else newKids.push(child);
    }
    const byKey = new Map();
    const unkeyed = [];
    for (const n of oldKids) {
      const k = keyOf(n);
      if (k !== null) byKey.set(k, n);
      else unkeyed.push(n);
    }
    // Pair every new child with an old one first, drop the unpaired old ones, then
    // place in order: kept nodes are never moved, which would restart their animations.
    let u = 0;
    const pairs = newKids.map((nb) => {
      const k = keyOf(nb);
      if (k !== null) {
        const m = byKey.get(k) || null;
        byKey.delete(k);
        return m;
      }
      if (unkeyed[u] && unkeyed[u].nodeName === nb.nodeName) return unkeyed[u++];
      return null;
    });
    const kept = new Set(pairs.filter(Boolean));
    for (const n of oldKids) if (!kept.has(n)) n.remove();
    newKids.forEach((nb, i) => {
      const match = pairs[i];
      const ref = a.childNodes[skip + i] || null;
      if (match) {
        if (match !== ref) a.insertBefore(match, ref);
        morph(match, nb);
      } else {
        fillShells(nb);
        a.insertBefore(nb, ref);
      }
    });
    while (a.childNodes.length > skip + newKids.length) a.lastChild.remove();
    return a;
  }

  function deferFade(text, tokens, className) {
    text.__fadeRun = { tokens, className };
    (text.parentNode.__fadeRuns ??= []).push(text);
  }

  function fadeSpans({ tokens, className }, i = 0) {
    const spans = [];
    for (; i < tokens.length; i++) {
      const span = document.createElement('span');
      span.className = className;
      span.textContent = tokens[i];
      spans.push(span);
    }
    return spans;
  }

  /** A shell that lands without a partner gets its real content after all. */
  function fillShells(node) {
    if (node.nodeType !== 1) return;
    if (node.__mdStableHtml !== undefined) {
      if (node.__mdStableHtml) node.insertAdjacentHTML('afterbegin', node.__mdStableHtml);
      node.__mdStableCount = undefined;
      node.__mdStableHtml = undefined;
      node.__mdTailHtml = undefined;
    }
    if (node.__fadeRuns) {
      for (const text of node.__fadeRuns) text.replaceWith(...fadeSpans(text.__fadeRun));
      node.__fadeRuns = undefined;
    }
    if (node.__prefix) {
      node.insertAdjacentHTML('afterbegin', node.__prefix.html);
      node.__prefix = undefined;
    }
    if (node.__shell) {
      node.innerHTML = node.__sig;
      node.__shell = false;
      return;
    }
    for (const child of node.children) fillShells(child);
  }

  function h(tag, attrs, ...children) {
    const [name, ...classes] = tag.split('.');
    const node = document.createElement(name || 'div');
    if (classes.length) node.className = classes.join(' ');
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'html') node.innerHTML = v;
        else if (k === 'text') node.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') on(node, k.slice(2), v);
        else if (k === 'class') node.className += ` ${v}`;
        else node.setAttribute(k, v === true ? '' : v);
      }
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return node;
  }

  const ICONS = {
    chevron: '<path d="m6 9 6 6 6-6"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    plug: '<path d="M9 3v4M15 3v4"/><path d="M6.5 7h11v3.5a5.5 5.5 0 0 1-11 0z"/><path d="M12 16v5"/>',
    agents: '<circle cx="8" cy="8" r="3"/><circle cx="17" cy="10" r="2.5"/><path d="M3 19c0-3 2.2-5 5-5s5 2 5 5"/><path d="M14 18.5c.3-2.3 1.6-3.8 3-3.8 1.9 0 3.5 1.6 4 4.3"/>',
    chevronRight: '<path d="m9 6 6 6-6 6"/>',
    chevronLeft: '<path d="m15 6-6 6 6 6"/>',
    play: '<path d="m7 4 12 8-12 8z"/>',
    pause: '<path d="M8 5v14M16 5v14"/>',
    arrowUp: '<path d="M12 19V5M5 12l7-7 7 7"/>',
    cornerUpLeft: '<path d="m9 5-5 5 5 5M4 10h10a5 5 0 0 1 5 5v4"/>',
    panelRight: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
    panelLeft: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/>',
    more: '<path d="M5 12h.01M12 12h.01M19 12h.01"/>',
    message: '<path d="M21 12a8 8 0 0 1-8 8H8l-5 3V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8z"/>',
    sideChat: '<path d="M7 4h10a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4h-7l-5 3v-3.5A4 4 0 0 1 3 14V8a4 4 0 0 1 4-4Z"/><path d="M15 4v14"/>',
    check: '<path d="M5 12.5 10 17 19 7"/>',
    terminal: '<path d="m4 17 6-6-6-6"/><path d="M12 19h8"/>',
    file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.6"/><path d="M10.5 5.2h3"/>',
    share: '<circle cx="18" cy="5" r="2.6"/><circle cx="6" cy="12" r="2.6"/><circle cx="18" cy="19" r="2.6"/><path d="m8.4 10.7 7.2-4.2M8.4 13.3l7.2 4.2"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z"/>',
    tool: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    folderOpen: '<path d="M3 8V6a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v1"/><path d="M3 8h18l-2 10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>',
    download: '<path d="M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4"/>',
    openWindow: '<rect x="3" y="7" width="14" height="14" rx="2"/><path d="M12 3h9v9M21 3l-9 9"/>',
    expand: '<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/>',
    broadcast: '<path d="M4 10v4a1 1 0 0 0 1 1h3l10 4V5L8 9H5a1 1 0 0 0-1 1Z"/><path d="m8 15 1.7 5h2.8l-1.8-4M21 10l1-1m-1 5 1 1"/>',
    external: '<path d="M13 4h7v7m0-7-9 9"/><path d="M10 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4"/>',
    archive: '<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/>',
    alert: '<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17v.5"/>',
    shield: '<path d="M12 3l7 3v6c0 4.5-3 7.7-7 9-4-1.3-7-4.5-7-9V6z"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    shieldOff: '<path d="M12 3l7 3v6c0 4.5-3 7.7-7 9-4-1.3-7-4.5-7-9V6z"/><path d="M4 4l16 16"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    brain: '<path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 3 3h0a3 3 0 0 0 3-3V7a3 3 0 0 0-3-3z"/><path d="M15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-3 3 3 3 0 0 1-3-3"/>',
    list: '<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>',
    pin: '<path d="M9 3h6l-1 7 3 3v2H7v-2l3-3z"/><path d="M12 17v4"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M16 7l2 2M18 5l2 2"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
    logo: '<path d="m4 17 6-6-6-6"/><path d="M12 19h8"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.4L21 8"/><path d="M21 3v5h-5"/>',
    pencil: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    branch: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 7v10M18 10c0 4-6 3-12 7"/>',
    cap: '<path d="M2 9l10-5 10 5-10 5z"/><path d="M6 11v5c0 1.5 2.7 3 6 3s6-1.5 6-3v-5"/><path d="M22 9v6"/>',
    book: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 21V5M8 7h7"/>',
    briefcase: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M3 13h18"/>',
    code: '<path d="m8 8-5 4 5 4M16 8l5 4-5 4M14 4l-4 16"/>',
    flask: '<path d="M9 3h6M10 3v6L4.5 18.5A1.7 1.7 0 0 0 6 21h12a1.7 1.7 0 0 0 1.5-2.5L14 9V3"/><path d="M7 15h10"/>',
    megaphone: '<path d="M3 10v4a1 1 0 0 0 1 1h3l8 5V4L7 9H4a1 1 0 0 0-1 1z"/><path d="M18.5 8.5a5 5 0 0 1 0 7"/>',
    coins: '<ellipse cx="9" cy="7" rx="6" ry="3"/><path d="M3 7v5c0 1.7 2.7 3 6 3s6-1.3 6-3V7"/><path d="M9 15v2c0 1.7 2.7 3 6 3s6-1.3 6-3v-5c0-1.7-2.7-3-6-3"/>',
    palette: '<path d="M12 3a9 9 0 1 0 0 18c1.4 0 2-1 2-2s-1-1.5-1-2.5 1-1.5 2-1.5h2a4 4 0 0 0 4-4c0-4.4-4-8-9-8z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10.5" cy="7.5" r="1"/><circle cx="15" cy="8" r="1"/>',
    users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.5 3.4-5.5 6.5-5.5s5.7 2 6.5 5.5"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.8c2 .7 3.2 2.5 3.6 5.2"/>',
    sparkle: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 16l.7 1.8L21.5 18.5l-1.8.7L19 21l-.7-1.8-1.8-.7 1.8-.7z"/>',
    pen: '<path d="M14 4l6 6-11 11H3v-6z"/><path d="M12 6l6 6"/>',
    chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
    slides: '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M12 16v4M8 20h8M7 12l3-3 2 2 4-4"/>',
    bolt: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
    bell: '<path d="M18 15V10a6 6 0 1 0-12 0v5l-2 3h16z"/><path d="M10 21h4"/>',
    wecom: '<path d="M17.45 9.65C16.85 6.52 13.75 4.2 10.05 4.2 5.88 4.2 2.5 7.1 2.5 10.7c0 1.93.98 3.66 2.63 4.87L4.9 18.45 7.65 16.86c.98.28 2.02.39 3.1.3"/>' +
      [0, 90, 180, 270].map((angle) => `<path fill="currentColor" stroke="none" transform="rotate(${angle} 17.25 16.5)" d="M17.25 14.3a1.2 1.2 0 1 1 1.2-1.2c0 .54.28 1 .66 1.38a.34.34 0 0 1-.48.48c-.38-.38-.84-.66-1.38-.66Z"/>`).join(''),
    sheetRun: '<path d="M9 9v10.5H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v3H3.5"/><path d="M13.5 12.5l7 4-7 4Z"/>',
    paperPlane: '<path d="M3.5 10.5 20.5 3.5 13.5 20.5 11 13ZM11 13l4.5-4.5"/>',
    feather: '<path d="M7 17C6 14 7 10.5 10 8S16.5 4.5 20 4C19 12 15.5 18 7 17Z"/><path d="M4 20 14 10"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3.6 7.4 12 13l8.4-5.6"/>',
    calendar: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M8 3v4m8-4v4M4.5 10h15"/>',
    cloud: '<path d="M7.5 18.5a4.5 4.5 0 0 1 0-9C8 7.15 9.65 5.5 12 5.5A5 5 0 0 1 17 10.5a4 4 0 0 1 0 8Z"/>',
    sheetHeader: '<rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M4 10h16M10 10.5v8"/>',
    fileText: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6m-6 3.5h4"/>',
    mailOpen: '<path d="M5 11V6a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v5M3 10l9 4.5 9-4.5v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    inbox: '<path d="M3 13l3-8h12l3 8v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 13h5l2 3h4l2-3h5"/>',
    pageTurn: '<path d="M12 20H7a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v7zM12 20v-5a2 2 0 0 1 2-2h5"/>',
    board: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M8 9v4m4-4v6m4-6v2"/>',
    hash: '<path d="M10 4 7 20M17 4l-3 16M5 9h15M4 15h15"/>',
    messageDots: '<path d="M6 5h12a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3h-7l-5 3v-3a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3Z"/><path d="M8 11h.01m4 0h.01m4 0h.01"/>',
    database: '<ellipse cx="12" cy="7" rx="7" ry="3"/><path d="M5 7v10c0 1.7 3.1 3 7 3s7-1.3 7-3V7M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3"/>',
    pulse: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
    penTool: '<path d="M4 20 6 9l8-3 4 4-3 8zM4 20l6.5-6.5M16 3l5 5"/><circle cx="12" cy="12" r="2.121320343559643"/>',
    cube: '<path d="M12 3 20 7.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9"/>',
    paragraph: '<path d="M5 5h14M8 10h11M5 15h14M5 20h8"/>',
    stamp: '<path d="M9 14v-2c0-2-1-3.5-1-5a4 4 0 0 1 8 0c0 1.5-1 3-1 5v2M4 17a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3M5 20h14"/>',
    receipt: '<path d="M5 4h14v16l-3.5-2L12 20l-3.5-2L5 20zM9 9h6m-6 4h4"/>',
    mindMap: '<circle cx="5.5" cy="12" r="2.5"/><circle cx="18.5" cy="6" r="2.5"/><circle cx="18.5" cy="18" r="2.5"/><path d="M8 12h1.5c3.5 0 2.5-6 6.5-6M9.5 12c3.5 0 2.5 6 6.5 6"/>',
    bookmark: '<path d="M6 20V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v15l-6-4z"/>',
    table: '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4.5 12h15M10 5.5v13"/>',
    windows: '<rect x="3" y="8" width="13" height="12" rx="2"/><path d="M8 7.5V6a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.5"/>',
    appGrid: '<rect x="4" y="4" width="6" height="6" rx="1.5"/><rect x="14" y="4" width="6" height="6" rx="1.5"/><rect x="4" y="14" width="6" height="6" rx="1.5"/><rect x="14" y="14" width="6" height="6" rx="1.5"/>',
    hourglass: '<path d="M6 4h12M6 20h12M7 4c0 4 2 5.5 5 8-3 2.5-5 4-5 8M17 4c0 4-2 5.5-5 8 3 2.5 5 4 5 8"/>',
    userPlus: '<circle cx="9" cy="8" r="3.5"/><path d="M3 20a6.5 6.5 0 0 1 12 0M18 9v6m-3-3h6"/>',
    reload: '<path d="M4 9C6.2 3.3 13.7 1.7 18 6l2 2M20 3v5h-5M20 15c-2.2 5.7-9.7 7.3-14 3l-2-2M4 21v-5h5"/>',
    scan: '<path d="M4 9V6a2 2 0 0 1 2-2h3m6 0h3a2 2 0 0 1 2 2v3M4 15v3a2 2 0 0 0 2 2h3m6 0h3a2 2 0 0 0 2-2v-3M5 12h14"/>',
    bookOpen: '<path d="M12 6C9.5 4.5 6.5 4 3 5v13c3.5-1 6.5-.5 9 1 2.5-1.5 5.5-2 9-1V5c-3.5-1-6.5-.5-9 1ZM12 6v13"/>',
    layout: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M10 4.5v15M10.5 12h10"/>'
  };

  function icon(name, cls) {
    return `<svg class="ic${cls ? ` ${cls}` : ''}" viewBox="0 0 24 24">${ICONS[name] || ''}</svg>`;
  }

  // ---- Popover menus --------------------------------------------------------

  let openPopover = null;
  let openAnchor = null;
  let lastClosed = { anchor: null, at: 0 };

  function closePopover() {
    if (!openPopover) return false;
    const pop = openPopover;
    lastClosed = { anchor: openAnchor, at: Date.now() };
    openPopover = null;
    openAnchor = null;
    pop.classList.add('leaving');
    pop.style.pointerEvents = 'none';
    setTimeout(() => pop.remove(), motionReduced() ? 0 : 140);
    return true;
  }

  // Resolve once for both CSS and scripted animations. Only an explicit
  // full-motion choice overrides the OS; power saving is temporary.
  const systemMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  let motionPreference = 'system';

  // A single, demand-driven clock for CoCode's visual updates. Keep native
  // timestamps (not frame counts) so scrolling and easing take the same time
  // at either rate. Never patch the browser's rAF or wake an idle window.
  function createFrameClock(request, cancel) {
    const waiting = new Map();
    let fps = 120, hidden = false, next = -Infinity, scheduled = null, serial = 0;
    function arm() {
      if (!hidden && scheduled === null && waiting.size) scheduled = request(flush);
    }
    function flush(now) {
      scheduled = null;
      if (hidden) return;
      if (now + 0.25 < next) return arm();
      const interval = 1000 / fps;
      // Carry fractional overshoot on 90/144/165 Hz panels; don't catch up
      // missed frames after a slow task or a long idle period.
      next = (now - next >= interval ? now : next) + interval;
      for (const id of [...waiting.keys()]) {
        const callback = waiting.get(id);
        if (!callback) continue;
        waiting.delete(id);
        try { callback(now); } catch (err) { window.reportError(err); }
      }
    }
    function disarm() {
      if (scheduled !== null) cancel(scheduled);
      scheduled = null;
    }
    return {
      get fps() { return fps; },
      get hidden() { return hidden; },
      setLimited(limited) {
        const target = limited ? 60 : 120;
        if (fps !== target) { fps = target; next = -Infinity; }
      },
      setHidden(value) {
        if (hidden === value) return;
        hidden = value;
        next = -Infinity;
        if (hidden) disarm();
        else arm();
      },
      requestAnimationFrame(callback) {
        const id = ++serial;
        waiting.set(id, callback);
        arm();
        return id;
      },
      cancelAnimationFrame(id) {
        if (waiting.delete(id) && !waiting.size) disarm();
      }
    };
  }
  const frames = createFrameClock((fn) => window.requestAnimationFrame(fn), (id) => window.cancelAnimationFrame(id));
  const refreshLimited = (settings) => settings.powerSaving ? settings.powerSavingRefreshLimit !== false : settings.limitRefreshRate === true;

  function syncMotion() {
    const reduced = motionPreference === 'reduced' || (motionPreference !== 'full' && systemMotion?.matches);
    const mode = reduced ? 'reduced' : 'full';
    const root = document.documentElement;
    if (root.dataset.motion !== mode) root.dataset.motion = mode;
  }

  function applyMotion(settings) {
    frames.setLimited(refreshLimited(settings));
    motionPreference = settings.powerSaving ? 'reduced' : settings.motionPreference || 'system';
    syncMotion();
  }

  // Conversation text size, shared by the transcript, thinking blocks, the
  // composer and the Settings preview. Matches main/settings.cjs (12–20 px).
  const FONT_SIZE_LIMITS = Object.freeze({ min: 12, max: 20, defaultValue: 14 });
  function normalizeFontSize(value) {
    const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
    if (!Number.isFinite(n)) return FONT_SIZE_LIMITS.defaultValue;
    return Math.min(FONT_SIZE_LIMITS.max, Math.max(FONT_SIZE_LIMITS.min, Math.round(n)));
  }

  function applyFontSize(settings) {
    const size = normalizeFontSize(settings && settings.fontSize);
    document.documentElement.style.setProperty('--chat-font-size', `${size}px`);
  }

  systemMotion?.addEventListener?.('change', syncMotion);

  function motionReduced() {
    const mode = document.documentElement.dataset.motion;
    return mode ? mode === 'reduced' : Boolean(systemMotion?.matches);
  }

  /** Highest z-index among the anchor's positioned ancestors. */
  function layerOf(anchor) {
    let top = 0;
    for (let el = anchor; el && el !== document.body; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.position === 'static') continue;
      const z = parseInt(style.zIndex, 10);
      if (z > top) top = z;
    }
    return top;
  }

  /**
   * Show a menu anchored to `anchor`.
   * items: [{label, sub?, icon?, checked?, danger?, disabled?, onClick}] | 'separator' | {header}
   * Or pass `content` (a Node) for a custom popover body.
   * Clicking the same anchor again toggles the popover closed.
   */
  function popover(anchor, { items, content, align = 'start', placement = 'below', width, className, warm } = {}) {
    if (warm) {
      // Render once off-screen so the first real opening skips cold style/glyph work.
      if (openPopover) return null;
      const pop = h('div.popover', { class: className, style: 'visibility:hidden;left:-9999px;top:0;animation:none' });
      if (width) pop.style.width = `${width}px`;
      if (content) pop.appendChild(content);
      document.getElementById('popover-layer').appendChild(pop);
      void pop.offsetHeight;
      requestAnimationFrame(() => requestAnimationFrame(() => pop.remove()));
      return null;
    }
    if (lastClosed.anchor === anchor && Date.now() - lastClosed.at < 250) return null;
    if (openPopover) {
      openPopover.remove();
      openPopover = null;
    }
    const pop = h('div.popover', { role: 'menu', class: className });
    if (width) pop.style.width = `${width}px`;
    if (content) pop.appendChild(content);
    for (const item of items || []) {
      if (item === 'separator') {
        pop.appendChild(h('div.menu-sep'));
      } else if (item.header) {
        pop.appendChild(h('div.menu-header', { text: item.header }));
      } else {
        const btn = h('button.menu-item', {
          type: 'button',
          disabled: item.disabled,
          class: [item.danger && 'danger', item.checked && 'checked'].filter(Boolean).join(' '),
          onclick: (e) => {
            e.stopPropagation();
            closePopover();
            item.onClick && item.onClick();
          }
        });
        btn.innerHTML = `${item.icon ? icon(item.icon) : ''}<span class="menu-text"><span class="menu-label">${esc(item.label)}</span>${item.sub ? `<span class="menu-sub">${esc(item.sub)}</span>` : ''}</span>${item.checked ? icon('check', 'menu-check') : ''}`;
        pop.appendChild(btn);
      }
    }
    document.getElementById('popover-layer').appendChild(pop);
    openPopover = pop;
    openAnchor = anchor;
    // A menu opened from inside a dialog or other overlay must sit above it.
    const host = layerOf(anchor);
    if (host >= (parseInt(getComputedStyle(pop).zIndex, 10) || 0)) pop.style.zIndex = String(host + 1);

    const r = anchor.getBoundingClientRect();
    const pr = pop.getBoundingClientRect();
    let left = align === 'end' ? r.right - pr.width : r.left;
    left = Math.max(8, Math.min(left, window.innerWidth - pr.width - 8));
    pop.style.left = `${left}px`;
    const spaceAbove = r.top - 14;
    const spaceBelow = window.innerHeight - r.bottom - 14;
    const above = placement === 'above' ? (pr.height <= spaceAbove || spaceAbove > spaceBelow) : (pr.height > spaceBelow && spaceAbove > spaceBelow);
    if (above) {
      // Anchor the bottom edge so content changes (e.g. filtering) keep it attached.
      pop.style.bottom = `${window.innerHeight - r.top + 6}px`;
      pop.style.maxHeight = `${spaceAbove}px`;
    } else {
      pop.style.top = `${r.bottom + 6}px`;
      pop.style.maxHeight = `${spaceBelow}px`;
    }
    pop.style.transformOrigin = `${align === 'end' ? 'right' : 'left'} ${above ? 'bottom' : 'top'}`;
    pop.classList.add(above ? 'from-below' : 'from-above');
    return pop;
  }

  document.addEventListener('mousedown', (e) => {
    if (openPopover && !openPopover.contains(e.target)) closePopover();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePopover();
  });

  // ---- Dialogs --------------------------------------------------------------

  function dialog({ title, body, confirmText = window.I18N.t('确定'), cancelText = window.I18N.t('取消'), danger = false, input, checkbox, content, choices }) {
    return new Promise((resolve) => {
      const overlay = h('div.dialog-overlay');
      const field = input ? h('input.text-input', { type: 'text', value: input.value || '', placeholder: input.placeholder || '' }) : null;
      let checkboxEl = null;
      let checkboxRow = null;
      if (checkbox && checkbox.label) {
        checkboxEl = h('input', { type: 'checkbox' });
        if (checkbox.checked) checkboxEl.checked = true;
        checkboxRow = h('label.dialog-checkbox', null, checkboxEl, h('span', { text: checkbox.label }));
      }
      let done = false;
      const finish = (ok, choiceValue) => {
        if (done) return;
        done = true;
        overlay.classList.add('leaving');
        setTimeout(() => overlay.remove(), motionReduced() ? 0 : 160);
        // A choice dialog always reports which button was used (null when the
        // user dismissed it), so callers can treat "closed" differently from
        // "cancelled" and still read the checkbox.
        if (choices) {
          return resolve({ ok: Boolean(choiceValue), choice: choiceValue ?? null, checked: checkboxEl ? checkboxEl.checked : false });
        }
        if (!ok) return resolve(null);
        if (checkboxEl) {
          return resolve({ ok: true, value: field ? field.value : true, checked: checkboxEl.checked });
        }
        resolve(field ? field.value : true);
      };
      const actions = choices && choices.length
        ? choices.map((c) => h(`button.btn${c.primary ? '.primary' : ''}${c.danger ? '.danger' : ''}`, {
          type: 'button',
          text: c.label,
          onclick: () => finish(true, c.value)
        }))
        : [
          h('button.btn', { type: 'button', text: cancelText, onclick: () => finish(false) }),
          h(`button.btn.${danger ? 'danger' : 'primary'}`, { type: 'button', text: confirmText, onclick: () => finish(true) })
        ];
      const card = h('div.dialog',
        null,
        h('h3', { text: title }),
        body ? h('p.dialog-body', { text: body }) : null,
        content || null,
        field,
        checkboxRow,
        h('div.dialog-actions', null, ...actions)
      );
      overlay.appendChild(card);
      overlay.addEventListener('mousedown', (e) => {
        if (e.target === overlay) finish(false);
      });
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          if (choices && choices.length) finish(true, (choices.find((c) => c.primary) || choices[0]).value);
          else finish(true);
        }
        if (e.key === 'Escape') finish(false);
      });
      document.body.appendChild(overlay);
      (field || card.querySelector('.btn.primary, .btn.danger')).focus();
      if (field) field.select();
    });
  }

  // ---- Toasts ---------------------------------------------------------------

  // Toasts stack: the newest in front, up to two older ones peeking behind it.
  // Hovering the stack spreads it out and pauses every dismiss timer.
  const toasts = [];
  let toastsExpanded = false;

  function layoutToasts() {
    let offset = 0;
    const front = toasts.find((t) => !t.leaving);
    if (front) {
      // It may have been a card behind before; measure its natural size.
      front.el.style.width = '';
      front.el.style.height = '';
    }
    const frontWidth = front ? front.el.offsetWidth : 0;
    const frontHeight = front ? front.el.offsetHeight : 0;
    toasts.forEach((t, i) => {
      const el = t.el;
      let y;
      let scale = 1;
      let opacity = 1;
      const behind = !toastsExpanded && i > 0;
      if (toastsExpanded) {
        y = offset;
        offset += el.offsetHeight + 8;
      } else {
        y = Math.min(i, 2) * 8;
        scale = 1 - Math.min(i, 2) * 0.05;
        opacity = i < 3 ? 1 : 0;
      }
      // Cards behind the front one take its width and hide their text, so only
      // a clean edge peeks out under it.
      el.style.width = behind && frontWidth ? `${frontWidth}px` : '';
      el.style.height = behind && frontHeight ? `${frontHeight}px` : '';
      el.classList.toggle('behind', behind);
      el.style.zIndex = String(100 - i);
      el.style.opacity = t.leaving ? '0' : String(opacity);
      el.style.transform = `translate(-50%, ${t.leaving ? y - 8 : y}px) scale(${t.leaving ? scale * 0.96 : scale})`;
      el.style.pointerEvents = i < 3 || toastsExpanded ? 'auto' : 'none';
    });
  }

  // No toast outlives this, whatever the pointer is doing. Hovering used to pause
  // the timer until the pointer left, but a toast that is removed from under a
  // pointer that then never moves (someone on the keyboard, or an agent working
  // the screen) never sends that "left" event, so it, and every toast after it,
  // stayed for good.
  const TOAST_MAX_MS = 5000;

  function dismissToast(t) {
    if (t.leaving) return;
    t.leaving = true;
    clearTimeout(t.timer);
    clearTimeout(t.hardTimer);
    layoutToasts();
    setTimeout(() => {
      t.el.remove();
      const i = toasts.indexOf(t);
      if (i !== -1) toasts.splice(i, 1);
      // Nothing left to hover: a stuck "spread out" state must not outlive the stack.
      if (!toasts.length) toastsExpanded = false;
      layoutToasts();
    }, motionReduced() ? 0 : 260);
  }

  function armToast(t) {
    clearTimeout(t.timer);
    t.startedAt = Date.now();
    // Hovering may extend a toast, but never past its hard limit.
    const untilLimit = Math.max(0, t.bornAt + t.maxLifetime - t.startedAt);
    t.timer = setTimeout(() => dismissToast(t), Math.min(Math.max(0, t.remaining), untilLimit));
  }

  function collapseToasts() {
    if (!toastsExpanded) return;
    toastsExpanded = false;
    for (const t of toasts) if (!t.leaving) armToast(t);
    layoutToasts();
  }

  function toast(message, { kind = 'info', timeout = 4000, action, actions, feedback = true } = {}) {
    // Every error can be reported in one click (features/feedback.js), unless
    // the toast already offers its own way out or is itself about feedback.
    if (kind === 'error' && feedback && !action && !(actions && actions.length)) {
      action = {
        label: window.I18N.t('反馈'),
        onClick: () => window.Feedback && window.Feedback.open({ source: 'toast', message: String(message || '') })
      };
    }
    const maxLifetime = kind === 'update' ? 8000 : TOAST_MAX_MS;
    const effectiveTimeout = Math.min(Number(timeout) || 4000, maxLifetime);
    const layer = document.getElementById('toast-layer');
    if (!layer.dataset.bound) {
      layer.dataset.bound = '1';
      layer.addEventListener('mouseenter', () => {
        toastsExpanded = true;
        for (const t of toasts) {
          clearTimeout(t.timer);
          if (t.startedAt) t.remaining -= Date.now() - t.startedAt;
        }
        layoutToasts();
      });
      layer.addEventListener('mouseleave', collapseToasts);
      // The pointer can leave without a "left" event (the window loses focus, the
      // pointer goes to another app): fold the stack back and let the timers run.
      window.addEventListener('blur', collapseToasts);
      document.addEventListener('mouseleave', collapseToasts);
      document.addEventListener('visibilitychange', () => { if (document.hidden) collapseToasts(); });
    }
    const el = h(`div.toast.${kind}`, null, h('span.toast-text', { text: message }));
    const t = { el, maxLifetime, remaining: effectiveTimeout, timer: null, hardTimer: null, bornAt: Date.now(), startedAt: 0, leaving: false };
    t.hardTimer = setTimeout(() => dismissToast(t), maxLifetime);
    // One button (`action`) or several (`actions`) — e.g. "查看原因 / 不再提示".
    for (const a of (actions || (action ? [action] : []))) {
      el.appendChild(h('button.toast-action', {
        type: 'button',
        text: a.label,
        onclick: () => {
          dismissToast(t);
          a.onClick();
        }
      }));
    }
    toasts.unshift(t);
    while (toasts.length > 6) {
      const old = toasts.pop();
      clearTimeout(old.timer);
      clearTimeout(old.hardTimer);
      old.el.remove();
    }
    layer.appendChild(el);
    layoutToasts();
    if (!toastsExpanded) armToast(t);
    return t;
  }

  // ---- Activity indicators --------------------------------------------------
  // Indicators are re-created whenever a streaming turn re-renders. A negative
  // animation-delay derived from the wall clock keeps every instance in phase, so a
  // fresh element continues the motion instead of restarting it.
  function phase(periodMs) {
    return `animation-delay:-${Date.now() % periodMs}ms`;
  }

  function spinnerHtml() {
    return `<span class="spinner" style="${phase(800)}"></span>`;
  }

  function spinnerEl() {
    const el = document.createElement('span');
    el.className = 'spinner';
    el.setAttribute('style', phase(800));
    return el;
  }

  /** Four-dot loader used for the running turn status (1.2s cycle). */
  function dotsHtml() {
    const base = Date.now() % 1200;
    return `<span class="dots-loader">${[0, 1, 2, 3].map((i) => `<i style="animation-delay:-${(base + 1200 - i * 150) % 1200}ms"></i>`).join('')}</span>`;
  }

  /** Hide a full-screen view / panel after its exit animation. */
  const viewExitTimers = new WeakMap();

  function cancelViewExit(el) {
    clearTimeout(viewExitTimers.get(el));
    viewExitTimers.delete(el);
    el.classList.remove('leaving');
  }

  function hideAnimated(el, done) {
    if (!el || el.hidden) {
      if (done) done();
      return;
    }
    cancelViewExit(el);
    if (motionReduced()) {
      el.hidden = true;
      if (done) done();
      return;
    }
    el.classList.add('leaving');
    viewExitTimers.set(el, setTimeout(() => {
      cancelViewExit(el);
      el.hidden = true;
      if (done) done();
    }, 180));
  }

  /** Scroll an element into view and highlight it briefly (e.g. after a jump). */
  function flash(el) {
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: motionReduced() ? 'auto' : 'smooth' });
    el.classList.remove('locate-highlight');
    void el.offsetWidth;
    el.classList.add('locate-highlight');
    setTimeout(() => el.classList.remove('locate-highlight'), 2600);
  }

  /** Show a view hidden with hideAnimated, cancelling a pending exit. */
  function showView(el) {
    cancelViewExit(el);
    el.hidden = false;
  }

  // ---- Segmented controls ----------------------------------------------------
  // The selected option is highlighted by one thumb that slides between buttons.
  // Controls are found automatically, so callers only toggle the `active` class.
  function syncSegmented(seg) {
    const active = seg.querySelector(':scope > button.active');
    let thumb = seg.querySelector(':scope > .seg-thumb');
    const fresh = !thumb;
    if (fresh) {
      thumb = document.createElement('span');
      thumb.className = 'seg-thumb';
      seg.prepend(thumb);
    }
    if (!active || !active.offsetWidth) {
      thumb.style.opacity = '0';
      return;
    }
    if (fresh || thumb.style.opacity === '0') thumb.classList.add('no-anim');
    thumb.style.opacity = '1';
    thumb.style.width = `${active.offsetWidth}px`;
    thumb.style.height = `${active.offsetHeight}px`;
    thumb.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
    if (thumb.classList.contains('no-anim')) requestAnimationFrame(() => requestAnimationFrame(() => thumb.classList.remove('no-anim')));
  }

  const pendingSegs = new Set();
  let segFrame = 0;
  function queueSegs(nodes) {
    for (const n of nodes) pendingSegs.add(n);
    if (segFrame) return;
    segFrame = requestAnimationFrame(() => {
      segFrame = 0;
      for (const seg of pendingSegs) if (seg.isConnected) syncSegmented(seg);
      pendingSegs.clear();
    });
  }

  new MutationObserver((mutations) => {
    const found = [];
    for (const m of mutations) {
      const t = m.target;
      if (t.nodeType !== 1) continue;
      if (m.type === 'attributes') {
        const seg = t.closest('.segmented');
        if (seg) found.push(seg);
        if (m.attributeName === 'hidden') found.push(...t.querySelectorAll('.segmented'));
      } else {
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (n.matches('.segmented')) found.push(n);
          found.push(...n.querySelectorAll('.segmented'));
        }
      }
    }
    if (found.length) queueSegs(found);
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'hidden'] });
  window.addEventListener('resize', () => queueSegs(document.querySelectorAll('.segmented')));

  // ---- Formatting -----------------------------------------------------------

  function relativeTime(sec) {
    if (!sec) return '';
    const t = window.I18N.t;
    const diff = Date.now() / 1000 - sec;
    if (diff < 60) return t('刚刚');
    if (diff < 3600) return t('{0} 分钟', [Math.floor(diff / 60)]);
    if (diff < 86400) return t('{0} 小时', [Math.floor(diff / 3600)]);
    if (diff < 86400 * 30) return t('{0} 天', [Math.floor(diff / 86400)]);
    return new Date(sec * 1000).toLocaleDateString(window.I18N.locale(), { month: 'numeric', day: 'numeric' });
  }

  function duration(ms) {
    if (ms === null || ms === undefined) return '';
    const t = window.I18N.t;
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return t('{0}秒', [s]);
    const m = Math.floor(s / 60);
    if (m < 60) return t('{0}分{1}秒', [m, String(s % 60).padStart(2, '0')]);
    return t('{0}小时{1}分', [Math.floor(m / 60), String(m % 60).padStart(2, '0')]);
  }

  function formatTokens(n) {
    if (!Number.isFinite(n)) return '—';
    if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}K`;
    return String(n);
  }

  function basename(p) {
    if (!p) return '';
    const parts = String(p).split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || p;
  }

  function shortenPath(p, root) {
    if (!p) return '';
    if (root && p.startsWith(root)) {
      const rel = p.slice(root.length).replace(/^[\\/]/, '');
      return rel || basename(p);
    }
    return p;
  }

  /** Count +/- lines of a unified diff. */
  function diffStats(diff) {
    let add = 0;
    let del = 0;
    for (const line of String(diff || '').split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) add++;
      else if (line.startsWith('-') && !line.startsWith('---')) del++;
    }
    return { add, del };
  }

  /** Render a unified diff (one or many files) to HTML. */
  function renderDiff(diff) {
    const rows = [];
    for (const line of String(diff || '').split('\n')) {
      let cls = 'ctx';
      if (line.startsWith('diff --git') || line.startsWith('index ')) cls = 'meta';
      else if (line.startsWith('+++') || line.startsWith('---')) cls = 'file';
      else if (line.startsWith('@@')) cls = 'hunk';
      else if (line.startsWith('+')) cls = 'add';
      else if (line.startsWith('-')) cls = 'del';
      rows.push(`<div class="dl ${cls}">${esc(line) || ' '}</div>`);
    }
    return `<div class="diff-view">${rows.join('')}</div>`;
  }

  /** Split a multi-file unified diff into [{path, diff}] */
  function splitDiffByFile(diff) {
    const files = [];
    let cur = null;
    for (const line of String(diff || '').split('\n')) {
      if (line.startsWith('diff --git')) {
        const m = line.match(/ b\/(.+)$/);
        cur = { path: m ? m[1] : line, lines: [line] };
        files.push(cur);
      } else if (cur) {
        cur.lines.push(line);
      } else if (line.trim()) {
        cur = { path: '', lines: [line] };
        files.push(cur);
      }
    }
    return files.map((f) => ({ path: f.path, diff: f.lines.join('\n') }));
  }

  // ---- Context menu ---------------------------------------------------------

  let contextMenuVersion = 0;

  function closeContextMenu() {
    contextMenuVersion++;
  }

  /**
   * Right-click menu anchored at the pointer.
   * items: [{ label, icon, danger, onClick } | { header } | 'separator']
   */
  async function contextMenu(x, y, items) {
    closeContextMenu();
    closePopover();
    const version = contextMenuVersion;
    const entries = items.map((it) => it === 'separator' ? it : {
      label: it.header || it.label,
      enabled: !it.header && it.disabled !== true
    });
    try {
      const index = await window.agent.popupMenu(entries, { x, y });
      if (version !== contextMenuVersion || !Number.isInteger(index)) return;
      const item = items[index];
      if (item && typeof item.onClick === 'function') await item.onClick();
    } catch (err) {
      toast(err.message, { kind: 'error' });
    }
  }

  window.UI = {
    frames, refreshLimited,
    $, h, on, morph, fillShells, deferFade, esc, icon, popover, closePopover, dialog, toast, applyMotion, applyFontSize, motionReduced, hideAnimated, showView, flash,
    fontSizeLimits: FONT_SIZE_LIMITS, normalizeFontSize,
    relativeTime, duration, formatTokens, spinnerHtml, spinnerEl, dotsHtml, basename, shortenPath, diffStats, renderDiff, splitDiffByFile,
    contextMenu, closeContextMenu
  };
})();
