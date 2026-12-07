'use strict';

/*
 * CoBot avatar rendering, the eye animation and the avatar editor used by the
 * CoBot profile form. Looks are described by src/shared/cobot-avatar.js.
 *
 * A replying bot makes small glances and blinks, then smiles when it
 * finishes. Pointer motion stays local to avatars unless a view opts in.
 */
(function () {
  const tr = window.I18N.t;
  const { h } = window.UI;
  const Look = window.CobotLook;

  const TAU = Math.PI * 2;
  const SPIN_TIME = 0.64;

  const characterLook = (look, id) => Look.normalizeLook({ ...look, mode: 'character', image: null }, id);
  const rand = (min, max) => min + Math.random() * (max - min);
  const motionMedia = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const reducedMotion = () => document.documentElement.dataset.motion === 'reduced' || motionMedia?.matches;

  // ---- animation -----------------------------------------------------------

  // Spring presets (stiffness, damping): following the pointer is the snappiest.
  const FOLLOW = [300, 28];
  const LOOK = [150, 19];
  const SETTLE = [130, 19];
  const BLINK = 0.16;
  const POINTER_HOLD = 1.4;

  /** Motion state per avatar slot, so a re-rendered node continues where it was. */
  const motions = new Map();
  const views = new Set();
  const pointer = { x: 0, y: 0, inside: false, movedAt: -Infinity, hovered: null };
  const byHolder = new WeakMap();
  const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const view = byHolder.get(entry.target);
      if (!view) continue;
      if (!entry.target.isConnected) {
        forget(view);
      } else {
        view.visible = entry.isIntersecting;
      }
    }
    schedule();
  }) : null;
  let frame = 0;
  let timer = 0;

  const clock = () => performance.now() / 1000;
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  function motion(key) {
    let m = motions.get(key);
    if (!m) {
      m = {
        yaw: 0, yawV: 0, yawT: 0, pitch: 0, pitchV: 0, pitchT: 0, happy: 0, happyV: 0,
        lookX: 0, lookXV: 0, lookXT: 0, lookY: 0, lookYV: 0, lookYT: 0,
        blinkAt: -1, nextBlink: Infinity, nextMove: 0, busy: false, cheerUntil: 0, stepped: 0,
        spin: null, petted: false, refs: 0, mood: 'neutral', pulse: null, moodAt: 0, scanX: 0, scanY: 0
      };
      motions.set(key, m);
    }
    return m;
  }

  function spring(m, key, target, [stiffness, damping], dt) {
    const v = `${key}V`;
    const steps = Math.max(1, Math.ceil(dt / 0.012));
    const size = dt / steps;
    for (let step = 0; step < steps; step++) {
      m[v] += (stiffness * (target - m[key]) - damping * m[v]) * size;
      m[key] += m[v] * size;
    }
  }

  /**
   * Both eyes follow one direction vector. Perspective is reserved for the
   * explicit spin gesture, not normal pointer tracking.
   */
  function gaze(view) {
    if (!view.track || !pointer.inside) return null;
    if ((view.track === 'hover' || view.track === 'eyes') && pointer.hovered !== view.holder) return null;
    if (view.track === 'row' && (!pointer.row || pointer.row !== view.holder.closest('.cobot-bot-row, .cobot-chat-row'))) return null;
    const box = view.holder.getBoundingClientRect();
    if (!box.width || box.bottom < 0 || box.top > innerHeight) return null;
    const dx = pointer.x - (box.left + box.width / 2);
    const dy = pointer.y - (box.top + box.height / 2);
    const petted = Math.abs(dx) < box.width / 2 && Math.abs(dy) < box.height / 2;
    if (view.track === 'hover' && !petted) return null;
    const distance = Math.hypot(dx, dy);
    const reach = Math.min(1, distance / Math.max(1, box.width * (view.track === 'eyes' ? .4 : .8)));
    return {
      lookX: distance ? (dx / distance) * reach : 0,
      lookY: distance ? (dy / distance) * reach : 0,
      petted
    };
  }

  /**
   * Advance one motion state. Only a busy avatar moves on its own (look around,
   * blink, spin); otherwise it follows the pointer or settles and sleeps.
   * Returns when it next needs a frame, in seconds (Infinity: sleep).
   */
  function step(m, view, now) {
    const dt = Math.min(0.05, Math.max(0, now - (m.stepped || now)));
    m.stepped = now;
    if (m.pulse && now >= m.pulse.until) { m.pulse = null; m.moodAt = now; }
    const revolution = Math.round(m.yawT / TAU) * TAU;
    const target = gaze(view);
    const following = target && (!m.busy || now - pointer.movedAt < POINTER_HOLD);
    if (m.spin) {
      const progress = clamp((now - m.spin.at) / SPIN_TIME, 0, 1);
      m.yaw = m.spin.from + TAU * progress * progress * (3 - 2 * progress);
      m.yawT = m.yaw;
      m.yawV = 0;
      if (progress === 1) m.spin = null;
    }
    let preset = SETTLE;
    m.lookXT = following ? target.lookX : 0;
    m.lookYT = following ? target.lookY : 0;
    if (!m.spin) m.yawT = revolution;
    m.pitchT = 0;
    if (!m.spin && !following && m.busy) {
      if (now >= m.nextMove) {
        m.scanX = rand(-.85, .85);
        m.scanY = rand(-.45, .45);
        m.nextMove = now + rand(0.75, 1.7);
      }
      m.lookXT = m.scanX;
      m.lookYT = m.scanY;
      preset = LOOK;
    }
    const sleepy = m.mood === 'rest';
    const watching = m.mood === 'waiting';
    if ((m.busy || sleepy || watching) && now >= m.nextBlink) {
      m.blinkAt = now;
      m.nextBlink = now + (sleepy ? rand(5, 10) : rand(2.1, 4.6));
    }
    const petted = Boolean(view.track !== 'eyes' && following && target.petted);
    if (petted && !m.petted && !m.spin && now - m.blinkAt > 0.8) m.blinkAt = now;
    m.petted = petted;
    const happy = petted || now < m.cheerUntil ? 1 : 0;
    if (!m.spin) spring(m, 'yaw', m.yawT, preset, dt);
    spring(m, 'pitch', m.pitchT, preset, dt);
    spring(m, 'lookX', m.lookXT, following ? FOLLOW : preset, dt);
    spring(m, 'lookY', m.lookYT, following ? FOLLOW : preset, dt);
    spring(m, 'happy', happy, [320, 30], dt);
    // Keep the angle small after full spins so it never drifts unboundedly.
    if (!m.spin && Math.abs(m.yaw - m.yawT) < 0.002 && Math.abs(m.yawT) >= TAU) {
      const wrap = Math.round(m.yawT / TAU) * TAU;
      m.yaw -= wrap;
      m.yawT -= wrap;
    }
    const blinking = m.blinkAt >= 0 && now - m.blinkAt < BLINK;
    const moving = Math.abs(m.yaw - m.yawT) + Math.abs(m.yawV) + Math.abs(m.pitch - m.pitchT) + Math.abs(m.pitchV)
      + Math.abs(m.lookX - m.lookXT) + Math.abs(m.lookXV) + Math.abs(m.lookY - m.lookYT) + Math.abs(m.lookYV)
      + Math.abs(m.happy - happy) + Math.abs(m.happyV) > 0.003;
    if (m.spin || blinking || moving || now - m.moodAt < .18 || m.pulse) return now;
    for (const [key, target] of [['yaw', m.yawT], ['pitch', m.pitchT], ['lookX', m.lookXT], ['lookY', m.lookYT], ['happy', happy]]) {
      m[key] = target;
      m[`${key}V`] = 0;
    }
    m.stepped = 0;
    if (m.busy) return Math.min(m.nextBlink, following ? pointer.movedAt + POINTER_HOLD : m.nextMove);
    return Math.min(m.cheerUntil > now ? m.cheerUntil : Infinity, sleepy || watching ? m.nextBlink : Infinity);
  }

  function pose(m, now) {
    const t = m.blinkAt >= 0 ? (now - m.blinkAt) / BLINK : 1;
    const pulseAge = m.pulse ? now - m.pulse.at : -1;
    const ping = m.pulse?.name === 'notice' && pulseAge > .3 && pulseAge < .46 ?
      Math.sin(Math.PI * (pulseAge - .3) / .16) : 0;
    return {
      yaw: m.yaw, pitch: m.pitch, lookX: m.lookX, lookY: m.lookY, happy: m.happy,
      expression: m.pulse?.name || (m.petted ? 'curious' : m.mood),
      intensity: clamp((now - m.moodAt) / .16, 0, 1),
      blink: Math.max(ping, t >= 0 && t < 1 ? Math.sin(Math.PI * t) : 0)
    };
  }

  function paint(view, now) {
    const state = reducedMotion() ? { expression: view.motion.mood } : pose(view.motion, now);
    if (view.track === 'eyes') state.travel = 1.7; // Keep the gaze legible on the 22px entrance.
    const paths = Look.eyePaths(view.shape, state);
    paths.forEach((value, index) => {
      if (view.paths[index] !== value) view.eyes[index].setAttribute('d', value);
    });
    view.paths = paths;
  }

  function forget(view) {
    if (!views.delete(view)) return;
    observer?.unobserve(view.holder);
    if (!--view.motion.refs) motions.delete(view.key);
  }

  function tick(ms) {
    frame = 0;
    const now = ms / 1000;
    let wake = Infinity;
    const stepped = new Set();
    for (const view of views) {
      if (!view.holder.isConnected) {
        forget(view);
        continue;
      }
      if (!view.visible || reducedMotion()) continue;
      if (!stepped.has(view.motion)) {
        stepped.add(view.motion);
        view.motion.wake = step(view.motion, view, now);
      }
      wake = Math.min(wake, view.motion.wake);
      paint(view, now);
    }
    schedule(wake - now);
  }

  function schedule(delay = 0) {
    clearTimeout(timer);
    if (frame || !views.size || document.hidden || reducedMotion() || delay === Infinity) return;
    if (delay <= 0.02) frame = requestAnimationFrame(tick);
    else timer = setTimeout(() => { frame = requestAnimationFrame(tick); }, Math.min(delay, 20) * 1000);
  }

  // While the CoBot view is open, avatars watch the pointer anywhere in the window.
  const watching = () => {
    const surface = document.getElementById('cobot');
    return surface ? !surface.hidden : true;
  };
  function pointAt(target) {
    const entrance = target?.closest('#btn-automations');
    pointer.inside = watching() || Boolean(entrance);
    // The whole entrance button is the hover target, including its label,
    // badge, padding and SVG. This also works before CoBot is ever opened.
    pointer.hovered = pointer.inside ? target?.closest('.cobot-face') || entrance?.querySelector('.cobot-entrance-face') : null;
    pointer.row = pointer.inside ? target?.closest('.cobot-bot-row, .cobot-chat-row') : null;
  }
  document.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch') return;
    const was = pointer.inside;
    const target = event.target instanceof Element ? event.target : document.elementFromPoint(event.clientX, event.clientY);
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    pointAt(target);
    pointer.movedAt = clock();
    if (pointer.inside || was) schedule();
  }, { passive: true });
  document.documentElement.addEventListener('pointerleave', () => {
    pointer.inside = false;
    pointer.hovered = null;
    schedule();
  });
  document.addEventListener('visibilitychange', () => schedule());
  // Scrolling moves avatars under a still pointer; aim again.
  document.addEventListener('scroll', () => {
    if (!pointer.inside || reducedMotion()) return;
    const target = document.elementFromPoint(pointer.x, pointer.y);
    pointAt(target);
    schedule();
  }, { capture: true, passive: true });

  function motionChanged() {
    if (!reducedMotion()) { schedule(); return; }
    clearTimeout(timer);
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    for (const view of views) {
      const m = view.motion;
      for (const key of ['yaw', 'pitch', 'lookX', 'lookY', 'happy']) { m[key] = m[`${key}V`] = 0; }
      Object.assign(m, { yawT: 0, pitchT: 0, lookXT: 0, lookYT: 0, spin: null, blinkAt: -1, cheerUntil: 0, petted: false, stepped: 0, pulse: null });
      paint(view, clock());
    }
  }
  motionMedia?.addEventListener('change', motionChanged);
  new MutationObserver(motionChanged).observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion'] });

  function animate(holder, look, key, { busy, track }) {
    const eyes = holder.querySelectorAll('.cobot-eye');
    if (eyes.length !== 2) return;
    const m = motion(key);
    const now = clock();
    if (m.busy && !busy) m.cheerUntil = now + 1.1;
    if (busy && !m.busy) {
      m.nextMove = 0;
      m.nextBlink = now + rand(0.4, 1.4);
    }
    if (!busy) m.nextBlink = Infinity;
    m.busy = busy;
    m.mood = busy ? 'focused' : 'neutral';
    const view = { holder, eyes, shape: look.shape, motion: m, key, track, paths: [], visible: true };
    m.refs++;
    views.add(view);
    byHolder.set(holder, view);
    observer?.observe(holder);
    // Paint the current pose right away so a re-rendered node does not jump.
    paint(view, now);
    schedule();
  }

  /** Spin an avatar once, e.g. when the user clicks it. */
  function spin(key) {
    const m = motions.get(key);
    if (!m || reducedMotion()) return;
    m.spin = { from: m.yaw, at: clock() };
    schedule();
  }

  /** Update an existing face without restarting its gaze or remounting its SVG. */
  function expression(holder, mood, signal) {
    const view = byHolder.get(holder);
    if (!view || !['neutral', 'focused', 'waiting', 'rest'].includes(mood)) return;
    const m = view.motion;
    if (m.mood === mood && !signal) return;
    const now = clock();
    m.mood = mood;
    m.moodAt = now;
    m.busy = mood === 'focused';
    m.nextBlink = now + rand(.8, 2.4);
    if (!reducedMotion() && ['notice', 'done'].includes(signal)) m.pulse = { name: signal, at: now, until: now + .95 };
    holder.dataset.expression = mood;
    paint(view, now);
    schedule();
  }

  // ---- rendering -----------------------------------------------------------

  /**
   * One character avatar, including profiles with a legacy text or image look.
   * - `busy`: the bot is replying, so it looks around, blinks and spins.
   * - `track`: true tracks the pointer across the conversation; 'hover' only
   *   reacts while the pointer is over the avatar.
   * - `slot`: one motion state per place the bot appears (sidebar, a message…),
   *   so re-rendering a node continues its motion instead of restarting it.
   * - `animate:false`: a still avatar (option previews, pickers).
   */
  function node(bot, { size = 36, busy = false, track = false, animate: live = true, slot = 'main', click = false } = {}) {
    const look = characterLook(bot?.look, bot?.id);
    const holder = h('span.cobot-avatar.cobot-face', {
      'aria-hidden': 'true', 'data-expression': busy ? 'focused' : 'neutral',
      style: `--cobot-avatar-size:${size}px;--cobot-glow:${Look.COLORS[look.color].fill}`
    });
    holder.innerHTML = Look.svg(look);
    const key = `${bot?.id || 'new'}:${slot}`;
    if (live) animate(holder, look, key, { busy, track });
    if (click) holder.addEventListener('click', () => spin(key));
    return holder;
  }

  // ---- editor --------------------------------------------------------------

  function editor(bot) {
    let look = bot ? characterLook(bot.look, bot.id) : Look.randomLook();
    const heroKey = `${bot?.id || 'new'}:editor`;
    const preview = h('div.cobot-avatar-stage');
    const content = h('div.cobot-avatar-options');
    const root = h('div.cobot-avatar-editor', null, preview, content);

    function setLook(patch) {
      look = { ...look, ...patch };
      paint();
    }

    function paintPreview() {
      const label = tr('点一下让它转个圈');
      preview.replaceChildren(h('button.cobot-avatar-hero', {
        type: 'button', title: label, 'aria-label': label, onclick: () => spin(heroKey)
      }, node({ id: bot?.id, look }, { size: 80, slot: 'editor', track: true })));
    }

    function optionGroup(key, title, entries, render) {
      const group = h('div.cobot-avatar-group', { role: 'radiogroup', 'aria-label': tr(title) });
      for (const [value, label] of entries) {
        group.appendChild(h('button.cobot-avatar-option', {
          type: 'button', role: 'radio', 'aria-checked': String(look[key] === value), 'aria-label': tr(label),
          'data-avatar-key': `${key}-${value}`, 'data-kind': key, onclick: () => setLook({ [key]: value })
        }, render(value)));
      }
      return group;
    }

    const mini = (shape) => {
      const holder = h('span.cobot-avatar-mini', { style: `--cobot-avatar-size:26px;--cobot-glow:${Look.COLORS[look.color].fill}` });
      holder.innerHTML = Look.svg({ ...look, shape });
      return holder;
    };
    const labels = (table) => Object.entries(table).map(([key, value]) => [key, value.label]);

    function paint() {
      const focusKey = document.activeElement?.dataset?.avatarKey;
      paintPreview();
      content.replaceChildren(optionGroup('shape', '身体', labels(Look.SHAPES), mini),
        optionGroup('color', '颜色', labels(Look.COLORS), (color) =>
          h('span.cobot-avatar-swatch', { style: `background:${Look.COLORS[color].fill}` })));
      if (focusKey) root.querySelector(`[data-avatar-key="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true });
    }

    paint();

    return { element: root, values: () => ({ look }) };
  }

  window.CobotAvatar = { node, editor, spin, expression };
})();
