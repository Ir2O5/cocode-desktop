'use strict';

/*
 * The branch icon in the topbar: run a conversation in an independent copy of
 * the project (a git worktree, see src/main/worktree.cjs).
 *
 * - Shown only when the folder is in a git repository; for everyone else the
 *   topbar looks exactly as before.
 * - New conversation: the icon toggles "start in an independent copy". It lights
 *   up while on, and the next message creates the copy and runs there.
 * - Conversation in a copy: the icon is lit; it shows what changed and offers
 *   merge into the project, open the folder, or throw the copy away.
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.worktree = function ({ $, S, api, h, popover, dialog, toast, tr, activeProject, showNewThread }) {
    const infoCache = new Map(); // folder -> { git, worktree, at }
    let wantNext = false; // "start the next new conversation in a copy"

    function folderNow() {
      const view = S.views.get(S.activeThreadId);
      if (view) return view.cwd || (view.meta && view.meta.cwd) || null;
      if (S.activeThreadId) return null;
      const p = activeProject();
      return p ? p.path : null;
    }

    async function infoFor(dir, fresh = false) {
      const hit = infoCache.get(dir);
      if (!fresh && hit && Date.now() - hit.at < 30000) return hit;
      let info = { git: false, worktree: null };
      try {
        info = await api.worktree.info(dir);
      } catch (_) {}
      const entry = { ...info, at: Date.now() };
      infoCache.set(dir, entry);
      return entry;
    }

    let renderSeq = 0;
    async function render() {
      const btn = $('btn-worktree');
      if (!btn) return;
      const seq = ++renderSeq;
      const dir = folderNow();
      if (!dir) {
        btn.hidden = true;
        return;
      }
      const info = await infoFor(dir);
      if (seq !== renderSeq) return;
      btn.hidden = !info.git;
      const inCopy = Boolean(info.worktree);
      const lit = inCopy || (!S.activeThreadId && wantNext);
      btn.classList.toggle('active', lit);
      btn.title = inCopy ? tr('独立副本：{0}', [info.worktree.branch]) : !S.activeThreadId && wantNext ? tr('新对话将在独立副本中运行') : tr('独立副本');
    }

    /** Called by submit() before a new conversation starts: the folder to run in. */
    async function cwdForNewThread(dir) {
      if (!wantNext || !dir) return { cwd: dir, copy: null };
      const info = await infoFor(dir, true);
      if (!info.git) return { cwd: dir, copy: null };
      const copy = await api.worktree.create(dir);
      wantNext = false;
      return { cwd: copy.cwd, copy };
    }

    async function attach(copy, threadId) {
      if (!copy) return;
      await api.worktree.attach(copy.path, threadId).catch(() => {});
      infoCache.clear();
      toast(tr('已在独立副本中开始：{0}。项目原来的文件不会被改动。', [copy.branch]));
      render();
    }

    function explain() {
      return h('div.worktree-pop', null,
        h('div.worktree-pop-title', { text: tr('在独立副本中运行') }),
        h('div.worktree-pop-desc', { text: tr('智能体在项目的一份独立副本（git 工作树）里改代码，你正在用的文件不受影响；可以同时开几个对话各改各的。做完后可以合并回项目，或者整个丢弃。') }));
    }

    async function openMenu(anchor) {
      // The branch icon moved into the 更多 menu; the menu button is the anchor.
      const btn = anchor || $('btn-worktree');
      if (!btn) return;
      const dir = folderNow();
      if (!dir) return;
      const info = await infoFor(dir, true);
      if (!info.git) {
        toast(tr('这个文件夹不是 git 仓库，独立副本需要 git。'));
        return;
      }

      if (!S.activeThreadId) {
        popover(btn, {
          align: 'end',
          width: 300,
          content: explain(),
          items: [{ label: tr('新对话在独立副本中运行'), icon: 'branch', checked: wantNext, onClick: () => { wantNext = !wantNext; render(); } }]
        });
        return;
      }

      if (!info.worktree) {
        popover(btn, {
          align: 'end',
          width: 300,
          content: explain(),
          items: [{ label: tr('新建对话并在独立副本中运行'), sub: tr('这个对话已经直接在项目里运行'), icon: 'plus', onClick: () => { wantNext = true; showNewThread(); render(); } }]
        });
        return;
      }

      const wt = info.worktree;
      let st = null;
      try {
        st = await api.worktree.status(wt.path);
      } catch (err) {
        toast(err.message, { kind: 'error' });
        return;
      }
      const summary = st.missing
        ? tr('副本文件夹已不存在')
        : st.files || st.commits
          ? tr('{0} 个文件有改动（+{1} −{2}）', [st.files, st.add, st.del])
          : tr('还没有改动');
      popover(btn, {
        align: 'end',
        width: 300,
        content: h('div.worktree-pop', null,
          h('div.worktree-pop-title', { text: tr('独立副本') }),
          h('div.worktree-pop-desc', null, h('code', { text: wt.branch })),
          h('div.worktree-pop-desc', { text: summary })),
        items: [
          { label: tr('合并回项目'), sub: tr('把副本里的改动合并到项目当前分支'), icon: 'check', disabled: st.missing, onClick: () => merge(wt) },
          { label: tr('在文件夹中打开副本'), icon: 'folder', disabled: st.missing, onClick: () => api.showInFolder(wt.path) },
          'separator',
          { label: tr('丢弃副本'), icon: 'trash', danger: true, onClick: () => discard(wt, st) }
        ]
      });
    }

    async function merge(wt) {
      if (S.runningThreads.has(S.activeThreadId)) {
        toast(tr('智能体还在副本里工作，完成后再合并'), { kind: 'warn' });
        return;
      }
      try {
        const res = await api.worktree.merge(wt.path);
        if (res.nothing) toast(tr('副本里没有需要合并的改动'));
        else toast(tr('已合并到项目的 {0} 分支', [res.into]));
      } catch (err) {
        toast(err.message, { kind: 'error', timeout: 10000 });
      }
      infoCache.clear();
      render();
    }

    async function discard(wt, st) {
      const changed = st && (st.files || st.commits);
      const ok = await dialog({
        title: tr('丢弃这个独立副本？'),
        body: changed
          ? tr('副本里还有没合并的改动，丢弃后无法恢复。项目本身不受影响；这个对话之后不能再继续工作。')
          : tr('项目本身不受影响；这个对话之后不能再继续工作。'),
        confirmText: tr('丢弃'),
        danger: true
      });
      if (!ok) return;
      try {
        await api.worktree.discard(wt.path);
        toast(tr('副本已丢弃'));
      } catch (err) {
        toast(err.message, { kind: 'error' });
      }
      infoCache.clear();
      render();
    }

    /** Conversations that run in a copy belong to the project the copy was made from. */
    async function extraFoldersFor(projectPath) {
      try {
        return (await api.worktree.list(projectPath)).map((x) => x.cwd);
      } catch (_) {
        return [];
      }
    }

    document.addEventListener('cocode:active-thread', () => render());

    return { renderWorktree: render, cwdForNewThread, attachWorktree: attach, worktreeFoldersFor: extraFoldersFor, worktreeWanted: () => wantNext, openWorktreeMenu: openMenu };
  };
})();
