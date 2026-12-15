'use strict';

/*
 * Background shells started by the Claude channel's bash_background tool.
 *
 * They keep running after the turn that started them, so the chat needs a
 * persistent "process running" surface instead of a tool row that already says
 * "completed". The main process reads the plugin's jobs.json and exposes it as
 * bg:*; this module paints the topbar chip and its details popover.
 */
(function () {
  const features = (window.Features = window.Features || {});

  features.backgroundTasks = function ({ S, api, $, h, icon, toast, popover, tr }) {
    let tasks = [];
    let lastAt = 0;
    let lastThread = null;
    let loading = null;
    let tick = null;

    const chip = () => $('bg-chip');
    const running = () => tasks.filter((t) => t.status === 'running');

    function elapsed(ms) {
      const sec = Math.max(0, Math.round(ms / 1000));
      if (sec < 60) return tr('{0} 秒', [sec]);
      const min = Math.floor(sec / 60);
      if (min < 60) return tr('{0} 分 {1} 秒', [min, sec % 60]);
      const hr = Math.floor(min / 60);
      return tr('{0} 小时 {1} 分', [hr, min % 60]);
    }

    function statusText(task) {
      return {
        running: tr('进程运行中'),
        exited: tr('已结束'),
        killed: tr('已停止'),
        stopped: tr('进程已退出')
      }[task.status] || task.status;
    }

    function paintChip() {
      const btn = chip();
      if (!btn) return;
      const live = running().length;
      btn.hidden = tasks.length === 0;
      btn.classList.toggle('ended', live === 0);
      const label = btn.querySelector('#bg-chip-text');
      if (label) label.textContent = live ? tr('{0} 个进程运行中', [live]) : tr('后台进程');
      btn.title = live ? tr('{0} 个后台进程正在运行', [live]) : tr('查看后台进程');
    }

    function refreshTimes() {
      // The chip shows only a count. Elapsed time exists in the popover only.
      const panel = !document.hidden && !window.UI.frames.hidden && document.querySelector('.bg-popover:not(.leaving)');
      if (!panel || !tasks.some((task) => task.status === 'running')) {
        clearInterval(tick);
        tick = null;
        return;
      }
      tick ??= setInterval(refreshTimes, 1000);
      const now = Date.now();
      for (const el of panel.querySelectorAll('.bg-task[data-start]')) {
        const start = Number(el.dataset.start) || now;
        const time = el.querySelector('.bg-task-time');
        if (time) time.textContent = elapsed(now - start);
      }
    }

    function paintPanel() {
      const panel = document.querySelector('.bg-popover');
      if (!panel) return;
      const fresh = buildPanel();
      panel.innerHTML = '';
      panel.appendChild(fresh);
      refreshTimes();
    }

    function taskRow(task) {
      const live = task.status === 'running';
      const output = h('pre.bg-task-output', { hidden: true });
      const body = h('div.bg-task-body', null,
        h('div.bg-task-command', { text: task.command || task.description || '' }),
        output);
      const outBtn = h('button.btn.small', {
        type: 'button',
        text: tr('查看输出'),
        onclick: async (e) => {
          e.stopPropagation();
          if (!output.hidden) { output.hidden = true; outBtn.textContent = tr('查看输出'); return; }
          output.hidden = false;
          outBtn.textContent = tr('收起输出');
          output.textContent = tr('读取中…');
          try { output.textContent = (await api.bg.output(task.id)) || tr('（暂无输出）'); }
          catch (err) { output.textContent = err.message; }
        }
      });
      const killBtn = live ? h('button.btn.small.danger', {
        type: 'button',
        text: tr('停止'),
        onclick: async (e) => {
          e.stopPropagation();
          killBtn.disabled = true;
          try {
            await api.bg.kill(task.id);
            toast(tr('已请求停止 {0}', [task.id]));
            await refresh(true);
          } catch (err) {
            killBtn.disabled = false;
            toast(err.message, { kind: 'error' });
          }
        }
      }) : null;
      return h('div.bg-task', { 'data-start': task.started || '' },
        h('div.bg-task-head', null,
          h('span.bg-task-dot', { class: live ? 'running' : 'ended' }),
          h('div.bg-task-main', null,
            h('div.bg-task-title', { text: task.description || task.command || task.id }),
            h('div.bg-task-meta', null,
              h('span.bg-task-status', { class: live ? 'running' : 'ended', text: statusText(task) }),
              h('span.bg-task-time', { text: task.started ? elapsed(Date.now() - task.started) : '' }),
              h('code', { text: task.id }))),
          h('div.bg-task-actions', null, outBtn, killBtn)),
        body);
    }

    function buildPanel() {
      const live = running().length;
      const box = h('div.bg-panel');
      box.appendChild(h('div.bg-panel-head', null,
        h('div.bg-panel-title', null,
          h('strong', { text: tr('后台进程') }),
          live ? h('span.badge', { text: tr('{0} 个运行中', [live]) }) : null),
        h('div.bg-panel-sub', { text: tr('AI 启动的脚本会继续运行，即使这一轮已经结束。') })));
      if (!tasks.length) {
        box.appendChild(h('div.skill-empty', { text: tr('还没有后台进程') }));
        return box;
      }
      for (const task of tasks) box.appendChild(taskRow(task));
      return box;
    }

    async function refresh(force = false) {
      const threadId = S.activeThreadId || '';
      if (threadId !== lastThread) {
        lastThread = threadId;
        tasks = [];
        paintChip();
        paintPanel();
        force = true;
      }
      const now = Date.now();
      if (!force && now - lastAt < 700) return;
      lastAt = now;
      if (loading && loading.threadId === threadId) return loading.promise;
      const request = { threadId, promise: null };
      loading = request;
      request.promise = (api.bg && typeof api.bg.list === 'function' ? api.bg.list(threadId || '') : Promise.resolve([]))
        .then((list) => {
          if (loading !== request || (S.activeThreadId || '') !== threadId) return;
          tasks = Array.isArray(list) ? list : [];
          paintChip();
          paintPanel();
        })
        .catch(() => {})
        .finally(() => { if (loading === request) loading = null; });
      return request.promise;
    }

    function openPanel() {
      const btn = chip();
      if (!btn) return;
      popover(btn, { content: buildPanel(), width: 520, className: 'bg-popover', align: 'end' });
      refreshTimes();
    }

    const btn = chip();
    if (btn) btn.addEventListener('click', (e) => { e.stopPropagation(); openPanel(); });
    document.addEventListener('visibilitychange', refreshTimes);
    document.addEventListener('cocode:window-visibility', refreshTimes);
    if (api.on && api.on.bgChanged) api.on.bgChanged(() => refresh(true));
    setTimeout(() => refresh(true), 800);

    return { refresh, open: openPanel };
  };
})();
