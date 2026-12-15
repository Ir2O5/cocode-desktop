'use strict';

/*
 * Settings › 安全: the default permission for conversations, and — only under
 * 完全访问 — the optional screen control (Cua Driver over MCP), folded away and
 * switched on behind a second confirmation that spells out risks and limits.
 */
(function () {
  const tr = window.I18N.t;
  const { h, icon, toast, dialog } = window.UI;
  const api = window.agent;

  const APPROVALS = [
    ['step', tr('逐步确认'), tr('截图和读取界面不用确认，每次点击、输入都先问你')],
    ['auto', tr('自动'), tr('由智能体按操作的风险判断何时需要你确认（推荐）')]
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

  const RISKS = [
    tr('开启后，智能体可以看到你的屏幕，并像你一样点击、输入、切换应用。'),
    '',
    tr('风险：'),
    tr('· 截图会发送给你选择的模型服务商；屏幕上若有隐私信息，也会一并发送。'),
    tr('· 模型可能看错或点错，比如点到旁边的按钮、在错误的输入框里打字。'),
    tr('· 网页、邮件里的文字可能试图诱导智能体做别的事（提示注入）。智能体会把屏幕文字当作资料，但不能保证百分之百识别。'),
    tr('· 操作期间请不要同时使用鼠标键盘，避免互相干扰。'),
    tr('· 默认不会逐一询问你每一步操作；想要每步先确认，可以在这里打开「操作确认」。'),
    '',
    tr('局限：'),
    tr('· 付款、输入密码或验证码、发送消息、删除数据、修改系统设置、安装软件之前，智能体一定会先停下来问你。'),
    tr('· 系统的管理员确认框、授权弹窗、密码框和锁屏，任何程序都无法操作，需要你本人处理。'),
    tr('· 需要能看图的模型；不能看图的模型只能读取界面结构，能力有限。'),
    tr('· 以管理员身份运行的程序（Windows）和部分 Linux 桌面环境可能无法控制。'),
    '',
    tr('你可以随时在这里关闭屏幕操控。')
  ].join('\n');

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
            if (key !== 'fullAccess' && settings.screenControl.enabled) toast(tr('已同时关闭屏幕操控'));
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

    const voice = ui.section(tr('语音输入'), tr('录音只在此设备转写，不会上传，也不会自动发送。'));
    const voiceSwitch = switchFor(window.Features.voiceInputEnabled(), window.Features.setVoiceInputEnabled);
    voiceSwitch.querySelector('input').setAttribute('aria-label', tr('语音输入'));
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
          h('div.setting-label', { text: tr('识别语言') }),
          h('div.setting-desc', { text: tr('默认自动识别中英文等语言，也可以手动指定中文或 English。') })),
        h('div.skill-actions', null, voiceLang))));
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

    // Always visible: hiding the feature meant most users never learned it existed.
    // Without full access it is shown greyed out with every control disabled.
    root.appendChild(await screenSection(ui, settings, rerender, settings.permissionMode !== 'fullAccess'));
  }

  async function screenSection(ui, settings, rerender, locked) {
    const sc = settings.screenControl || { enabled: false, approval: 'full' };
    const wrap = h('details.screen-details', { open: sc.enabled && !locked ? true : null, class: locked ? 'locked' : '' });
    const badge = locked
      ? h('span.badge', { text: tr('需完全访问') })
      : h('span.badge', { class: sc.enabled ? 'ok' : '', text: sc.enabled ? tr('已开启') : tr('未开启') });
    wrap.appendChild(h('summary', null, h('span.setting-label', { text: tr('屏幕操控（实验）') }), badge));
    wrap.appendChild(h('p.setting-desc.screen-intro', { text: tr('让智能体看到屏幕并操作电脑上的应用。基于开源组件 Cua Driver（MIT 许可），按需安装，仅在完全访问下可用。') }));
    if (locked) {
      wrap.appendChild(h('p.setting-desc.screen-locked', { text: tr('需要先把设置里的默认对话权限切换到完全访问才能开启。这是刻意的：能看屏幕、能点鼠标的智能体，不应该同时受文件与命令限制——两套边界混在一起会让人误判风险。') }));
    }
    const box = h('div.list.screen-card');
    wrap.appendChild(box);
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
      progressText.textContent = st.bundled ? tr('正在解压内置屏幕操控组件…') : pct === null
        ? tr('正在下载屏幕操控组件…')
        : pct >= 100 ? tr('正在安装…') : tr('正在下载屏幕操控组件… {0}%（{1} / {2} MB）', [pct, (p.received / 1e6).toFixed(1), (p.total / 1e6).toFixed(1)]);
    };
    if (installing) setProgress(installing);
    const offProgress = api.on.screenInstallProgress((p) => {
      installing = p;
      if (progressRow.isConnected) setProgress(p);
    });

    if (st.installed) {
      const where = st.legacy ? tr('（Cua 官方安装版）') : '';
      box.appendChild(row(tr('屏幕操控组件'), tr('已安装 Cua Driver {0}{1}', [st.version || '', where]), h('span.badge.ok', { text: tr('就绪') })));
    } else if (st.bundled) {
      box.appendChild(row(tr('屏幕操控组件'), tr('已随 CoCode 内置，首次开启时本地解压，无需下载。'), h('span.badge', { text: tr('已内置') })));
    } else {
      box.appendChild(row(tr('屏幕操控组件'), tr('开启时自动从 CoCode 服务器下载安装（约 {0}），只需一次。', [SIZE_HINT[api.platform] || '40 MB']), h('span.badge', { text: tr('未安装') })));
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
        ? tr('辅助功能已授权，重启 CoCode 后生效。')
        : tr('辅助功能：{0}　屏幕录制：{1}{2}', [mark(perm.accessibility), mark(perm.screenRecording), ok ? '' : tr('。在系统设置里给「CoCode」打开这两项即可，不需要再单独授权其他程序。')]);
      box.appendChild(row(tr('系统权限'), desc, control));
    }
    if (st.linux && st.linux.type === 'wayland') {
      box.appendChild(h('p.setting-desc.screen-note', { text: tr('你在使用 Wayland 桌面。Wayland 限制程序读取其他窗口，部分操作可能不可用；登录时选择「Xorg / X11」会话体验最好。') }));
    }

    const enable = window.Settings.toggle(sc.enabled, async (on) => {
      if (on && !(await dialog({ title: tr('开启屏幕操控？'), body: RISKS, confirmText: tr('我已了解，开启'), danger: true }))) {
        rerender();
        return;
      }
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
        toast(on ? tr('屏幕操控已开启，新对话中生效') : tr('屏幕操控已关闭'));
        // macOS: go straight on to the one permission step, for CoCode itself.
        if (on && perm && !(perm.accessibility && perm.screenRecording)) {
          await api.screen.requestPermissions().catch(() => {});
          watchPermissions(rerender);
        }
      } catch (err) {
        toast(err.message, { kind: 'error' });
      }
      offProgress();
      rerender();
    });
    if (installing) enable.querySelector('input').disabled = true;
    box.appendChild(row(tr('开启屏幕操控'), st.installed ? tr('开启前会说明风险与局限。随时可以关闭。') : tr('开启前会说明风险与局限，然后自动安装组件。随时可以关闭。'), enable));

    if (sc.enabled) {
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
      box.appendChild(row(tr('彩色光标'), tr('操作屏幕时在目标位置显示 Cua Driver 自带的彩色光标（按会话配色，可关闭）。'), cursorSwitch));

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

    // Locked: the whole card stays readable but nothing in it can be operated.
    // A disabled control that still looks clickable is worse than no control.
    if (locked) {
      for (const el of wrap.querySelectorAll('button, input')) el.disabled = true;
      wrap.setAttribute('aria-disabled', 'true');
    }
    return h('div.settings-section', null, wrap);
  }

  window.SecurityPage = { render };
})();
