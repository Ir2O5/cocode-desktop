'use strict';

/*
 * macOS permission guide: re-granting after an update, the repair menu item and
 * screen control's first authorization. The main process owns the state
 * (main/permission-health.cjs); this file only draws it and forwards clicks, so
 * nothing in System Settings opens unless the user pressed a button here.
 */
(function () {
  const features = window.Features = window.Features || {};

  features.permissionGuide = function ({ S, api, h, icon, morph, toast, dialog, tr, motionReduced, takeover }) {
    const INFO = {
      screen: [tr('屏幕录制'), tr('让智能体看到它正在操作的窗口')],
      accessibility: [tr('辅助功能'), tr('让智能体点击和输入')],
      microphone: [tr('麦克风'), tr('仅用于语音输入，不需要可以跳过')],
      calendar: [tr('日历'), tr('供你授权过的 CoBot 查看和添加日程')],
      reminders: [tr('提醒事项'), tr('供你授权过的 CoBot 查看和添加提醒')],
      contacts: [tr('通讯录'), tr('供你授权过的 CoBot 查找联系人')]
    };
    const HEAD = {
      update: [tr('更新后需要重新授权'), tr('CoCode 更新后，macOS 可能不再认可之前的授权。请逐项重新开启，每一项都会等你点击后才开始。')],
      repair: [tr('系统权限'), tr('如果开关已经打开但功能仍不可用，可以在这里重新授权。每一项都会等你点击后才开始。')],
      setup: [tr('授权屏幕操作'), tr('屏幕操作需要以下 macOS 权限。每一项都会等你点击后才开始。')],
      takeover: [tr('开启接管模式'), tr('接管模式让 AI 看到并操作整个屏幕，你可以用语音或打字告诉它做什么。首次使用需要以下授权，每一项都会等你点击后才开始。')]
    };
    const TAKEOVER_INFO = { screen: tr('让 AI 看到整个屏幕'), microphone: tr('听你说话；跳过后只能打字') };
    // What the user agrees to by pressing 开始接管.
    const TAKEOVER_NOTES = [
      tr('默认模型是 DeepSeek V4.1 Flash；可以在 设置 › 模型服务 里更换接管模式模型和思考等级。'),
      tr('AI 会移动真实鼠标；你一动键鼠，它就会让行。'),
      tr('屏幕截图会发送给你选择的模型服务商。'),
      tr('接管期间麦克风保持开启，可以随时在悬浮条上关闭。'),
      tr('付款、密码、发送消息和删除数据前会先问你。')
    ];
    const STATUS = {
      pending: tr('待授权'), requested: tr('等待开启'), confirmed: tr('重启后核实'),
      granted: tr('已授权'), failed: tr('仍未生效'), skipped: tr('已跳过')
    };

    let ready = false;
    let state = null;
    let overlay = null;
    let card = null;
    let picked = null;
    let busy = false;

    const unsettled = (item) => ['pending', 'requested', 'failed'].includes(item.state);

    /** The row shown expanded: the user's pick, else the next one to handle. */
    function currentKey() {
      if (picked && state.items.some((item) => item.key === picked)) return picked;
      const next = state.items.find((item) => item.state === 'requested') || state.items.find(unsettled);
      return next ? next.key : null;
    }

    async function run(action) {
      if (busy) return;
      busy = true;
      paint();
      try {
        const next = await action();
        if (next && Array.isArray(next.items)) state = next;
      } catch (err) {
        toast(err.message, { kind: 'error' });
      } finally {
        busy = false;
        paint();
      }
    }

    const button = (key, text, onclick, kind = '') => h(`button.btn.small${kind}`, { type: 'button', 'data-key': key, text, disabled: busy, onclick });

    function detail(item) {
      const authorize = () => { picked = item.key; run(() => api.permissions.authorize(item.key)); };
      const skip = () => { picked = null; run(() => api.permissions.skip(item.key)); };
      const openSettings = () => run(() => api.permissions.openSettings(item.key));

      if (item.state === 'requested') {
        const hint = item.stalled
          ? tr('还没有检测到授权。请确认 CoCode 的开关已经打开；如果列表里没有 CoCode，请点「重新请求」。')
          : !item.auto
            ? tr('这一项暂时无法自动检测。打开开关后，请点「我已经打开了」。')
            : item.viaSettings
              ? tr('请在系统设置里打开 CoCode 的开关，开启后这里会自动更新。')
              : tr('请在 macOS 弹出的提示里选择「允许」。没有看到提示时，可以打开系统设置手动开启。');
        return h('div.perm-guide-detail', { 'data-key': 'detail' },
          h('p', { text: hint }),
          item.key === 'screen' ? h('p', { text: tr('如果 macOS 提示「退出并重新打开」，可以直接同意，重启后会从这里继续。') }) : null,
          h('div.perm-guide-actions', null,
            button('open', tr('打开系统设置'), openSettings),
            button('confirm', tr('我已经打开了'), () => { picked = null; run(() => api.permissions.confirm(item.key)); }),
            button('retry', tr('重新请求'), authorize, '.link')));
      }

      if (item.state === 'granted' || item.state === 'confirmed') {
        return h('div.perm-guide-detail', { 'data-key': 'detail' },
          h('p', { text: item.state === 'confirmed'
            ? tr('重启 CoCode 后会自动核实这一项是否生效。')
            : tr('macOS 显示已授权。如果功能仍不可用，可以清除旧记录后重新授权。') }),
          h('div.perm-guide-actions', null, button('again', tr('重新授权'), authorize)));
      }

      const steps = item.viaSettings
        ? [tr('点「开始授权」，macOS 会弹出系统提示'), tr('在提示里点「打开系统设置」，然后打开 CoCode 的开关'), tr('回到 CoCode，这里会自动显示结果')]
        : [tr('点「开始授权」，macOS 会弹出系统提示'), tr('在提示里选择「允许」')];
      return h('div.perm-guide-detail', { 'data-key': 'detail' },
        item.state === 'failed' ? h('p', { text: tr('重启后检测到这一项仍未生效，请重新授权一次。') }) : null,
        h('ol', null, ...steps.map((text) => h('li', { text }))),
        h('div.perm-guide-actions', null,
          button('authorize', tr('开始授权'), authorize, '.primary'),
          item.state === 'skipped' ? null : button('skip', tr('跳过'), skip)));
    }

    function row(item, index, open) {
      const [label, usual] = INFO[item.key];
      const purpose = (state.mode === 'takeover' && TAKEOVER_INFO[item.key]) || usual;
      const mark = item.state === 'granted' ? h('span.perm-guide-mark.ok', { html: icon('check') })
        : item.state === 'requested' ? h('span.perm-guide-mark', null, h('span.spinner'))
          : h('span.perm-guide-mark', { text: String(index + 1) });
      return h('div.perm-guide-item', { 'data-key': item.key, class: open ? 'open' : '' },
        h('button.perm-guide-row', {
          type: 'button', 'aria-expanded': String(open),
          onclick: () => { picked = item.key; paint(); }
        },
        mark,
        h('span.perm-guide-text', null, h('span.setting-label', { text: label }), h('span.setting-desc', { text: purpose })),
        h('span.perm-guide-status', { class: item.state, text: STATUS[item.state] })),
        open ? detail(item) : null);
    }

    const settled = (key) => state.items.some((item) => item.key === key && (item.state === 'granted' || item.state === 'confirmed'));

    function footer() {
      const starting = state.mode === 'takeover' && takeover;
      // The microphone can wait: takeover also works by typing.
      const left = state.items.filter((item) => unsettled(item) && !(starting && item.key === 'microphone')).length;
      if (left) {
        return [
          h('span.perm-guide-note', { text: tr('还有 {0} 项未处理', [left]) }),
          button('later', tr('稍后处理'), dismiss)
        ];
      }
      if (starting && !(settled('screen') && settled('accessibility'))) {
        return [
          h('span.perm-guide-note', { text: tr('屏幕录制和辅助功能都授权后才能接管') }),
          button('later', tr('稍后处理'), dismiss)
        ];
      }
      if (state.needsRestart) {
        return [
          h('span.perm-guide-note', { text: tr('重启 CoCode 后授权才会生效，并会自动核实结果。') }),
          button('later', tr('稍后重启'), dismiss),
          button('restart', tr('重启 CoCode'), restart, '.primary')
        ];
      }
      if (starting) {
        return [
          h('span.perm-guide-note'),
          button('later', tr('取消'), dismiss),
          button('takeover', tr('开始接管'), startTakeover, '.primary')
        ];
      }
      return [h('span.perm-guide-note'), button('done', tr('完成'), dismiss, '.primary')];
    }

    function render() {
      const [title, intro] = HEAD[state.mode] || HEAD.repair;
      const current = currentKey();
      return h('div.dialog.perm-guide', { role: 'dialog', 'aria-modal': 'true', 'aria-label': title, tabindex: '-1' },
        h('h3', { text: title }),
        h('p.dialog-body', { text: intro }),
        state.mode === 'takeover' ? h('ul.perm-guide-notes', { 'data-key': 'notes' }, ...TAKEOVER_NOTES.map((text) => h('li', { text }))) : null,
        h('div.perm-guide-list', null, ...state.items.map((item, index) => row(item, index, item.key === current))),
        h('div.dialog-actions.perm-guide-footer', null, ...footer()));
    }

    function close() {
      if (!overlay) return;
      const leaving = overlay;
      overlay = null;
      card = null;
      picked = null;
      leaving.classList.add('leaving');
      setTimeout(() => leaving.remove(), motionReduced() ? 0 : 160);
    }

    function paint() {
      if (!ready || !state) return;
      if (!state.open) {
        close();
        if (state.notice === 'restored') {
          state = { ...state, notice: null };
          toast(tr('系统权限已核实，全部生效'));
          api.permissions.dismiss().catch(() => {});
        }
        return;
      }
      if (overlay) {
        card = morph(card, render());
        // Keep Escape and Tab inside when the focused button was replaced.
        if (document.activeElement === document.body) card.focus();
        return;
      }
      card = render();
      overlay = h('div.dialog-overlay', null, card);
      overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') dismiss(); });
      document.body.appendChild(overlay);
      card.focus();
    }

    function dismiss() {
      const waiting = state.needsRestart;
      const left = state.mode !== 'takeover' && state.items.some(unsettled); // takeover asks again from its button
      run(() => api.permissions.dismiss()).then(() => {
        if (state.open) return;
        if (waiting) toast(tr('已授权的项目会在下次启动 CoCode 后生效'));
        else if (left) toast(tr('可以随时从菜单「CoCode › 修复系统权限…」继续'));
      });
    }

    async function startTakeover() {
      await run(() => api.permissions.dismiss());
      if (state.open) return;
      try {
        await takeover.start();
      } catch (err) {
        toast(tr('接管模式开启失败：{0}', [err.message]), { kind: 'error' });
      }
    }

    async function restart() {
      // They have read what takeover does; after the restart it starts directly.
      if (state.mode === 'takeover' && takeover) takeover.acknowledge();
      if (S.runningThreads.size) {
        const ok = await dialog({
          title: tr('重启 CoCode'),
          body: tr('还有任务正在运行，立即重启会中断这些任务。确定现在重启吗？'),
          confirmText: tr('立即重启'), danger: true
        });
        if (!ok) return;
      }
      run(() => api.permissions.restart());
    }

    function update(next) {
      if (!next) return;
      // An item that just settled hands over to the next one.
      const before = state && state.items.find((item) => item.key === picked);
      const after = next.items.find((item) => item.key === picked);
      if (before && after && unsettled(before) && !unsettled(after)) picked = null;
      state = next;
      paint();
    }

    if (api.platform === 'darwin') api.on.permissionGuide(update);

    return {
      /** The main screen is visible: show a guide that is already waiting. */
      ready() {
        if (ready || api.platform !== 'darwin') return;
        ready = true;
        api.permissions.state().then(update).catch(() => {});
      }
    };
  };
})();
