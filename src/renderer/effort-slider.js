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

    const valueText = h('span.effort-ink');
    const valueEl = h('span.effort-value', { 'aria-hidden': 'true' }, valueText);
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
    // The level label lives in the menu header, outside `el`, so both carry the state.
    const hosts = [el, valueText];

    // A flow starts when the menu opens or a flowing level is reached; give it the current pace.
    el.addEventListener('animationstart', (e) => {
      if (e.animationName.startsWith('effort-blob-')) pace();
    });
    clearOnEnd(face, { 'effort-thumb-pop': 'pop' });
    clearOnEnd(valueEl, { 'effort-value-in': 'swap' });
    clearOnEnd(valueText, { 'effort-value-shine': 'shine' });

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
      const text = opt ? opt.label : '';
      input.value = String(Math.max(shown, 0));
      input.setAttribute('aria-valuetext', opt ? (opt.spoken || opt.label) : '');
      input.title = (opt && opt.title) || '';
      const dir = shown - lastDrawn;
      if (valueText.textContent !== text) {
        valueText.textContent = text;
        if (drawn) restart(valueEl, 'swap');
      }
      if (drawn && dir !== 0 && opt) restart(face, 'pop');
      lastDrawn = shown;
      drawn = true;
      pace();
    }

    function update(next, active) {
      const ids = next.map((o) => o.id).join('\n');
      if (ids !== options.map((o) => o.id).join('\n')) {
        rungs.replaceChildren(...next.map(() => h('span.effort-rung')));
        input.max = String(Math.max(next.length - 1, 0));
        input.disabled = next.length < 2;
      }
      options = next.slice();
      committed = options.findIndex((o) => o.id === active);
      // Never yank the thumb out from under a drag in progress.
      if (!pointer) shown = committed;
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
        if (committed === shown && committed === topIndex() && colourful(committed)) restart(valueText, 'shine');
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

  root.EffortSlider = { create, paintInk };
})(window);
