'use strict';

/*
 * Moving around a conversation: find in conversation (⌘F), the chapter rail on
 * the right edge, and the bounded-time jumps (to a chapter, to the newest message).
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.navigation = function ({ $, tr }) {
    const { requestAnimationFrame, cancelAnimationFrame } = window.UI.frames;
    // ---- find in conversation ------------------------------------------------

    const find = { hits: [], idx: -1 };

    function findOpen() {
      $('find-bar').hidden = false;
      const input = $('find-input');
      input.focus();
      input.select();
      if (input.value.trim()) findRun(input.value);
    }

    function findClose() {
      $('find-bar').hidden = true;
      window.ThreadRender?.prepareFind?.(false);
      document.querySelectorAll('.turn.find-hit').forEach((el) => el.classList.remove('find-hit'));
      find.hits = [];
      find.idx = -1;
      $('find-count').textContent = '';
    }

    function findRun(query) {
      document.querySelectorAll('.turn.find-hit').forEach((el) => el.classList.remove('find-hit'));
      find.hits = [];
      find.idx = -1;
      const needle = String(query || '').trim().toLowerCase();
      window.ThreadRender?.prepareFind?.(Boolean(needle));
      if (!needle) {
        $('find-count').textContent = '';
        return;
      }
      const turns = [...$('transcript-inner').querySelectorAll('.turn')];
      find.hits = turns.filter((el) => el.textContent.toLowerCase().includes(needle));
      if (!find.hits.length) {
        $('find-count').textContent = tr('无结果');
        return;
      }
      find.idx = 0;
      findJump(0);
    }

    function findJump(delta) {
      if (!find.hits.length) return;
      find.idx = (find.idx + delta + find.hits.length) % find.hits.length;
      const el = find.hits[find.idx];
      document.querySelectorAll('.turn.find-hit').forEach((n) => n.classList.remove('find-hit'));
      // Re-add on the next frame so the flash animation restarts even when the
      // same turn is hit twice in a row.
      void el.offsetWidth;
      el.classList.add('find-hit');
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      $('find-count').textContent = `${find.idx + 1}/${find.hits.length}`;
    }

    // ---- conversation chapters (right-edge rail) -----------------------------

    const scrub = { turns: [], tops: new Map(), rows: [], active: -1, cachedAt: 0, scheduled: false, syncing: false };

    function scrubLabel(turn) {
      if (turn.hasAttribute('data-turn-spacer')) return turn.dataset.turnSpacer || tr('（无内容）');
      const user = turn.querySelector('.user-bubble') || turn.querySelector('.user-msg');
      const text = (user?.textContent || '').replace(/\s+/g, ' ').trim();
      return text.slice(0, 90) || tr('（无内容）');
    }

    const SCRUB_WINDOW = 12;

    /**
     * Which rows the collapsed rail shows. Up to twelve, all of them. Beyond that a
     * window of twelve whose last row is the chapter being read (black), so the
     * bottom tick is always the current one once the conversation is long; the
     * first twelve messages keep the window at the top.
     */
    function scrubWindow(active, n) {
      if (n <= SCRUB_WINDOW) return [0, n - 1];
      const end = Math.max(active < 0 ? n - 1 : active, SCRUB_WINDOW - 1);
      return [end - SCRUB_WINDOW + 1, end];
    }

    function applyScrubWindow() {
      const rows = scrub.rows;
      const [from, to] = scrubWindow(scrub.active, rows.length);
      const previous = scrub.from;
      if (previous === from) return;
      scrub.from = from;
      // Outside the swept interval both the folded state and the stagger
      // delay are unchanged, even when jumping many chapters at once.
      const first = previous == null ? 0 : Math.min(previous, from);
      const end = previous == null ? rows.length : Math.max(previous, from) + SCRUB_WINDOW;
      for (let i = first; i < end; i++) {
        const el = rows[i];
        el.classList.toggle('off', i < from || i > to);
        el.style.setProperty('--i', String(Math.min(Math.max(i - from, 0), SCRUB_WINDOW)));
      }
    }

    // Streaming and spacer replacement can resize the transcript many times.
    // Invalidate cheaply and measure only the binary search path on demand.
    function resetScrubOffsets() {
      scrub.cachedAt = performance.now();
      scrub.tops.clear();
    }

    /** Last chapter at or above the reading line, or the first one. */
    function findActiveTurn(t) {
      const { tops, turns } = scrub;
      const scrollTop = t.scrollTop;
      const limit = scrollTop + 80;
      let base;
      let lo = 0;
      let hi = turns.length - 1;
      let idx = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (!tops.has(mid)) {
          base ??= t.getBoundingClientRect().top - scrollTop;
          tops.set(mid, turns[mid].getBoundingClientRect().top - base);
        }
        if (tops.get(mid) <= limit) {
          idx = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return idx;
    }

    function buildScrubber() {
      scrub.scheduled = false;
      const root = $('scrubber');
      const turns = [...$('transcript-inner').querySelectorAll('.turn')];
      // Below four exchanges the rail is noise rather than navigation.
      if (turns.length < 4) {
        root.hidden = true;
        root.classList.remove('open');
        scrub.turns = [];
        resetScrubOffsets();
        scrub.rows = [];
        $('scrub-pop').replaceChildren();
        return;
      }
      root.hidden = false;
      root.classList.toggle('long-history', turns.length > SCRUB_WINDOW * 4);
      scrub.turns = turns;

      const pop = $('scrub-pop');
      const fragment = document.createDocumentFragment();
      const rows = [];
      turns.forEach((turn, i) => {
        const label = scrubLabel(turn);
        // One row owns both the text and its tick, so a growing tick can push the
        // text left instead of shifting a separate column.
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'scrub-row';
        row.dataset.index = String(i);
        row.title = label;

        fragment.appendChild(row);
        rows.push(row);
      });
      scrub.rows = rows;
      scrub.from = null;
      resetScrubOffsets();
      scrub.active = -1;
      // Reading the transcript offsets flushes layout. Fold the offscreen
      // rows before attaching them or hundreds of height transitions start.
      scrubSyncActive();
      pop.replaceChildren(fragment);
    }

    /**
     * Scroll a conversation turn to the top in a bounded time. Native smooth
     * scrolling takes longer the farther it goes (seconds across a long thread);
     * this covers any distance in 0.22 - 0.65 s, re-reading the target every frame
     * because the layout moves while a reply streams. A wheel or touch cancels it.
     */
    function scrollTurnTo(turn) {
      const t = $('transcript');
      if (jumpFrame) cancelAnimationFrame(jumpFrame);
      jumpFrame = 0;
      const targetTop = () => t.scrollTop + (turn.getBoundingClientRect().top - t.getBoundingClientRect().top);
      const start = t.scrollTop;
      const dist = Math.abs(targetTop() - start);
      if (window.UI.motionReduced() || dist < 2) {
        t.scrollTop = targetTop();
        return;
      }
      const duration = Math.min(650, Math.max(220, 160 + dist * 0.12));
      const t0 = performance.now();
      const cancel = () => {
        if (jumpFrame) cancelAnimationFrame(jumpFrame);
        jumpFrame = 0;
      };
      t.addEventListener('wheel', cancel, { once: true, passive: true });
      t.addEventListener('touchstart', cancel, { once: true, passive: true });
      const step = (now) => {
        const p = Math.min(1, (now - t0) / duration);
        const eased = 1 - (1 - p) ** 3;
        t.scrollTop = start + (targetTop() - start) * eased;
        jumpFrame = p < 1 ? requestAnimationFrame(step) : 0;
      };
      jumpFrame = requestAnimationFrame(step);
    }

    function scrubSetActive(idx) {
      if (idx === scrub.active) return;
      const prev = scrub.rows[scrub.active];
      if (prev) prev.classList.remove('active');
      scrub.active = idx;
      const next = scrub.rows[idx];
      if (next) next.classList.add('active');
      applyScrubWindow();
    }

    function scrubGo(i) {
      const turn = scrub.turns[i];
      if (!turn) return;
      window.ThreadRender?.materializeTurn?.(turn);
      scrollTurnTo(turn);
      scrubSetActive(i);
      scrubSyncActive();
    }

    /** Mark the chapter whose heading has passed the top of the viewport. */
    function scrubSyncActive() {
      scrub.syncing = false;
      if (!scrub.turns.length) return;
      const idx = findActiveTurn($('transcript'));
      scrubSetActive(idx);
    }

    function bindScrubber() {
      // Open on the edge strip, close shortly after the pointer has left the rail
      // and its panel (a short grace so crossing the gap does not flicker it shut).
      const rail = $('scrubber');
      const inner = $('transcript-inner');
      $('scrub-pop').addEventListener('click', (event) => {
        const row = event.target.closest('.scrub-row');
        if (row) scrubGo(Number(row.dataset.index));
      });
      let closeTimer = 0;
      const open = () => {
        clearTimeout(closeTimer);
        if (rail.classList.contains('open')) return;
        rail.classList.add('open');
        const pop = $('scrub-pop');
        const row = pop.querySelector('.scrub-row.active');
        if (row) pop.scrollTop = Math.max(0, row.offsetTop - pop.clientHeight / 2 + row.offsetHeight / 2);
      };
      $('scrub-zone').addEventListener('mouseenter', open);
      rail.addEventListener('mouseenter', open);
      rail.addEventListener('mouseleave', () => {
        clearTimeout(closeTimer);
        closeTimer = setTimeout(() => rail.classList.remove('open'), 120);
      });
      // childList only: streaming text mutates inside a turn, and rebuilding the
      // rail on every token would be pure waste.
      new MutationObserver(() => {
        if (scrub.scheduled) return;
        scrub.scheduled = true;
        requestAnimationFrame(buildScrubber);
      }).observe(inner, { childList: true });
      // Coalesce height changes during streaming or collapse/expand.
      if (typeof ResizeObserver === 'function') {
        let resizeRaf = 0;
        let resizeTimer = 0;
        const flushOffsets = () => {
          resizeRaf = 0;
          if (!scrub.turns.length) return;
          resetScrubOffsets();
          scrubSyncActive();
        };
        const scheduleOffsets = () => {
          resizeTimer = 0;
          if (!resizeRaf) resizeRaf = requestAnimationFrame(flushOffsets);
        };
        new ResizeObserver(() => {
          if (!scrub.turns.length || resizeRaf || resizeTimer) return;
          const elapsed = performance.now() - scrub.cachedAt;
          if (elapsed >= 200) scheduleOffsets();
          else resizeTimer = setTimeout(scheduleOffsets, 200 - elapsed);
        }).observe(inner);
      }
      $('transcript').addEventListener(
        'scroll',
        () => {
          if (!scrub.turns.length || scrub.syncing) return;
          scrub.syncing = true;
          requestAnimationFrame(scrubSyncActive);
        },
        { passive: true }
      );
    }

    /**
     * Jump to the newest message in a fixed amount of time. Native smooth
     * scrolling scales with distance, so a long conversation takes seconds —
     * this always lands in ~400ms.
     */
    // The target is re-read every frame: while a turn streams the bottom keeps
    // moving, and a distance captured at the start landed a few lines short.
    // A wheel or touch gesture cancels the jump instead of fighting the hand.
    let jumpFrame = 0;
    function scrollToBottom(duration = 420) {
      const t = $('transcript');
      if (jumpFrame) cancelAnimationFrame(jumpFrame);
      jumpFrame = 0;
      const start = t.scrollTop;
      if (Math.abs(t.scrollHeight - t.clientHeight - start) < 2) return;
      if (window.UI.motionReduced()) {
        t.scrollTop = t.scrollHeight;
        return;
      }
      const t0 = performance.now();
      const ease = (x) => 1 - (1 - x) ** 3;
      const cancel = () => {
        if (jumpFrame) cancelAnimationFrame(jumpFrame);
        jumpFrame = 0;
      };
      t.addEventListener('wheel', cancel, { once: true, passive: true });
      t.addEventListener('touchstart', cancel, { once: true, passive: true });
      const step = (now) => {
        const p = Math.min(1, (now - t0) / duration);
        const target = t.scrollHeight - t.clientHeight;
        t.scrollTop = start + (target - start) * ease(p);
        if (p < 1) {
          jumpFrame = requestAnimationFrame(step);
        } else {
          jumpFrame = 0;
          t.removeEventListener('wheel', cancel);
          t.removeEventListener('touchstart', cancel);
        }
      };
      jumpFrame = requestAnimationFrame(step);
    }

    return { find, findOpen, findClose, findJump, findRun, bindScrubber, scrollToBottom };
  };
})();
