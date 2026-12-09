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

    /** `bgjob run --b64 …` hides the real command; decode it before looking for paths. */
    function decodedCommand(cmd) {
      const text = Array.isArray(cmd) ? cmd.join(' ') : String(cmd || '');
      return text.replace(/(?:COCODE_BG_STYLE=\w+ )?bg(?:job)? run --after \d+ --b64 ([A-Za-z0-9+/=]+)/g, (all, b64) => {
        try { return new TextDecoder().decode(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))); } catch (_) { return all; }
      });
    }

    /** File-looking arguments of a shell command, quoted or bare. */
    function commandPaths(cmd) {
      const out = [];
      const scan = (text, depth) => {
        for (const m of text.matchAll(/"([^"\n]+)"|'([^'\n]+)'|([^\s"';&|<>]+)/g)) {
          const quoted = m[1] !== undefined || m[2] !== undefined;
          const token = (m[1] || m[2] || m[3] || '').trim();
          if (!token) continue;
          if (quoted && /\s/.test(token)) {
            // A quoted path may carry spaces; a quoted command (`-lc '…'`) hides
            // its own arguments one level down.
            if (/^(?:~|[a-zA-Z]:[\\/]|[\\/])/.test(token) && /\.[a-zA-Z0-9]{1,8}$/.test(token)) out.push(token);
            else if (depth < 2) scan(token, depth + 1);
            continue;
          }
          if (token.length > 300) continue;
          if ((token.startsWith('~') || /[\\/]/.test(token)) && /\.[a-zA-Z0-9]{1,8}$/.test(token)) out.push(token);
        }
      };
      scan(decodedCommand(cmd), 0);
      return out;
    }

    const turnStartMs = (turn) => (turn && turn.startedAt ? turn.startedAt * 1000 : (turn && turn._localStart) || 0);
    const turnEndMs = (turn) => (turn && turn.completedAt ? turn.completedAt * 1000 : Date.now());

    /**
     * Files the agent itself touched in this turn. Used to keep the outputs panel
     * honest: scanning the folder by timestamp alone would also collect whatever
     * the user edited in another app while the turn was running.
     *
     * `commands` reads paths out of shell commands too. That is evidence of a
     * mention, not of a write, so it is only used for ownership claims, never to
     * add a file to this turn's outputs.
     */
    function agentTouchedPaths(view, turn, opts = {}) {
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
        if (opts.commands && item.type === 'commandExecution') {
          for (const p of commandPaths(item.command)) add(p);
        }
      }
      // The turn diff names every changed file, including ones edited by shell commands.
      if (opts.diff !== false) {
        for (const line of String(turn.diff || '').split('\n')) {
          const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
          if (m) add(m[2]);
        }
      }
      return [...out];
    }

    const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/$/, '');

    /**
     * Paths that other loaded conversations in the same folder reported touching
     * themselves (patches, MCP arguments, shell commands, diffs). Only turns that
     * were running while this one ran can have produced files in its window, and
     * only conversations whose turns are in memory can be consulted; together
     * that covers two chats working side by side.
     */
    function pathsClaimedElsewhere(view, turn) {
      const root = normPath(view.cwd);
      const out = new Set();
      const start = turnStartMs(turn);
      const end = turnEndMs(turn);
      for (const other of S.views.values()) {
        if (!other || other === view || normPath(other.cwd) !== root) continue;
        for (const t of other.turns || []) {
          if (t._inherited) continue;
          if (turnEndMs(t) < start || turnStartMs(t) > end) continue;
          for (const p of agentTouchedPaths(other, t, { commands: true })) out.add(normPath(p));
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
      // Only an explicit report from this turn (patch, MCP argument, command)
      // outranks another conversation's claim; a shared turn diff is too coarse
      // to prove authorship when two chats run at once.
      const claims = new Map();
      const othersFor = (t) => {
        const key = t.id || '';
        if (!claims.has(key)) claims.set(key, pathsClaimedElsewhere(view, t));
        return claims.get(key);
      };
      const own = new Set(agentTouchedPaths(view, turn, { commands: true, diff: false }).map(normPath));
      found = found.filter((f) => own.has(normPath(f.path)) || !othersFor(turn).has(normPath(f.path)));
      if (!found.length) return;
      const strong = new Map();
      const strongFor = (t) => {
        const key = t.id || '';
        if (!strong.has(key)) strong.set(key, new Set(agentTouchedPaths(view, t, { commands: true, diff: false }).map(normPath)));
        return strong.get(key);
      };
      const byPath = new Map((view.outputs || []).filter((o) => {
        // A file another conversation was writing while this output's turn ran
        // was attributed to this one by an earlier build; let the real owner keep it.
        const t = (view.turns || []).find((x) => x.id === o.turnId);
        if (!t || t._inherited) return true;
        return !othersFor(t).has(normPath(o.path)) || strongFor(t).has(normPath(o.path));
      }).map((o) => [o.path, o]));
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
