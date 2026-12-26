'use strict';

/*
 * Reasoning-effort slider for the model menu, after the Codex desktop picker:
 * a rounded track and a round thumb. Each level has one colour (sky blue up to
 * deep purple, see --effort-r in style.css) shared by the fill, the thumb glow
 * and the level label, and it only changes, smoothly, when the level does; the
 * top level and ∞ are several colours flowing right through the bar as soft blobs.
 * A native range input carries pointer, keyboard and screen-reader behaviour;
 * the drawn parts only follow its value. ∞ (persistent) is a mode rather than
 * a rank, so it has its own colour instead of "more purple".
 */
((root) => {
  const DRAG_THRESHOLD_PX = 3;
  const FAST_FLOW_RATE = 3;

  function restart(node, cls) {
    node.classList.remove(cls);
    void node.offsetWidth;
    node.classList.add(cls);
  }

  function clearOnEnd(node, classes) {
    node.addEventListener('animationend', (e) => {
      if (e.target === node && classes[e.animationName]) node.classList.remove(classes[e.animationName]);
    });
  }

  const motionReduced = () => {
    try {
      if (root.UI && typeof root.UI.motionReduced === 'function') return root.UI.motionReduced();
    } catch (_) {}
    return document.documentElement.dataset.motion === 'reduced';
  };

  /**
   * Vertical text roller for one label. `host` owns the clipping box and gets
   * the roll class; `textEl` stays the single visible level outside the short
   * animation window. The incoming level is a clone, so colour classes and
   * data attributes follow it exactly.
   *
   * `retarget` is for pointer dragging: while the roll is already moving in the
   * same direction, update the incoming text instead of restarting the motion,
   * so fast drags keep rolling instead of snapping at every intermediate level.
   */
  function createTextRoller(host, textEl) {
    let roll = null;
    let timer = 0;

    function finish() {
      if (!roll) return;
      const { ghost, text } = roll;
      roll = null;
      clearTimeout(timer);
      textEl.textContent = text;
      textEl.style.fontSize = '';
      if (ghost && ghost.parentNode) ghost.remove();
      host.classList.remove('roll-up', 'roll-down');
    }

    function cancel() {
      if (!roll) return;
      clearTimeout(timer);
      if (roll.ghost && roll.ghost.parentNode) roll.ghost.remove();
      textEl.style.fontSize = '';
      roll = null;
      host.classList.remove('roll-up', 'roll-down');
    }

    function set(next, direction, { retarget = false } = {}) {
      const text = next == null ? '' : String(next);
      if (retarget && roll && Math.sign(direction) === roll.direction && text !== roll.text) {
        roll.text = text;
        roll.ghost.textContent = text;
        // The ghost is crossing several levels during a drag; keep its colour
        // attrs and size in step with the newest target.
        for (const attr of ['data-top', 'data-persistent', 'data-unset']) {
          roll.ghost.toggleAttribute(attr, textEl.hasAttribute(attr));
        }
        for (const prop of ['--effort-p', '--effort-r']) {
          const value = textEl.style.getPropertyValue(prop);
          if (value) roll.ghost.style.setProperty(prop, value);
        }
        roll.ghost.style.fontSize = '';
        return;
      }
      if (roll && roll.text === text) return;
      if (text === textEl.textContent && !roll) return;
      if (!text) {
        finish();
        textEl.textContent = '';
        return;
      }
      finish();
      if (!direction || motionReduced()) {
        textEl.textContent = text;
        return;
      }
      const ghost = textEl.cloneNode(false);
      ghost.removeAttribute('id');
      ghost.style.fontSize = '';
      ghost.classList.remove('shine');
      ghost.classList.add('effort-roll');
      ghost.textContent = text;
      ghost.setAttribute('aria-hidden', 'true');
      host.appendChild(ghost);
      void host.offsetWidth;
      host.classList.add(direction > 0 ? 'roll-up' : 'roll-down');
      roll = { ghost, text, direction: Math.sign(direction) };
      const done = () => { if (roll && roll.ghost === ghost) finish(); };
      ghost.addEventListener('animationend', done, { once: true });
      timer = setTimeout(done, 380);
    }

    return { set, finish, cancel, active: () => Boolean(roll) };
  }

  /**
   * Reserve the widest label in `labels` as a stable box, so changing levels
   * cannot move the model pill's neighbours. The visible label stays aligned
   * inside that box (right for the menu header, centred for the composer pill).
   */
  function fitTextRoller(host, textEl, labels) {
    if (!host || !textEl) return;
    const list = (Array.isArray(labels) ? labels : [labels]).map((label) => String(label == null ? '' : label));
    if (!list.length) {
      host.style.width = '';
      return;
    }
    const probe = textEl.cloneNode(false);
    probe.removeAttribute('id');
    probe.style.fontSize = '';
    probe.classList.remove('shine');
    probe.style.cssText = 'position:absolute;visibility:hidden;left:0;top:0;white-space:nowrap;pointer-events:none;';
    host.appendChild(probe);
    let widest = 0;
    for (const text of list) {
      probe.textContent = text;
      widest = Math.max(widest, probe.getBoundingClientRect().width);
    }
    probe.remove();
    const style = getComputedStyle(host);
    const padding = parseFloat(style.paddingLeft || 0) + parseFloat(style.paddingRight || 0);
    const width = widest + (style.boxSizing === 'border-box' ? padding : 0);
    host.style.width = widest > 0 ? `${Math.ceil(width)}px` : '';
  }

  /**
   * `update(options, active)` with options `[{ id, label, title?, spoken? }]`.
   * `commit(id)` resolves true once the level is saved; anything else puts the
   * slider back on the level that is in effect.
   */
  function create({ label, commit }) {
    const { h } = root.UI;
    let options = [];
    let committed = -1;
    let shown = -1;
    let lastDrawn = -1;
    let drawn = false;
    let pointer = null;
    let wanted = null;
    let draining = false;
    let fast = false;
    let optionsChanged = false;
    let stripItems = [];
    let stripKey = '';
    const STRIP_ITEM_H = 16;

    const valueSizer = h('span.effort-sizer', { 'aria-hidden': 'true' });
    const valueStrip = h('div.effort-strip');
    const valueEl = h('span.effort-value', { 'aria-hidden': 'true' }, valueSizer, valueStrip);
    const rungs = h('div.effort-rungs');
    const input = h('input.effort-input', { type: 'range', min: '0', max: '0', step: '1', value: '0', 'aria-label': label });
    const face = h('span.effort-thumb-face');
    const thumb = h('span.effort-thumb', null, h('span.effort-thumb-press', null, h('span.effort-thumb-glow'), face));
    const blob = (n) => h(`span.effort-blob.b${n}`, null, h('i'));
    const el = h('div.effort-slider', null,
      h('div.effort-rail', null,
        h('div.effort-track'),
        h('div.effort-fill', null,
          h('span.effort-fill-flow', null, blob(1), blob(2), blob(3), blob(4)),
          h('span.effort-stars', null,
            h('span.effort-star-layer.far'), h('span.effort-star-layer.near'), h('span.effort-star-layer.twinkle'))),
        rungs,
        input,
        h('div.effort-thumb-lane', null, thumb)));
    // The level label lives in the menu header, outside `el`.
    const hosts = [el];

    // A flow starts when the menu opens or a flowing level is reached; give it the current pace.
    el.addEventListener('animationstart', (e) => {
      if (e.animationName.startsWith('effort-blob-')) pace();
    });
    clearOnEnd(face, { 'effort-thumb-pop': 'pop' });

    const topIndex = () => {
      for (let i = options.length - 1; i >= 0; i--) if (options[i].id !== 'persistent') return i;
      return -1;
    };
    const fraction = (i) => (options.length > 1 && i > 0 ? i / (options.length - 1) : 0);

    // Colour follows rank, not position: ∞ takes the last slot without making
    // the top real level look less than the top.
    const rank = (i) => {
      const top = topIndex();
      return top > 0 ? Math.min(Math.max(i, 0), top) / top : 0;
    };

    // The top real level and ∞ are drawn in several colours; the rest in one each.
    const colourful = (i) => Boolean(options[i]) && (options[i].id === 'persistent' || (i === topIndex() && i > 0));

    // The header label is a vertical strip of every level. Moving it with one
    // transform lets the browser retarget mid-transition: rapid back-and-forth
    // drags reverse from the current position instead of restarting or jumping.
    function paintStripItem(item, i) {
      const opt = options[i] || null;
      const persistent = Boolean(opt && opt.id === 'persistent');
      item.textContent = opt ? (opt.label || '') : '';
      item.toggleAttribute('data-top', !persistent && colourful(i));
      item.toggleAttribute('data-persistent', persistent);
      item.toggleAttribute('data-unset', !opt);
      item.style.setProperty('--effort-r', String(Number(rank(i).toFixed(4))));
    }

    function setStripPosition() {
      const index = Math.max(shown, 0);
      valueEl.dataset.value = options[shown] ? (options[shown].label || '') : '';
      valueStrip.style.transform = `translateY(${-index * STRIP_ITEM_H}px)`;
      for (let i = 0; i < stripItems.length; i++) stripItems[i].toggleAttribute('data-current', i === shown);
    }

    function rebuildStrip() {
      const key = options.map((opt) => `${opt.id}\u0000${opt.label || ''}`).join('\n');
      if (key === stripKey) return;
      stripKey = key;
      stripItems = options.map((opt, i) => {
        const item = h('span.effort-ink.effort-strip-item', { 'data-index': String(i) });
        item.addEventListener('animationend', (event) => {
          if (event.target === item && event.animationName === 'effort-value-shine') item.classList.remove('shine');
        });
        paintStripItem(item, i);
        return item;
      });
      // Keep a hidden grid copy in normal flow: it sizes the box to the widest
      // level without measuring JavaScript layout. That also works when the
      // menu is still detached while update() runs (the old probe measured 0).
      valueSizer.replaceChildren(...stripItems.map((item) => {
        const copy = item.cloneNode(true);
        copy.removeAttribute('data-current');
        copy.classList.remove('shine');
        copy.setAttribute('aria-hidden', 'true');
        return copy;
      }));
      valueStrip.replaceChildren(...stripItems);
      valueEl.style.width = '';
      valueStrip.style.transition = 'none';
      setStripPosition();
      void valueStrip.offsetHeight;
      valueStrip.style.transition = '';
    }

    function draw() {
      const opt = options[shown] || null;
      const persistent = Boolean(opt && opt.id === 'persistent');
      for (const node of hosts) {
        node.style.setProperty('--effort-p', String(Number(fraction(shown).toFixed(4))));
        node.style.setProperty('--effort-r', String(Number(rank(shown).toFixed(4))));
        node.toggleAttribute('data-unset', !opt);
        node.toggleAttribute('data-top', !persistent && colourful(shown));
        node.toggleAttribute('data-persistent', persistent);
      }
      rungs.querySelectorAll('.effort-rung').forEach((rung, i) => rung.classList.toggle('on', i <= shown));
      input.value = String(Math.max(shown, 0));
      input.setAttribute('aria-valuetext', opt ? (opt.spoken || opt.label) : '');
      input.title = (opt && opt.title) || '';
      const dir = optionsChanged ? 0 : shown - lastDrawn;
      setStripPosition();
      if (drawn && dir !== 0 && opt) restart(face, 'pop');
      lastDrawn = shown;
      drawn = true;
      optionsChanged = false;
      pace();
    }

    function update(next, active) {
      const ids = next.map((o) => o.id).join('\n');
      optionsChanged = ids !== options.map((o) => o.id).join('\n');
      if (optionsChanged) {
        rungs.replaceChildren(...next.map(() => h('span.effort-rung')));
        input.max = String(Math.max(next.length - 1, 0));
        input.disabled = next.length < 2;
      }
      options = next.slice();
      committed = options.findIndex((o) => o.id === active);
      // Never yank the thumb out from under a drag in progress.
      if (!pointer) shown = committed;
      rebuildStrip();
      draw();
    }

    // Commits run one at a time and only the latest wish is sent, so quick
    // arrow presses cannot land out of order.
    function settle(index) {
      if (!options[index]) return;
      wanted = index;
      if (!draining) drain();
    }

    async function drain() {
      draining = true;
      while (wanted !== null) {
        const index = wanted;
        wanted = null;
        const opt = options[index];
        if (!opt || index === committed) continue;
        let ok = false;
        try { ok = (await commit(opt.id)) === true; } catch (_) { ok = false; }
        if (!ok) continue;
        committed = options.findIndex((o) => o.id === opt.id);
        // As in Codex, choosing the top level sweeps a highlight across its name once.
        if (committed === shown && committed === topIndex() && colourful(committed)) {
          const item = stripItems[committed];
          if (item) restart(item, 'shine');
        }
      }
      draining = false;
      if (!pointer && shown !== committed) {
        shown = committed;
        draw();
      }
    }

    // The thumb size comes from CSS (--effort-knob-d), so read it rather than assume it.
    const nearThumb = (e) => {
      const r = input.getBoundingClientRect();
      const knob = face.offsetWidth;
      const x = r.left + knob / 2 + (r.width - knob) * fraction(shown);
      return Math.abs(e.clientX - x) <= r.height / 2;
    };

    function track(e) {
      if (pointer && !pointer.dragging && Math.abs(e.clientX - pointer.x) >= DRAG_THRESHOLD_PX) {
        pointer.dragging = true;
        el.classList.add('dragging');
      }
    }

    function release() {
      window.removeEventListener('pointermove', track, true);
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      pointer = null;
      el.classList.remove('dragging');
      // `change` (and so the commit) follows pointerup in the same task; if no
      // commit started, the press ended where it began or was cancelled.
      setTimeout(() => {
        if (!pointer && !draining && wanted === null && shown !== committed) {
          shown = committed;
          draw();
        }
      }, 0);
    }

    input.addEventListener('pointerdown', (e) => {
      if (input.disabled || e.button !== 0) return;
      pointer = { x: e.clientX, dragging: false };
      window.addEventListener('pointermove', track, true);
      window.addEventListener('pointerup', release, true);
      window.addEventListener('pointercancel', release, true);
    });
    input.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'mouse') el.classList.toggle('thumb-hover', nearThumb(e));
    });
    input.addEventListener('pointerleave', () => el.classList.remove('thumb-hover'));
    input.addEventListener('input', () => {
      const index = Number(input.value);
      if (index === shown) return;
      shown = index;
      draw();
    });
    input.addEventListener('change', () => settle(Number(input.value)));

    // Fast mode makes the colour blobs drift faster. The rate goes through the
    // animations' playback rate, which keeps their current position, so
    // switching it never makes the colours jump; changing the CSS duration would.
    function pace() {
      if (!el.isConnected || typeof el.getAnimations !== 'function') return;
      const rate = fast ? FAST_FLOW_RATE : 1;
      for (const a of el.getAnimations({ subtree: true })) {
        if ((a.animationName || '').startsWith('effort-blob-') && a.playbackRate !== rate) a.updatePlaybackRate(rate);
      }
    }

    /** Fast mode (GPT priority tier): stars drift through the fill and colours flow faster. */
    function setFast(on) {
      fast = Boolean(on);
      el.toggleAttribute('data-fast', fast);
      pace();
    }

    return { el, valueEl, input, update, setFast };
  }

  /**
   * Paint another label (the composer pill) in the slider's colours for
   * `effort` among `efforts`. Levels with nothing to grade (unknown, or a
   * single-level model) get no colour.
   */
  function paintInk(node, efforts, effort) {
    const ranks = (Array.isArray(efforts) ? efforts : []).filter((e) => e !== 'persistent');
    const persistent = effort === 'persistent' && Array.isArray(efforts) && efforts.includes('persistent');
    const index = ranks.indexOf(effort);
    const graded = persistent || (ranks.length > 1 && index >= 0);
    node.classList.toggle('effort-ink', graded);
    node.toggleAttribute('data-persistent', persistent);
    node.toggleAttribute('data-top', graded && !persistent && index === ranks.length - 1);
    if (graded) node.style.setProperty('--effort-r', String(persistent ? 1 : Number((index / (ranks.length - 1)).toFixed(4))));
    else node.style.removeProperty('--effort-r');
  }

  root.EffortSlider = { create, paintInk, createTextRoller, fitTextRoller };
})(window);
