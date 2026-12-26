'use strict';

/*
 * Settings › 安全: the default permission for conversations, outbound network,
 * voice input and CoBot rules. Screen control (Cocode-cua over MCP) has its
 * own page under 通用 › 屏幕操作 (renderScreenPage below).
 */
(function () {
  const tr = window.I18N.t;
  const { h, icon, toast, dialog } = window.UI;
  const api = window.agent;

  const APPROVALS = [
    ['step', tr('逐步确认'), tr('截图和读取界面不用确认，每次点击、输入都先问你')],
    ['auto', tr('自动'), tr('由智能体按操作的风险判断何时需要你确认（推荐）')]
  ];

  const TAKEOVER_SHORTCUTS = ['Alt+Shift+Space', 'Control+Shift+Space', 'Alt+Space', ''];
  const ACTION_SPEEDS = [
    ['deliberate', tr('从容'), tr('每次点击和输入之间稍作停顿，方便你看清智能体的操作')],
    ['balanced', tr('平衡（默认）'), tr('保留控件点击后的反馈检查，减少重复等待。')],
    ['fast', tr('快速'), tr('缩短连续点击之间的等待，仍会检查指定的界面状态。')]
  ];

  const INDICATORS = [
    ['glow', tr('屏幕光晕')],
    ['pip', tr('画中画')],
    ['both', tr('两者')],
    ['off', tr('关闭')]
  ];

  const GLOW_STYLES = [
    ['rainbow', tr('彩虹')],
    ['orange', tr('橙色')]
  ];

  // false, or the latest { received, total } of a running component download.
  let installing = false;
  const SIZE_HINT = { darwin: '53 MB', win32: '36 MB', linux: '37 MB' };

  // While System Settings is open, poll so the row turns green by itself.
  let permissionWatch = null;
  function watchPermissions(rerender) {
    clearInterval(permissionWatch);
    let left = 60;
    permissionWatch = setInterval(async () => {
      const st = await api.screen.status().catch(() => null);
      const p = st && st.permissions;
      if (--left <= 0 || !p || (p.accessibility && p.screenRecording) || st.needsRelaunch) {
        clearInterval(permissionWatch);
        if (p) rerender();
      }
    }, 2000);
  }

  /** Local copy of the settings-page switch; UI.js has no shared one. */
  function switchFor(checked, onChange) {
    const input = h('input', { type: 'checkbox', role: 'switch' });
    input.checked = Boolean(checked);
    input.addEventListener('change', () => onChange(input.checked));
    return h('label.switch', null, input, h('span.switch-track', null, h('span.switch-thumb')));
  }

  async function render(root, ui) {
    const rerender = () => {
      const scroll = root.closest('.settings-pane');
      const top = scroll ? scroll.scrollTop : 0;
      render(root, ui).then(() => { if (scroll) scroll.scrollTop = top; });
    };
    const settings = await api.getSettings();
    root.innerHTML = '';

    // Default permission
    const perms = window.App.permissions();
    const s = ui.section(tr('对话权限'), tr('新对话默认使用的权限。也可以在输入框下方随时为当前对话切换。'));
    const list = h('div.list');
    for (const [key, p] of Object.entries(perms)) {
      const active = settings.permissionMode === key;
      list.appendChild(h('button.perm-option', {
        type: 'button',
        class: active ? 'active' : '',
        html: `<span class="skill-icon">${icon(p.icon)}</span><span class="skill-text"><span class="setting-label">${p.label}</span><span class="setting-desc">${p.desc}</span></span>${active ? icon('check', 'perm-check') : ''}`,
        onclick: async () => {
          if (active) return;
          if (key === 'fullAccess' && !(await dialog({ title: tr('默认使用完全访问？'), body: tr('智能体将不经批准读写任意文件、运行任意命令并访问网络，只有删除、强制覆盖等高风险操作会先问你。只在你信任智能体处理的任务时开启。'), confirmText: tr('开启'), danger: true }))) return;
          try {
            window.App.settingsChanged(await api.updateSettings({ permissionMode: key }));
          } catch (err) {
            toast(err.message, { kind: 'error' });
          }
          rerender();
        }
      }));
    }
    s.appendChild(list);
    root.appendChild(s);

    if (api.platform === 'darwin') {
      const disk = ui.section(tr('完全磁盘访问'), tr('可选，默认关闭。只在任务确实需要访问 macOS 受保护的数据时开启，不会改变对话审批规则。'));
      const open = () => api.openFullDiskSettings().catch((err) => toast(err.message, { kind: 'error' }));
      const toggle = switchFor(settings.fullDiskAccessRequested, async (on) => {
        const accepted = !on || await dialog({
          title: tr('打开完全磁盘访问设置？'),
          body: tr('完全磁盘访问可以让 CoCode 访问受保护的数据。下一步请在 macOS 系统设置中自行决定是否授权；应用不会自动授权。'),
          confirmText: tr('打开系统设置'), danger: true
        });
        try {
          if (!accepted) return;
          window.App.settingsChanged(await api.updateSettings({ fullDiskAccessRequested: on }));
          if (on) await open();
          else toast(tr('如已为 CoCode 授权，请同时在 macOS 系统设置中关闭。'));
        } catch (err) { toast(err.message, { kind: 'error' }); }
        finally { rerender(); }
      });
      toggle.querySelector('input').setAttribute('aria-label', tr('完全磁盘访问'));
      disk.append(h('div.list', null, h('div.skill-row', null,
        h('div.skill-text', null, h('div.setting-label', { text: tr('完全磁盘访问授权指引') }),
          h('div.setting-desc', { text: tr('此开关不代表系统已授权。授权与撤销均在 macOS「隐私与安全性」中完成。') })),
        h('div.skill-actions', null, toggle, h('button.btn.small', { type: 'button', text: tr('打开系统设置'), onclick: open })))));
      root.append(disk);
    }

    // Outbound network. Sits next to the permission level because it changes
    // what the sandbox lets through, not what the model can do.
    const net = ui.section(tr('网络访问'), tr('联网与文件权限分开管理，对「只读」和「默认权限」都有效。关闭后智能体不能搜索、抓网页或调用 API。'));
    const netList = h('div.list');
    netList.appendChild(
      h(
        'div.skill-row',
        null,
        h(
          'div.skill-text',
          null,
          h('div.setting-label', { text: tr('允许智能体联网') }),
          h('div.setting-desc', {
            text: tr('打开后可以用 websearch 命令搜索、用 curl 抓页面。关闭后涉及联网的任务会直接失败，智能体会提示你。完全访问不使用沙箱，不受这一项限制。')
          })
        ),
        h(
          'div.skill-actions',
          null,
          switchFor(settings.allowNetwork !== false, async (on) => {
            window.App.settingsChanged(await api.updateSettings({ allowNetwork: on }));
            toast(on ? tr('已允许联网，引擎重启后生效') : tr('已禁止联网，引擎重启后生效'), { kind: 'info' });
            rerender();
          })
        )
      )
    );
    net.appendChild(netList);
    root.appendChild(net);

    const authStatus = typeof api.auth?.status === 'function' ? await api.auth.status().catch(() => null) : null;
    const accountMode = Boolean(authStatus && authStatus.mode === 'account');
    const apiMode = Boolean(authStatus && authStatus.mode === 'apiKey');
    const loggedIn = Boolean(accountMode && authStatus.account && authStatus.account.loggedIn);
    const voice = ui.section(
      tr('语音输入'),
      tr('语音转写仅限中国大陆网络。')
    );
    const voiceSwitch = switchFor(window.Features.voiceInputEnabled(), window.Features.setVoiceInputEnabled);
    voiceSwitch.querySelector('input').setAttribute('aria-label', tr('语音输入'));
    const voiceEngine = h('select.text-input.compact-select', { 'aria-label': tr('语音识别引擎') },
      h('option', { value: 'auto', text: tr('自动（登录后用腾讯云）') }),
      h('option', { value: 'local', text: tr('仅本地') }));
    voiceEngine.value = window.Features.voiceEngineSetting?.() === 'local' ? 'local' : 'auto';
    const engineInfo = h('div.setting-desc');
    const retry = h('button.btn.small', { type: 'button', text: tr('下载模型'), hidden: true });
    let revision = 0;
    const showModelState = async () => {
      const id = ++revision;
      retry.hidden = true;
      if (voiceEngine.value !== 'local') {
        engineInfo.textContent = tr('选择「仅本地」将在后台下载语音模型（约 160 MB）。');
        return;
      }
      const download = window.Features.voiceModelDownload();
      if (download) {
        engineInfo.textContent = tr('正在下载语音模型…');
        await download;
      }
      if (revision !== id) return;
      const status = await api.voice.modelStatus().catch(() => null);
      if (revision !== id) return;
      retry.hidden = Boolean(status?.ready);
      engineInfo.textContent = retry.hidden ? tr('录音只在此设备转写。') : tr('尚未安装本地语音模型。');
    };
    const selectEngine = () => {
      window.Features.setVoiceEngineSetting(voiceEngine.value);
      void showModelState();
    };
    voiceEngine.addEventListener('change', selectEngine);
    retry.addEventListener('click', selectEngine);
    void showModelState();
    const voiceLang = h('select.text-input.compact-select', { 'aria-label': tr('语音识别语言') },
      h('option', { value: 'auto', text: tr('自动识别') }),
      h('option', { value: 'zh', text: tr('中文') }),
      h('option', { value: 'en', text: 'English' }));
    voiceLang.value = window.Features.voiceLanguageSetting?.() || 'auto';
    voiceLang.addEventListener('change', () => window.Features.setVoiceLanguageSetting?.(voiceLang.value));
    voice.append(h('div.list', null,
      h('div.skill-row', null,
        h('div.skill-text', null, h('div.setting-label', { text: tr('语音输入') })),
        h('div.skill-actions', null, voiceSwitch)),
      h('div.skill-row', null,
        h('div.skill-text', null,
          h('div.setting-label', { text: tr('识别引擎') }),
          engineInfo),
        h('div.skill-actions', null, retry, voiceEngine)),
      h('div.skill-row', null,
        h('div.skill-text', null,
          h('div.setting-label', { text: tr('腾讯云实时') }),
          h('div.setting-desc', { text: apiMode
            ? tr('API Key 模式下不提供云端语音，录音只在本机转写。')
            : loggedIn
              ? tr('已登录，录音会实时发送到腾讯云；免费额度用完后自动使用高精度引擎，仍不向用户收费。')
              : tr('登录 CoCode 账号后可使用。') })),
        h('div.skill-actions', null, h('span.setting-desc', { text: apiMode ? tr('API 模式不可用') : loggedIn ? tr('免费') : tr('登录后可用') }))),
      h('div.skill-row', null,
        h('div.skill-text', null,
          h('div.setting-label', { text: tr('识别语言') }),
          h('div.setting-desc', { text: tr('默认自动识别中英文等语言，也可以手动指定中文或 English。') })),
        h('div.skill-actions', null, voiceLang)),
      h('div.skill-row', null,
        h('div.skill-text', null,
          h('div.setting-label', { text: tr('说完自动结束') }),
          h('div.setting-desc', { text: tr('静音约 2.5 秒后自动结束并转写；默认关闭。') })),
        h('div.skill-actions', null, switchFor(window.Features.voiceAutoStopEnabled?.() === true, (on) => {
          window.Features.setVoiceAutoStop?.(on);
          toast(on ? tr('说完自动结束已开启') : tr('说完自动结束已关闭'), { kind: 'info' });
          rerender();
        })))));
    root.append(voice);

    // CoBot rules live on the CoBot page itself; this only points there.
    const bots = ui.section(tr('CoBot'), tr('CoBot 的权限、快捷呼出和事件唤醒已移到 CoBot 页左侧的「权限」和「设置」。'));
    bots.appendChild(ui.settingRow(tr('CoBot 权限与设置'), '',
      h('button.btn.small', { type: 'button', text: tr('前往 CoBot'), onclick: () => window.Automations.openPage('permissions') })));
    root.append(bots);

    // Privacy / secret guard. Explains what was blocked and why, and gives an
    // explicit opt-out for people who really need to send a config snippet.
    const privacy = ui.section(
      tr('隐私与密钥'),
      tr('默认拦截包含网关密钥、API Key 或私钥的请求，避免它们被发送给模型服务商。')
    );
    const privacyList = h('div.list');
    privacyList.appendChild(
      h(
        'div.skill-row',
        null,
        h(
          'div.skill-text',
          null,
          h('div.setting-label', { text: tr('允许请求携带隐私信息') }),
          h('div.setting-desc', {
            text: tr('关闭时，消息、终端输出或附件里出现密钥会被拦截，并提示你删除后重试。打开后不再拦截，这些内容会原样发送给模型服务商；只在你确认内容可以外发时使用。')
          })
        ),
        h(
          'div.skill-actions',
          null,
          switchFor(settings.allowPrivateRequests === true, async (on) => {
            if (on) {
              const ok = await dialog({
                title: tr('允许发送密钥和隐私信息？'),
                body: tr('打开后，CoCode 不再拦截包含网关密钥、API Key、私钥等内容的请求。这些内容会随对话发送给模型服务商，可能被对方记录。仅在确认内容可以外发时打开。'),
                confirmText: tr('仍然打开'),
                danger: true
              });
              if (!ok) return rerender();
            }
            window.App.settingsChanged(await api.updateSettings({ allowPrivateRequests: on }));
            toast(on ? tr('已允许携带隐私信息') : tr('已恢复拦截隐私信息'));
            rerender();
          })
        )
      )
    );
    privacy.appendChild(privacyList);
    root.appendChild(privacy);

    // Screen control lives on its own 通用 › 屏幕操作 page (renderScreenPage).
  }

  /** Standalone 通用 › 屏幕操作 page: the Cocode-cua component and its switches. */
  async function renderScreenPage(root, ui) {
    const rerender = () => {
      const scroll = root.closest('.settings-pane');
      const top = scroll ? scroll.scrollTop : 0;
      renderScreenPage(root, ui).then(() => { if (scroll) scroll.scrollTop = top; });
    };
    const settings = await api.getSettings();
    root.innerHTML = '';
    root.appendChild(await screenSection(ui, settings, rerender));
  }

  async function screenSection(ui, settings, rerender) {
    const sc = settings.screenControl || { enabled: true, approval: 'full' };
    const badge = h('span.badge', { class: sc.enabled ? 'ok' : '', text: sc.enabled ? tr('已开启') : tr('未开启') });
    const section = h('div.settings-section');
    section.appendChild(h('div.screen-head', null, h('h2', { text: tr('屏幕操作') }), badge));
    section.appendChild(h('p.settings-desc', { text: tr('让智能体看到屏幕并操作电脑上的应用。组件 Cocode-cua 基于开源项目改造（MIT 许可）。在完全访问权限的对话里，点输入框旁的按钮授权后，智能体在后台操作单个窗口，不移动你的鼠标。') }));
    const box = h('div.list.screen-card');
    section.appendChild(box);
    const st = await api.screen.status().catch(() => ({ installed: false }));
    const row = (label, desc, control) => h('div.skill-row', null, h('div.skill-text', null, h('div.setting-label', { text: label }), desc ? h('div.setting-desc', { text: desc }) : null), h('div.skill-actions', null, control));

    // The component is fetched when the switch is turned on; this row shows the
    // download while it runs, and what is installed afterwards.
    const bar = h('div.install-bar', null, h('i'));
    const progressText = h('div.setting-desc');
    const progressRow = h('div.screen-install', { hidden: !installing }, progressText, bar);
    const setProgress = (p) => {
      const pct = p && p.total ? Math.min(100, Math.floor((p.received / p.total) * 100)) : null;
      bar.firstChild.style.width = `${pct === null ? 8 : pct}%`;
      bar.classList.toggle('indeterminate', pct === null);
      progressText.textContent = st.bundled ? tr('正在解压内置屏幕操作组件…') : pct === null
        ? tr('正在下载屏幕操作组件…')
        : pct >= 100 ? tr('正在安装…') : tr('正在下载屏幕操作组件… {0}%（{1} / {2} MB）', [pct, (p.received / 1e6).toFixed(1), (p.total / 1e6).toFixed(1)]);
    };
    if (installing) setProgress(installing);
    const offProgress = api.on.screenInstallProgress((p) => {
      installing = p;
      if (progressRow.isConnected) setProgress(p);
    });

    // A manual install button covers builds without a bundled archive, and a
    // background unpack that has not finished yet (the switch is on by default).
    let installBtn = null;
    const installNow = async () => {
      installing = { received: 0, total: 0 };
      progressRow.hidden = false;
      setProgress(installing);
      if (installBtn) installBtn.disabled = true;
      try {
        await api.screen.install();
        toast(tr('屏幕操作组件已安装'));
      } catch (err) {
        toast(err.message, { kind: 'error' });
      } finally {
        installing = false;
      }
      offProgress();
      rerender();
    };
    if (!st.installed && !installing) {
      installBtn = h('button.btn.small.primary', { type: 'button', text: tr('安装组件'), onclick: installNow });
    }

    if (st.installed) {
      const where = st.legacy ? tr('（旧版安装）') : '';
      box.appendChild(row(tr('屏幕操作组件'), tr('已安装 Cocode-cua {0}{1}', [st.version || '', where]), h('span.badge.ok', { text: tr('就绪') })));
    } else if (st.bundled) {
      box.appendChild(row(tr('屏幕操作组件'), tr('已随 CoCode 内置，首次使用时本地解压，无需下载。'), installBtn || h('span.badge', { text: tr('已内置') })));
    } else {
      box.appendChild(row(tr('屏幕操作组件'), tr('开启时自动从 CoCode 服务器下载安装（约 {0}），只需一次。', [SIZE_HINT[api.platform] || '40 MB']), installBtn || h('span.badge', { text: tr('未安装') })));
    }
    box.appendChild(progressRow);

    // macOS asks for two permissions. They belong to CoCode itself: the driver
    // runs inside CoCode and inherits them, so there is nothing else to authorize.
    const perm = st.permissions;
    if (perm && (st.installed || sc.enabled)) {
      const mark = (v) => (v === true ? tr('已授权') : v === false ? tr('未授权') : tr('待确认'));
      const ok = perm.accessibility === true && perm.screenRecording === true;
      let control;
      if (st.needsRelaunch) {
        control = h('button.btn.small.primary', { type: 'button', text: tr('重启 CoCode'), onclick: () => api.screen.relaunch() });
      } else if (ok) {
        control = h('span.badge.ok', { text: tr('已授权') });
      } else {
        control = h('button.btn.small.primary', {
          type: 'button',
          text: tr('去授权'),
          onclick: async () => {
            await api.screen.requestPermissions().catch((err) => toast(err.message, { kind: 'error' }));
            watchPermissions(rerender);
          }
        });
      }
      const desc = st.needsRelaunch
        ? tr('系统权限已授权，重启 CoCode 后生效。')
        : tr('辅助功能：{0}　屏幕录制：{1}　麦克风：{2}{3}', [
          mark(perm.accessibility), mark(perm.screenRecording), mark(perm.microphone),
          ok
            ? (perm.microphone === true ? '' : tr('。麦克风未授权时语音指令不可用，手动操作不受影响。'))
            : tr('。在系统设置里给「CoCode」打开前两项即可；麦克风只用于语音指令，不需要单独授权 Cocode-cua。')
        ]);
      box.appendChild(row(tr('系统权限'), desc, control));
    }
    if (api.platform === 'win32') {
      box.appendChild(h('p.setting-desc.screen-note', { text: tr('· 以管理员身份运行的程序（Windows）和部分 Linux 桌面环境可能无法控制。') }));
    }
    if (st.linux) {
      const lx = st.linux;
      let note = '';
      if (lx.warning === 'no-display') note = tr('没有检测到图形显示会话（DISPLAY 和 WAYLAND_DISPLAY 都未设置），屏幕操作可能不可用。请在桌面会话中启动 CoCode。');
      else if (lx.warning === 'wayland-portal-missing') note = tr('当前 Wayland 会话没有检测到 xdg-desktop-portal。GNOME / KDE 下截图和输入依赖它，部分操作会不可用；请安装并启动 xdg-desktop-portal，或登录时选择「Xorg / X11」会话。');
      else if (lx.type === 'wayland') note = tr('你在使用 Wayland 桌面。Wayland 限制程序读取其他窗口，部分操作可能不可用；登录时选择「Xorg / X11」会话体验最好。');
      if (note) box.appendChild(h('p.setting-desc.screen-note', { text: note }));
    }

    const enable = window.Settings.toggle(sc.enabled, async (on) => {
      // No notice here: the per-conversation button owns the one-time risk
      // explanation, and the switch is just the global ceiling.
      try {
        if (on && !st.installed) {
          installing = { received: 0, total: 0 };
          progressRow.hidden = false;
          setProgress(installing);
          enable.querySelector('input').disabled = true;
          try {
            await api.screen.install();
          } finally {
            installing = false;
          }
        }
        window.App.settingsChanged(await api.screen.set({ enabled: on }));
        // Permission prompts are user-initiated only: the "去授权" button and
        // the in-composer screen button request them; toggling does not.
        toast(on ? tr('屏幕操作已开启，在完全访问对话里授权后生效') : tr('屏幕操作已关闭'));
      } catch (err) {
        toast(err.message, { kind: 'error' });
      }
      offProgress();
      rerender();
    });
    if (installing) enable.querySelector('input').disabled = true;
    box.appendChild(row(tr('开启屏幕操控'), st.installed
      ? tr('总开关，控制屏幕操作组件。首次使用时会说明风险并请你授权。')
      : tr('组件随 CoCode 自带；打开后会在后台准备，首次使用屏幕操作时会说明风险并请你授权。'), enable));

    // Let a user choose the pace before enabling screen control.
    const speed = ACTION_SPEEDS.find(([key]) => key === sc.actionSpeed) || ACTION_SPEEDS[1];
    const speedSeg = h('div.segmented', { role: 'group', 'aria-label': tr('动作速度') });
    const speedRow = row(tr('动作速度'), speed[2], speedSeg);
    for (const [key, label, desc] of ACTION_SPEEDS) {
      speedSeg.appendChild(h('button', {
        type: 'button', text: label, title: desc,
        class: speed[0] === key ? 'active' : '',
        'aria-pressed': String(speed[0] === key),
        onclick: async (event) => {
          const selected = event.currentTarget;
          if (selected.classList.contains('active')) return;
          const buttons = speedSeg.querySelectorAll('button');
          for (const button of buttons) button.disabled = true;
          try {
            window.App.settingsChanged(await api.screen.set({ actionSpeed: key }));
            for (const button of buttons) {
              button.classList.toggle('active', button === selected);
              button.setAttribute('aria-pressed', String(button === selected));
            }
            speedRow.querySelector('.setting-desc').textContent = desc;
          } catch (err) {
            toast(err.message, { kind: 'error' });
          } finally {
            for (const button of buttons) button.disabled = false;
          }
        }
      }));
    }
    box.appendChild(speedRow);

    if (sc.enabled) {
      // Starting takeover from anywhere. A key another program holds is said so.
      if (typeof api.screen.takeoverShortcut === 'function') {
        const key = await api.screen.takeoverShortcut().catch(() => null);
        const label = window.Features.takeoverShortcutLabel;
        const select = h('select.text-input.compact-select', { 'aria-label': tr('接管模式快捷键') });
        for (const value of TAKEOVER_SHORTCUTS) {
          const option = h('option', { value, text: value ? label(value, api.platform) : tr('不使用') });
          option.selected = value === (sc.takeoverShortcut ?? TAKEOVER_SHORTCUTS[0]);
          select.appendChild(option);
        }
        select.addEventListener('change', async () => {
          try {
            window.App.settingsChanged(await api.screen.set({ takeoverShortcut: select.value }));
            await window.App.takeoverShortcutChanged();
          } catch (err) {
            toast(err.message, { kind: 'error' });
          }
          rerender();
        });
        const taken = key && key.accelerator && !key.active;
        box.appendChild(row(tr('接管模式快捷键'), taken
          ? tr('这个快捷键已被其他应用占用，请换一个。')
          : tr('在任何应用里按下即可开始接管，再按一次退出。'), select));
      }

      // Confirmation is a switch, off by default: the agent may operate the screen
      // by itself (sensitive steps such as payments and passwords still stop and
      // ask — that rule lives in the instructions, not in this switch). Turning it
      // on offers the two ways of being asked.
      const confirming = sc.approval === 'step' || sc.approval === 'auto';
      const confirmSwitch = window.Settings.toggle(confirming, async (on) => {
        try {
          window.App.settingsChanged(await api.screen.set({ approval: on ? 'auto' : 'full' }));
        } catch (err) {
          toast(err.message, { kind: 'error' });
        }
        rerender();
      });
      box.appendChild(row(tr('操作确认'), confirming ? tr('智能体操作屏幕前会先征求你的同意，方式见下一行。') : tr('关闭：智能体可以直接完成屏幕操作；付款、输入密码、发送消息等敏感操作仍会先停下来问你。'), confirmSwitch));

      const cursorSwitch = window.Settings.toggle(sc.cursor !== false, async (on) => {
        try {
          window.App.settingsChanged(await api.screen.set({ cursor: on }));
        } catch (err) {
          toast(err.message, { kind: 'error' });
        }
        rerender();
      });
      box.appendChild(row(tr('彩色光标'), tr('操作屏幕时在目标位置显示 Cocode-cua 自带的彩色光标（按会话配色，可关闭）。'), cursorSwitch));

      // Per-app permission (default allow). A denied app is refused before any
      // tool reaches the driver, in both modes, until the user revokes it here.
      const appsApi = api.screen.apps;
      const appStore = appsApi && typeof appsApi.list === 'function' ? await appsApi.list().catch(() => null) : null;
      if (appStore) {
        const denied = Object.values(appStore.apps || {}).filter((a) => a && a.decision === 'deny');
        const nameInput = h('input.app-deny-input', { type: 'text', placeholder: tr('输入应用名称，例如 微信'), 'aria-label': tr('要拒绝的应用名称') });
        const denyBtn = h('button.btn.small', {
          type: 'button',
          text: tr('拒绝此应用'),
          onclick: async () => {
            const name = String(nameInput.value || '').trim();
            if (!name) return;
            try {
              await appsApi.set(name, 'deny');
            } catch (err) {
              toast(err.message, { kind: 'error' });
            }
            rerender();
          }
        });
        nameInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') denyBtn.click(); });
        const wrap = h('div.app-deny', null, h('div.app-deny-add', null, nameInput, denyBtn));
        if (denied.length) {
          const chips = h('div.app-deny-list', null);
          for (const entry of denied) {
            chips.appendChild(h('span.app-deny-chip', null, h('span', { text: entry.name }),
              h('button', {
                type: 'button',
                text: tr('撤销'),
                title: tr('撤销后允许智能体再次操作 {0}', [entry.name]),
                onclick: async () => {
                  try {
                    await appsApi.set(entry.name, 'clear');
                  } catch (err) {
                    toast(err.message, { kind: 'error' });
                  }
                  rerender();
                }
              })));
          }
          wrap.appendChild(chips);
        }
        box.appendChild(row(tr('应用授权'), tr('默认允许操作所有应用。在下面拒绝某个应用后，智能体不会再操作它，也不会重试，直到你在这里撤销。'), wrap));
      }

      if (confirming) {
        const seg = h('div.segmented');
        for (const [key, label, desc] of APPROVALS) {
          seg.appendChild(h('button', {
            type: 'button',
            text: label,
            title: desc,
            class: sc.approval === key ? 'active' : '',
            onclick: async () => {
              if (sc.approval === key) return;
              try {
                window.App.settingsChanged(await api.screen.set({ approval: key }));
              } catch (err) {
                toast(err.message, { kind: 'error' });
              }
              rerender();
            }
          }));
        }
        box.appendChild(row(tr('确认方式'), (APPROVALS.find((a) => a[0] === sc.approval) || APPROVALS[1])[2], seg));
      }

      // How CoCode shows that the agent is working: a glow around the screen, a
      // small preview in the window corner, or nothing.
      const info = await api.screen.indicatorInfo().catch(() => null);
      const cur = sc.indicator === 'auto' ? 'glow' : sc.indicator || 'glow';
      const iseg = h('div.segmented');
      for (const [key, label] of INDICATORS) {
        iseg.appendChild(h('button', {
          type: 'button',
          text: label,
          class: cur === key ? 'active' : '',
          onclick: async () => {
            if (cur === key) return;
            try {
              window.App.settingsChanged(await api.screen.set({ indicator: key }));
            } catch (err) {
              toast(err.message, { kind: 'error' });
            }
            rerender();
          }
        }));
      }
      const resolved = info && info.resolved;
      const now = !resolved ? ''
        : resolved.glow && resolved.pip ? tr('现在：屏幕光晕 + 画中画。')
          : resolved.glow ? tr('现在：屏幕光晕。')
            : resolved.pip ? (info.glowSupported ? tr('现在：画中画。') : tr('这个系统画不出屏幕光晕，现在改用画中画。'))
              : tr('现在：不显示。');
      box.appendChild(row(tr('操作提示'), `${tr('智能体操作屏幕时，用什么提示你。光晕是屏幕边缘的一圈柔光，画中画是窗口角落的小预览。')}${now ? ` ${now}` : ''}`, iseg));

      // The preview can also be switched off from its own menu ("always hide");
      // this is where it comes back.
      if (!resolved || resolved.pip) {
        const pipOn = window.Settings.toggle(settings.pipHidden !== true, async (on) => {
          try {
            window.App.settingsChanged(await api.updateSettings({ pipHidden: !on }));
          } catch (err) {
            toast(err.message, { kind: 'error' });
          }
          rerender();
        });
        box.appendChild(row(tr('显示画中画'), tr('关闭后，智能体操作屏幕时不再弹出小预览。也可以在预览右上角的菜单里选择「总是隐藏」。'), pipOn));
      }

      // Only meaningful where the glow is drawn.
      if (!resolved || resolved.glow) {
        const style = sc.glowStyle || 'rainbow';
        const sseg = h('div.segmented');
        for (const [key, label] of GLOW_STYLES) {
          sseg.appendChild(h('button', {
            type: 'button',
            text: label,
            class: style === key ? 'active' : '',
            onclick: async () => {
              if (style === key) return;
              try {
                window.App.settingsChanged(await api.screen.set({ glowStyle: key }));
              } catch (err) {
                toast(err.message, { kind: 'error' });
              }
              rerender();
            }
          }));
        }
        box.appendChild(row(tr('光晕样式'), tr('彩虹是流动的多色光，橙色更安静。'), sseg));
      }
    }

    return section;
  }

  window.SecurityPage = { render };
  window.ScreenControlPage = { render: renderScreenPage };
})();
