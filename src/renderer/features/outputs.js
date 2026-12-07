'use strict';

/*
 * What a conversation produced: the latest diff (header toggle + side panel) and
 * the files the agent wrote, for the 「成果」 panel.
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.outputs = function ({ $, S, api, diffStats, scheduleTurnRender }) {
    function latestDiff(view) {
      if (!view) return null;
      for (let i = view.turns.length - 1; i >= 0; i--) if (view.turns[i].diff) return view.turns[i];
      return null;
    }

    function renderDiffToggle() {
      const view = S.views.get(S.activeThreadId);
      const turn = latestDiff(view);
      const btn = $('btn-toggle-diff');
      if (!turn) {
        btn.hidden = true;
      } else {
        const st = diffStats(turn.diff);
        btn.hidden = false;
        $('diff-add-count').textContent = `+${st.add}`;
        $('diff-del-count').textContent = `-${st.del}`;
      }
      const count = (view?.displayOutputs || view?.outputs || []).length;
      const ob = $('btn-outputs');
      const wasHidden = ob.hidden;
      ob.hidden = count === 0;
      if ($('outputs-count').textContent !== String(count) && !wasHidden) {
        ob.classList.remove('bump');
        void ob.offsetWidth;
        ob.classList.add('bump');
      }
      $('outputs-count').textContent = String(count);
    }

    function openDiffPanel(turn) {
      window.Panel.openDiff(S.views.get(S.activeThreadId), turn);
    }

    function toggleDiffPanel() {
      if (window.Panel.isOpen() && window.Panel.tab() === 'diff') {
        window.Panel.close();
        return;
      }
      const view = S.views.get(S.activeThreadId);
      if (view) window.Panel.openDiff(view, latestDiff(view));
    }

    function toggleOutputsPanel() {
      if (window.Panel.isOpen() && window.Panel.tab() === 'outputs') {
        window.Panel.close();
        return;
      }
      const view = S.views.get(S.activeThreadId);
      if (view) window.Panel.openOutputs(view);
    }

    /** Inherited files are visible, but only this conversation's own files are saved. */
    function attachOutputs(view) {
      const own = view.outputs || [];
      const inherited = view.inheritedOutputs || [];
      const visible = new Map(inherited.map((o) => [normPath(o.path), o]));
      for (const o of own) visible.set(normPath(o.path), o);
      view.displayOutputs = [...visible.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const t of view.turns) t.outputs = (t._inherited ? inherited : own).filter((o) => o.turnId === t.id);
    }

    /**
     * Files the agent itself touched in this turn. Used to keep the outputs panel
     * honest: scanning the folder by timestamp alone would also collect whatever
     * the user edited in another app while the turn was running.
     */
    function agentTouchedPaths(view, turn) {
      const home = (S.info && S.info.home) || '';
      const out = new Set();
      const isAbs = (p) => /^(?:[a-zA-Z]:[\\/]|[\\/])/.test(p);
      const add = (p) => {
        if (typeof p !== 'string' || !p.trim()) return;
        // `~/.codex-agent/…` belongs to the home folder, not the workspace; the
        // shared resolver keeps those apart and still handles relative paths.
        out.add(window.FilePaths.resolve(p.trim().replace(/^"|"$/g, ''), view.cwd, home));
      };
      for (const item of turn.items || []) {
        // Patch application: codex reports every file it wrote.
        if (item.type === 'fileChange') {
          for (const c of item.changes || []) add(c && c.path);
        }
        // MCP tools (office, screen control, user connectors) receive file paths as
        // arguments; they are the only trace of documents edited outside a patch.
        if (item.type === 'mcpToolCall' && item.arguments && typeof item.arguments === 'object') {
          const walk = (v, depth) => {
            if (depth > 4 || v === null || v === undefined) return;
            if (typeof v === 'string') {
              if (v.length < 260 && (isAbs(v) || /[\\/]/.test(v)) && /\.[a-zA-Z0-9]{1,6}$/.test(v)) add(v);
            } else if (Array.isArray(v)) {
              for (const x of v) walk(x, depth + 1);
            } else if (typeof v === 'object') {
              for (const x of Object.values(v)) walk(x, depth + 1);
            }
          };
          walk(item.arguments, 0);
        }
      }
      // The turn diff names every changed file, including ones edited by shell commands.
      for (const line of String(turn.diff || '').split('\n')) {
        const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
        if (m) add(m[2]);
      }
      return [...out];
    }

    const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/$/, '');

    /**
     * Paths that other loaded conversations in the same folder reported touching
     * themselves (patches, MCP arguments, diffs) or that they already list as
     * their own outputs. Only conversations whose turns are in memory can be
     * consulted; that covers the common case of two chats open side by side.
     */
    function pathsClaimedElsewhere(view) {
      const root = normPath(view.cwd);
      const out = new Set();
      for (const other of S.views.values()) {
        if (!other || other === view || normPath(other.cwd) !== root) continue;
        for (const t of other.turns || []) {
          if (t._inherited) continue;
          for (const p of agentTouchedPaths(other, t)) out.add(normPath(p));
        }
      }
      return out;
    }

    /** After a turn: find files created/changed in the workspace during it. */
    async function collectOutputs(view, turn) {
      if (!view.cwd) return;
      const since = (turn.startedAt ? turn.startedAt * 1000 : turn._localStart || Date.now()) - 1500;
      const mine = agentTouchedPaths(view, turn);
      let found = [];
      try {
        found = await api.outputs.scan(view.cwd, since, { include: mine, threadId: view.id });
      } catch (_) {
        return;
      }
      // "Born during this turn" is only a guess about who made a file. Another
      // conversation working in the same folder at the same time creates files
      // too, and without this check every one of them was listed as this
      // conversation's output as well. A file this turn never reported is
      // dropped when some other conversation did report it.
      const own = new Set(mine.map(normPath));
      const others = pathsClaimedElsewhere(view);
      found = found.filter((f) => own.has(normPath(f.path)) || !others.has(normPath(f.path)));
      if (!found.length) return;
      const byPath = new Map((view.outputs || []).map((o) => [o.path, o]));
      for (const f of found) {
        const prev = byPath.get(f.path);
        byPath.set(f.path, { ...f, created: prev ? prev.created : f.created, turnId: turn.id });
      }
      view.outputs = [...byPath.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
      attachOutputs(view);
      api.outputs.save(view.id, view.outputs).catch(() => {});
      if (view.id === S.activeThreadId) {
        renderDiffToggle();
        scheduleTurnRender(view.id, turn.id);
        window.Panel.refresh(view);
      }
    }

    return { attachOutputs, collectOutputs, openDiffPanel, renderDiffToggle, toggleDiffPanel, toggleOutputsPanel };
  };
})();
