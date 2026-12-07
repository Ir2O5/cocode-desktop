'use strict';

/*
 * Dragging project and conversation rows in the sidebar.
 *
 * Pointer events instead of HTML5 drag-and-drop: the app needs its own ghost,
 * its own insertion line and a FLIP transition from the old row position to the
 * new one, none of which the native drag image allows. A row becomes draggable
 * only after the pointer travels a few pixels, so clicking still opens a
 * conversation or folds a project.
 *
 * Projects are flat siblings. A project row can only be moved up or down; it
 * can never be dropped inside another project. Conversations can be reordered,
 * moved under another project, or pinned. Pinning changes where a row is drawn,
 * never what a running conversation may access: the next conversation started
 * in the target project gets the extra folders (see resetNewExtras in app.js).
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.sidebarDrag = function ({ $, S, applyDrop, projectIdForThread, onEnd }) {
    const tree = $('project-tree');
    if (!tree) return;
    const reduced = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

    let pending = null; // pointer down, not yet a drag
    let drag = null; // active drag
    let suppressClickUntil = 0;
    let paintKey = ''; // the drop indicator currently drawn

    const rowKey = (el) => `${el.dataset.dragKind}:${el.dataset.dragId}`;

    function snapshot() {
      const map = new Map();
      for (const el of tree.querySelectorAll('[data-drag-kind][data-drag-id]')) map.set(rowKey(el), el.getBoundingClientRect());
      return map;
    }

    function threadById(id) {
      for (const list of Object.values(S.threadLists || {})) {
        const t = (list || []).find((x) => x.id === id);
        if (t) return t;
      }
      return null;
    }

    function projectIdOfRow(el) {
      const group = el && el.closest('.project-group');
      if (group && group.dataset.projectId) return group.dataset.projectId;
      const thread = el && el.closest('.thread-row');
      if (thread) return projectIdForThread(threadById(thread.dataset.dragId));
      return null;
    }

    function edge(y, el) {
      const r = el.getBoundingClientRect();
      const ratio = r.height ? (y - r.top) / r.height : 0.5;
      return ratio < 0.5 ? 'before' : 'after';
    }

    const ROW_LISTS = '.project-body-inner, .uncategorized-inner, .pinned-threads, .priority-inner';

    /**
     * The conversation row closest to `y` in one list. The gaps between rows
     * belong to the rows: hovering there used to hit the whole project block and
     * drop the conversation at the top of the project.
     */
    function nearestRow(list, y) {
      let best = null;
      let bestDistance = Infinity;
      for (const row of list.querySelectorAll(':scope > .thread-row[data-drag-id]')) {
        const r = row.getBoundingClientRect();
        if (!r.height) continue;
        const distance = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
        if (distance < bestDistance) {
          best = row;
          bestDistance = distance;
        }
      }
      return best;
    }

    /** What is under the pointer, in the vocabulary resolve() understands. */
    function hitTest(x, y) {
      const el = document.elementFromPoint(x, y);
      if (!el || !tree.contains(el)) return null;
      let row = el.closest('[data-drag-kind][data-drag-id]');
      if (!row && !el.closest('.show-more, .thread-empty')) {
        const list = el.closest(ROW_LISTS);
        if (list) row = nearestRow(list, y);
      }
      if (row) {
        const pinnedList = Boolean(row.closest('.pinned-threads'));
        const pinnedBlock = Boolean(row.closest('.pinned-section'));
        const group = row.closest('.project-group');
        if (row.dataset.dragKind === 'thread') {
          return {
            type: 'thread', id: row.dataset.dragId, el: row, y, group, pinnedList, pinnedBlock,
            priority: Boolean(row.closest('.priority-section')),
            uncat: Boolean(row.closest('.uncategorized-section')),
            location: edge(y, row)
          };
        }
        return { type: 'project', id: row.dataset.dragId, el: row, y, pinnedBlock, location: edge(y, row) };
      }
      const pin = el.closest('.pinned-section');
      if (pin) return { type: 'pin', el: pin, y };
      const uncat = el.closest('.uncategorized-section');
      if (uncat) return { type: 'uncat', el: uncat, y };
      const group = el.closest('.project-group');
      if (group && group.dataset.projectId) return { type: 'group', id: group.dataset.projectId, el: group, y };
      return { type: 'root', y };
    }

    /**
     * For a project drag, the project whose place the row would take. A
     * conversation or a project body stands for its project block: the upper
     * half inserts before it, the lower half after it.
     */
    function projectTargetForHit(hit) {
      if (hit.type === 'project') {
        // Measure against the whole block, like every other hit inside it. The
        // header's own midpoint used to send the line from the block's top edge
        // to its bottom edge, which can be a screen away for an open project.
        const groupEl = hit.el.closest('.project-group');
        if (groupEl) return projectTargetFromGroup(groupEl, hit.y);
        return {
          projectId: hit.id,
          position: hit.location,
          groupEl: hit.el.closest('.project-group'),
          pinned: hit.pinnedBlock
        };
      }
      if (hit.type === 'thread') {
        if (hit.pinnedList || !hit.group || !hit.group.dataset.projectId) return null;
        return projectTargetFromGroup(hit.group, hit.y);
      }
      if (hit.type === 'group') return projectTargetFromGroup(hit.el, hit.y);
      return null;
    }

    function projectTargetFromGroup(group, y) {
      if (!group.querySelector('.project-row')) return null;
      const r = group.getBoundingClientRect();
      return {
        projectId: group.dataset.projectId,
        position: y < r.top + r.height / 2 ? 'before' : 'after',
        groupEl: group,
        pinned: Boolean(group.closest('.pinned-section'))
      };
    }

    function resolve(hit, current) {
      if (!hit) return null;
      const pinnedProjects = (S.layout && S.layout.pinnedProjects) || [];
      const pinnedThreads = (S.layout && S.layout.pinnedThreads) || [];
      const kind = current.kind;
      const id = current.id;

      if (kind === 'project') {
        const isPinned = pinnedProjects.includes(id);
        if (hit.type === 'pin') return isPinned ? null : { action: 'pin-project', id };
        const target = projectTargetForHit(hit);
        if (target) {
          if (target.projectId === id) return null;
          if (target.pinned) {
            if (!isPinned) return { action: 'pin-project', id, beforeId: target.projectId, position: target.position };
            return { action: 'reorder-pinned-project', id, beforeId: target.projectId, position: target.position };
          }
          // A pinned project dropped back into the ordinary list leaves the
          // pinned block; applyDrop takes care of that part.
          return { action: 'move-project', id, beforeId: target.projectId, position: target.position };
        }
        if (hit.type === 'thread' && hit.pinnedList) return isPinned ? null : { action: 'pin-project', id };
        if (hit.type === 'root' || hit.type === 'uncat' || (hit.type === 'thread' && hit.uncat)) {
          return { action: 'move-project', id, beforeId: null };
        }
        return null;
      }

      // Conversations.
      const isPinned = pinnedThreads.includes(id);
      if (hit.type === 'pin') return isPinned ? null : { action: 'pin-thread', id };
      if (hit.type === 'thread') {
        if (hit.id === id) return null;
        if (hit.pinnedList) {
          if (!isPinned) return { action: 'pin-thread', id, beforeId: hit.id, position: hit.location };
          return { action: 'reorder-pinned-thread', id, beforeId: hit.id, position: hit.location };
        }
        if (hit.priority) {
          // The priority view has no project blocks. Dropping next to a row from
          // another project used to file the conversation under that project
          // without anything on screen saying so. Only reorder inside its own.
          const from = projectIdForThread(threadById(id)) || null;
          const to = projectIdForThread(threadById(hit.id)) || null;
          if (from !== to) return null;
          return { action: 'move-thread', id, projectId: from, beforeId: hit.id, position: hit.location };
        }
        const pid = hit.uncat ? null : projectIdOfRow(hit.el);
        return { action: 'move-thread', id, projectId: pid || null, beforeId: hit.id, position: hit.location };
      }
      if (hit.type === 'project') return { action: 'move-thread', id, projectId: hit.id, beforeId: null, atTop: true };
      if (hit.type === 'group') return { action: 'move-thread', id, projectId: hit.id, beforeId: null, atTop: true };
      if (hit.type === 'uncat') return { action: 'move-thread', id, projectId: null, atTop: true };
      return null;
    }

    function clearPaint() {
      for (const el of tree.querySelectorAll('.drop-before, .drop-after, .drop-inside, .drop-pin, .drop-group-before, .drop-group-after')) {
        el.classList.remove('drop-before', 'drop-after', 'drop-inside', 'drop-pin', 'drop-group-before', 'drop-group-after');
      }
    }

    function paintKeyFor(hit, kind) {
      if (!hit) return '';
      if (kind === 'project') {
        if (hit.type === 'pin') return 'pin-project';
        const target = projectTargetForHit(hit);
        if (target) return `project:${target.projectId}:${target.position}:${target.pinned ? 'p' : 'n'}`;
        if (hit.type === 'thread' && hit.pinnedList) return 'pin-thread-row';
        return 'project-end';
      }
      return `${hit.type}:${hit.id || ''}:${hit.location || ''}:${hit.pinnedList ? 'p' : ''}`;
    }

    /** The last ordinary project block: where "move to the end" lands. */
    function lastProjectGroup() {
      const groups = tree.querySelectorAll(':scope > .project-group');
      return groups.length ? groups[groups.length - 1] : null;
    }

    function paint(hit, kind) {
      // Draw only what a release here would actually do. A line over a spot
      // that resolves to nothing promised a move that never happened.
      const op = hit && drag ? resolve(hit, drag) : null;
      if (!op) hit = null;
      const key = paintKeyFor(hit, kind);
      const drawn = tree.querySelector('.drop-before, .drop-after, .drop-inside, .drop-pin, .drop-group-before, .drop-group-after');
      // Repaint only when the target changes (or a render wiped the marker);
      // otherwise the insertion line's reveal animation restarts on every pixel.
      if (key === paintKey && drawn) return;
      paintKey = key;
      clearPaint();
      if (!hit) return;
      if (kind === 'project') {
        if (hit.type === 'pin') {
          hit.el.classList.add('drop-pin');
          return;
        }
        const target = projectTargetForHit(hit);
        if (target && target.groupEl) {
          // Project rows stand for their whole block: the line belongs at the
          // block's outer edge, not between its header and its conversations.
          target.groupEl.classList.add(target.position === 'before' ? 'drop-group-before' : 'drop-group-after');
          return;
        }
        if (hit.type === 'thread' && hit.pinnedList) {
          const section = hit.el.closest('.pinned-section');
          if (section) section.classList.add('drop-pin');
          return;
        }
        if (op.action === 'move-project' && !op.beforeId) {
          const last = lastProjectGroup();
          if (last) last.classList.add('drop-group-after');
        }
        return;
      }

      if (hit.type === 'project') {
        const group = hit.el.closest('.project-group');
        (group || hit.el).classList.add('drop-inside');
      } else if (hit.type === 'thread') {
        hit.el.classList.add(hit.location === 'before' ? 'drop-before' : 'drop-after');
      } else if (hit.type === 'pin' || hit.type === 'uncat') {
        hit.el.classList.add('drop-pin');
      } else if (hit.type === 'group') {
        hit.el.classList.add('drop-inside');
      }
    }

    function updateGhost(x, y) {
      if (!drag || !drag.ghost) return;
      const dx = x - drag.startX;
      const dy = y - drag.startY;
      // Lift the ghost a little away from the pointer: the row underneath has
      // to stay readable, because that is where the insertion line lands.
      // Keep it inside the sidebar too; a row floating over the transcript
      // looks like it left the list.
      const lift = reduced.matches ? 0 : 22;
      const box = tree.getBoundingClientRect();
      const width = drag.ghost.offsetWidth || drag.ghost.getBoundingClientRect().width;
      const wanted = drag.rowLeft + dx + lift;
      const minLeft = box.left + 4;
      const left = Math.min(Math.max(wanted, minLeft), Math.max(minLeft, box.right - width - 4));
      const appliedDx = left - drag.rowLeft;
      drag.ghost.style.transform = `translate(${appliedDx}px, ${dy + lift}px) rotate(${reduced.matches ? 0 : 0.7}deg) scale(${reduced.matches ? 1 : 1.015})`;
      drag.lastX = x;
      drag.lastY = y;
    }

    function begin(e) {
      const row = pending.row;
      const rect = row.getBoundingClientRect();
      drag = {
        kind: pending.kind,
        id: pending.id,
        startX: pending.x,
        startY: pending.y,
        lastX: e.clientX,
        lastY: e.clientY,
        rowLeft: rect.left,
        before: snapshot(),
        hit: null,
        ghost: row.cloneNode(true)
      };
      const ghost = drag.ghost;
      ghost.classList.remove('active', 'enter', 'drag-source');
      ghost.classList.add('sidebar-drag-ghost');
      ghost.setAttribute('aria-hidden', 'true');
      if ('inert' in ghost) ghost.inert = true;
      ghost.style.width = `${rect.width}px`;
      ghost.style.left = `${rect.left}px`;
      ghost.style.top = `${rect.top}px`;
      document.body.appendChild(ghost);
      row.classList.add('drag-source');
      // Released outside the window, the pointerup would never arrive and the
      // drag (and the sidebar renders it holds back) would stay stuck. Capture
      // keeps the pointer's events coming here; losing focus cancels the drag.
      try { tree.setPointerCapture(e.pointerId); drag.pointerId = e.pointerId; } catch (_) { /* pointer already gone */ }
      window.addEventListener('blur', onCancel);
      document.body.classList.add('sidebar-dragging');
      window.addEventListener('keydown', onKey, true);
      drag.raf = requestAnimationFrame(autoScroll);
      updateGhost(e.clientX, e.clientY);
    }

    function autoScroll() {
      if (!drag) return;
      const box = tree.getBoundingClientRect();
      let delta = 0;
      if (drag.lastY < box.top + 42) delta = -Math.ceil((box.top + 42 - drag.lastY) / 4);
      else if (drag.lastY > box.bottom - 42) delta = Math.ceil((drag.lastY - (box.bottom - 42)) / 4);
      if (delta) {
        const before = tree.scrollTop;
        tree.scrollTop += Math.max(-18, Math.min(18, delta));
        if (tree.scrollTop !== before) {
          drag.hit = hitTest(drag.lastX, drag.lastY);
          paint(drag.hit, drag.kind);
        }
      }
      drag.raf = requestAnimationFrame(autoScroll);
    }

    function onMove(e) {
      if (!pending && !drag) return;
      if (pending && !drag) {
        if (Math.hypot(e.clientX - pending.x, e.clientY - pending.y) < 6) return;
        begin(e);
      }
      if (!drag) return;
      e.preventDefault();
      updateGhost(e.clientX, e.clientY);
      drag.hit = hitTest(e.clientX, e.clientY);
      paint(drag.hit, drag.kind);
    }

    function playFlip(before) {
      if (!before || reduced.matches) return;
      for (const el of tree.querySelectorAll('[data-drag-kind][data-drag-id]')) {
        const old = before.get(rowKey(el));
        if (!old) continue;
        const now = el.getBoundingClientRect();
        const dx = old.left - now.left;
        const dy = old.top - now.top;
        if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
        el.animate(
          [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }],
          { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
        );
      }
    }

    function finish() {
      const wasDragging = Boolean(drag);
      if (drag) {
        if (drag.pointerId !== undefined) {
          try { tree.releasePointerCapture(drag.pointerId); } catch (_) { /* already released */ }
        }
        cancelAnimationFrame(drag.raf);
        if (drag.ghost) drag.ghost.remove();
        document.body.classList.remove('sidebar-dragging');
        const source = tree.querySelector('.drag-source');
        if (source) source.classList.remove('drag-source');
        drag = null;
      }
      pending = null;
      paintKey = '';
      clearPaint();
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onCancel);
      // The sidebar holds its re-renders while a row is in flight (see
      // renderSidebar); let the held one through now.
      if (wasDragging && typeof onEnd === 'function') onEnd();
    }

    function onUp(e) {
      const current = drag;
      if (!current) {
        finish();
        return;
      }
      const hit = hitTest(e.clientX, e.clientY);
      const op = resolve(hit, current);
      const before = current.before;
      const scrollTop = tree.scrollTop;
      finish();
      // The click that follows a drag must not also open the conversation or
      // fold the project that was under the pointer.
      suppressClickUntil = Date.now() + 180;
      if (!op) return;
      applyDrop(op);
      // renderSidebar rebuilds the list synchronously; keep the reader's place
      // and let the old rows fly to their new homes.
      tree.scrollTop = scrollTop;
      requestAnimationFrame(() => {
        tree.scrollTop = scrollTop;
        playFlip(before);
      });
    }

    function onCancel() {
      finish();
    }

    function onKey(e) {
      if (e.key === 'Escape' && drag) {
        e.preventDefault();
        e.stopPropagation();
        finish();
        suppressClickUntil = Date.now() + 180;
      }
    }

    tree.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.isPrimary === false) return;
      if (Date.now() < suppressClickUntil) return;
      if (e.target.closest('button, a, input, textarea, select')) return;
      const row = e.target.closest('[data-drag-kind][data-drag-id]');
      if (!row || !tree.contains(row)) return;
      pending = { row, kind: row.dataset.dragKind, id: row.dataset.dragId, x: e.clientX, y: e.clientY };
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    });

    // Capture: stop the click that closes a drag from reaching the row handler.
    tree.addEventListener('click', (e) => {
      if (Date.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
  };
})();
