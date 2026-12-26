'use strict';

/* Full-page settings: general, account & usage, API, personalization, skills, archive, about. */
(function () {
  const tr = window.I18N.t;
  const { $, h, esc, icon, toast, dialog, relativeTime } = window.UI;
  const api = window.agent;

  const TAB_GROUPS = [
    [tr('通用'), [
      ['general', tr('常规')],
      ['appearance', tr('外观')],
      ['shortcuts', tr('快捷键')],
      ['screen', tr('屏幕操作')]
    ]],
    [tr('账号与模型'), [
      ['account', tr('账号与用量')],
      ['provider', tr('模型服务')]
    ]],
    [tr('智能体'), [
      ['personalization', tr('个性化')],
      ['prompts', tr('提示词')],
      ['skills', tr('技能')],
      ['capabilities', tr('能力')],
      ['native', tr('原生智能体')]
    ]],
    [tr('扩展与连接'), [
      ['plugins', tr('插件')],
      ['connectors', tr('连接器')],
      ['mobile', tr('手机端')]
    ]],
    [tr('系统'), [
      ['security', tr('安全')],
      ['archived', tr('已归档会话')],
      ['about', tr('关于')]
    ]]
  ];
  const TABS = TAB_GROUPS.flatMap(([, tabs]) => tabs);

  let current = 'general';
  let updateSnapshot = null;
  let updatePaint = null;
  let disposeMobile = null;

  function cleanupMobile() {
    disposeMobile?.();
    disposeMobile = null;
  }

  function updateStateChanged(st) {
    if (!st) return;
    if (updateSnapshot && Number.isFinite(st.revision) && Number.isFinite(updateSnapshot.revision) && st.revision < updateSnapshot.revision) return;
    updateSnapshot = st;
    if (updatePaint) updatePaint(st);
  }

  function open(tab) {
    if (tab) current = tab;
    window.Connectors.reset();
    window.UI.showView($('settings'));
    render(true);
  }

  function close() {
    cleanupMobile();
    // The discover panel is fixed over the whole window: closing settings must
    // take it with it, or it stays over a hidden page with no way back.
    if (skillDiscoverOpen) {
      skillDiscoverOpen.remove();
      skillDiscoverOpen = null;
    }
    window.UI.hideAnimated($('settings'));
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('settings').hidden && !document.querySelector('.dialog-overlay')) close();
  });

  /** Rebuild the page; `animate` only when it is opened or the tab changes. */
  function render(animate = false) {
    cleanupMobile();
    updatePaint = null;
    const root = $('settings');
    root.innerHTML = '';
    const nav = h('nav.settings-nav drag');
    nav.appendChild(h('button.settings-back no-drag', { type: 'button', html: tr("{0}<span>返回应用</span>", [icon('chevronRight', 'flip')]), onclick: close }));
    for (const [group, tabs] of TAB_GROUPS) {
      nav.appendChild(h('div.settings-nav-group', { text: group }));
      for (const [key, label] of tabs) {
        nav.appendChild(h('button.settings-tab no-drag', { type: 'button', 'data-tab': key, class: key === current ? 'active' : '', text: label, onclick: () => { if (current !== key) { current = key; window.Connectors.reset(); render(true); } } }));
      }
    }
    const pane = h('section.settings-pane');
    const inner = h('div.settings-inner', { class: animate ? 'animate' : '' });
    pane.appendChild(h('div.window-dragbar.drag'));
    pane.appendChild(inner);
    root.appendChild(nav);
    root.appendChild(pane);
    syncUpdateDot();
    const ui = { section, settingRow };
    const connectors = (el) => window.Connectors.render(el, ui);
    const native = (el) => window.NativeToolsPage.render(el, ui);
    const security = (el) => window.SecurityPage.render(el, ui);
    const screen = (el) => window.ScreenControlPage.render(el, ui);
    ({ general, appearance, shortcuts, screen, security, account, provider, prompts, personalization, skills, connectors, plugins, capabilities, native, mobile, archived, about })[current](inner);
  }

  /**
   * The red dot on the About tab: the same "unread version" the settings button
   * carries, so the reader can see which section the news is in. App owns the
   * state; this only mirrors it, and is called whenever it may have changed.
   */
  function syncUpdateDot() {
    const tab = document.querySelector('#settings .settings-tab[data-tab="about"]');
    if (!tab) return;
    const on = Boolean(window.App && window.App.updateDot && window.App.updateDot());
    const dot = tab.querySelector('.tab-dot');
    if (on && !dot) tab.appendChild(h('span.tab-dot'));
    else if (!on && dot) dot.remove();
  }

  const aboutOpen = () => !$('settings').hidden && current === 'about';

  function section(title, desc) {
    const s = h('div.settings-section');
    s.appendChild(h('h2', { text: title }));
    if (desc) s.appendChild(h('p.settings-desc', { text: desc }));
    return s;
  }

  function toggle(checked, onChange) {
    const input = h('input', { type: 'checkbox', role: 'switch' });
    input.checked = Boolean(checked);
    input.addEventListener('change', () => onChange(input.checked));
    return h('label.switch', null, input, h('span.switch-track', null, h('span.switch-thumb')));
  }

  function settingRow(label, desc, control) {
    return h('div.setting-row', null, h('div.setting-text', null, h('div.setting-label', { text: label }), desc ? h('div.setting-desc', { text: desc }) : null), control);
  }

  // ---- Plugins: colour theme, desktop pet, installed DSH plugins ----------

  /** The built-in colour themes as cards; the art shows each theme in the current scheme. */
  function paletteCards(settings, choose) {
    const { THEMES, STOCK } = window.ColorThemes;
    const stock = { bg: 'light-dark(#ffffff, #1e1e1e)', side: 'light-dark(#f7f7f8, #171717)', user: 'light-dark(#f1f1f2, #2c2c2c)', accent: 'light-dark(#0d0d0d, #ececec)' };
    const pair = (t, name) => `light-dark(${t.light[name]}, ${t.dark[name]})`;
    const cards = h('div.palette-grid', { role: 'radiogroup', 'aria-label': tr('配色主题') });
    for (const t of [STOCK, ...THEMES]) {
      const c = t.light ? { bg: pair(t, '--bg'), side: pair(t, '--bg-sidebar'), user: pair(t, '--bg-user'), accent: pair(t, '--accent') } : stock;
      const art = h('span.palette-art', { 'aria-hidden': 'true' }, h('i'), h('b'), h('em'));
      for (const [k, v] of Object.entries(c)) art.style.setProperty(`--p-${k}`, v);
      cards.appendChild(h('button.palette-card', {
        type: 'button', role: 'radio', 'data-key': t.key, 'data-theme-id': t.id, onclick: () => choose(t.id)
      }, art, h('span.palette-name', { html: `<span>${tr(t.name)}</span>${icon('check')}` })));
    }
    const syncCards = () => {
      for (const card of cards.children) card.setAttribute('aria-checked', String(card.dataset.themeId === (settings.pluginTheme || '')));
    };
    syncCards();
    return { cards, syncCards };
  }

  /**
   * Rows under 界面. Lists come from the main process (main/plugins.cjs); a
   * package that failed validation is shown disabled with the reason, so a pet
   * dropped into the folder never just silently fails to appear.
   */
  async function pluginRows(ui, settings) {
    const [themes, pets, installedList] = await Promise.all([
      api.plugins.themes().catch(() => []),
      api.plugins.pets().catch(() => []),
      api.plugins.installed().catch(() => [])
    ]);
    const apply = async (patch) => {
      try {
        window.App.pluginsChanged(await api.updateSettings(patch));
      } catch (err) {
        toast(err.message, { kind: 'error' });
      }
    };
    // Built-in and plugin themes share one setting: choosing either clears the other.
    const chooseTheme = (id) => {
      settings.pluginTheme = id;
      syncCards();
      themeSel.value = window.ColorThemes.find(id) ? '' : id;
      return apply({ pluginTheme: id });
    };
    const { cards, syncCards } = paletteCards(settings, chooseTheme);
    const folderBtn = (kind) => h('button.btn.small', {
      type: 'button',
      text: tr('打开文件夹'),
      onclick: () => api.plugins.openFolder(kind).catch((err) => toast(err.message, { kind: 'error' }))
    });
    const option = (value, text, selected, error) => h('option', { value, text: error ? `${text}（${tr('无法使用')}：${error}）` : text, selected, disabled: Boolean(error) });

    const themeSel = h('select.text-input.compact-select', null);
    themeSel.appendChild(option('', tr('不使用'), !settings.pluginTheme || Boolean(window.ColorThemes.find(settings.pluginTheme))));
    const byAuthor = (label, author) => (author ? `${label} · ${tr('作者')} ${author}` : label);
    for (const th of themes) themeSel.appendChild(option(th.id, byAuthor(th.name, th.author), th.id === settings.pluginTheme, th.error));
    // Themes a running plugin offered (e.g. a theme kit's presets), unless already listed.
    const runtime = window.App && window.App.runtimeThemes ? window.App.runtimeThemes() : [];
    const owner = (dir) => installedList.find((m) => m.dir === dir);
    for (const th of runtime) {
      if (themes.some((t) => t.id === th.id)) continue;
      const m = owner(th.plugin);
      themeSel.appendChild(option(th.id, byAuthor(`${th.name} · ${m ? m.name : th.plugin}`, m && m.author), th.id === settings.pluginTheme));
    }
    // A plugin that paints the page with its own CSS (dsh-claude-style) is an
    // interface theme, not a colour-token theme. List it so it can be chosen
    // instead of only being "on" whenever its UI runs.
    const codeOff = settings.pluginCode || {};
    const injected = window.App && window.App.pluginThemeDirs ? window.App.pluginThemeDirs() : [];
    for (const m of installedList) {
      if (!m.hasClient || codeOff[m.dir] === false || !injected.includes(m.dir)) continue;
      const id = `plugin:${m.dir}`;
      themeSel.appendChild(option(id, `${m.name} · ${tr('界面主题')}`, settings.pluginTheme === id));
    }
    themeSel.addEventListener('change', () => chooseTheme(themeSel.value));
    const themeRow = settingRow(tr('配色主题'), tr('每套都有浅色和深色两版，跟随上面的深浅色设置。'), cards);
    themeRow.classList.add('stacked');
    ui.appendChild(themeRow);
    ui.appendChild(settingRow(tr('插件主题'), tr('来自已安装的 DeepSeek Harness 主题插件，或主题文件夹里的 JSON 配色文件。选用后会代替上面的配色主题。'), h('div.row', null, themeSel, folderBtn('themes'))));

    const pet = settings.pet || {};
    const petSel = h('select.text-input.compact-select', null);
    petSel.appendChild(option('', tr('关闭'), !pet.key));
    // The source folder is an implementation detail; the name is what the user
    // recognises. Showing "Codex"/"Petdex" here read as leftover from another app.
    for (const p of pets) petSel.appendChild(option(p.key, p.plugin ? byAuthor(`${p.name} · ${p.plugin}`, p.author) : p.name, p.key === pet.key, p.error));
    petSel.addEventListener('change', () => apply({ pet: { ...pet, key: petSel.value } }));
    const sizeSel = h('select.text-input.compact-select', null);
    for (const [v, label] of [[0.35, tr('小')], [0.5, tr('中')], [0.75, tr('大')]]) sizeSel.appendChild(option(String(v), label, Math.abs((pet.scale || 0.5) - v) < 0.01));
    sizeSel.addEventListener('change', () => apply({ pet: { ...pet, key: petSel.value, scale: Number(sizeSel.value) } }));
    ui.appendChild(settingRow(tr('桌宠'), tr('支持 Petdex 宠物包（pet.json + 精灵图）。'), h('div.row', null, petSel, sizeSel, folderBtn('pets'))));

    if (installedList.length) {
      ui.appendChild(settingRow(tr('插件'), tr('已安装 {0} 个。开关、后台代码和更多插件在「插件」页。', [installedList.length]),
        h('button.btn.small', { type: 'button', text: tr('管理插件'), onclick: () => { current = 'plugins'; render(true); } })));
    }
  }

  const linkTo = (url, title) => h('a.plugin-source', {
    href: '#',
    text: url,
    title: title || url,
    onclick: (e) => {
      e.preventDefault();
      if (/^https:\/\//.test(url)) api.openExternal(url).catch((err) => toast(err.message, { kind: 'error' }));
    }
  });

  // ---- Plugins: installed DSH plugins and the directory ---------------------

  let catalogData = null;

  /**
   * tencent-connect/dsh-qqbot's settings page lives in DSH's UI, which the
   * CoCode stage does not draw. Its binding service is a small REST API that
   * page polls — GET /qqbot/im-qqbot/bind returns { phase, qrSvg, url, reason,
   * appId } — so the same flow is reproduced here: scan with mobile QQ, or
   * paste AppID + AppSecret when the QR path is unavailable.
   */
  function qqbotBindCard(m) {
    const card = h('div', { style: 'margin-top:10px;display:flex;flex-direction:column;gap:6px;max-width:560px' });
    const line = h('div.setting-desc', { text: tr('正在获取绑定状态…') });
    const qrBox = h('div', { style: 'margin:6px 0' });
    const actions = h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center' });
    const manualBox = h('div', { style: 'display:none;flex-direction:column;gap:6px;margin-top:6px' });
    const appId = h('input.text-input', { type: 'text', placeholder: 'AppID', autocomplete: 'off', spellcheck: 'false' });
    const secret = h('input.text-input', { type: 'password', placeholder: 'AppSecret', autocomplete: 'off' });
    const manualLine = h('div.setting-desc', { text: '' });
    let timer = null;

    const call = async (method, path, body) => {
      const r = await api.plugins.hostHttp(m.dir, method, path, body);
      let json = {};
      try { json = JSON.parse(r.body || '{}'); } catch (_) {}
      return { status: r.status, json };
    };

    const paint = (st) => {
      if (!card.isConnected) return;
      qrBox.textContent = '';
      if (st.phase === 'waiting') {
        if (typeof st.qrSvg === 'string' && st.qrSvg.startsWith('data:image/')) {
          qrBox.appendChild(h('img', { src: st.qrSvg, alt: tr('QQ 扫码二维码'), style: 'width:200px;height:200px;border-radius:8px;background:#fff;padding:6px' }));
        }
        line.textContent = tr('用手机 QQ 扫描二维码完成绑定');
        if (typeof st.url === 'string' && /^https:\/\//.test(st.url)) qrBox.appendChild(linkTo(st.url, st.url));
      } else if (st.phase === 'bound') {
        line.textContent = st.appId ? tr('已绑定 QQ 机器人（AppID {0}）', [st.appId]) : tr('已绑定 QQ 机器人');
      } else if (st.phase === 'failed') {
        line.textContent = tr('绑定失败：{0}', [st.reason || tr('未知原因')]);
      } else if (st.phase === 'saving') {
        line.textContent = tr('扫码成功，正在保存…');
      } else {
        line.textContent = tr('正在获取绑定状态…');
      }
    };

    const tick = async () => {
      if (!card.isConnected) return;
      let st = {};
      try {
        const r = await call('GET', '/qqbot/im-qqbot/bind');
        st = r.json || {};
        paint(st);
      } catch (err) {
        if (!card.isConnected) return;
        line.textContent = String((err && err.message) || err);
      }
      if (card.isConnected) timer = setTimeout(tick, st.phase === 'bound' ? 30000 : 2000);
    };

    const refresh = h('button.btn.small', { type: 'button', text: tr('刷新二维码'), onclick: async () => {
      try {
        await call('POST', '/qqbot/im-qqbot/bind/refresh');
        line.textContent = tr('正在生成新的二维码…');
      } catch (err) {
        toast(String((err && err.message) || err), { kind: 'error' });
      }
    }});

    const save = h('button.btn.small', { type: 'button', text: tr('保存并连接'), onclick: async () => {
      if (!appId.value.trim() || !secret.value.trim()) {
        toast(tr('请填写 AppID 和 AppSecret'), { kind: 'error' });
        return;
      }
      save.disabled = true;
      try {
        const r = await call('POST', '/qqbot/im-qqbot/bind/manual', { appId: appId.value.trim(), appSecret: secret.value.trim() });
        if (r.status >= 400 || r.json.ok === false) throw new Error(r.json.error || `HTTP ${r.status}`);
        manualLine.textContent = r.json.message || tr('凭据已保存，插件会自动重载');
        secret.value = '';
      } catch (err) {
        manualLine.textContent = String((err && err.message) || err);
      } finally {
        save.disabled = false;
      }
    }});

    const showManual = h('button.btn.small', { type: 'button', text: tr('用 AppID / AppSecret 绑定'), onclick: () => {
      manualBox.style.display = manualBox.style.display === 'none' ? 'flex' : 'none';
    }});

    manualBox.appendChild(h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center' }, appId, secret, save));
    manualBox.appendChild(manualLine);
    actions.appendChild(refresh);
    actions.appendChild(showManual);
    card.appendChild(h('div.plugin-name', { text: tr('QQ 机器人') }));
    card.appendChild(line);
    card.appendChild(qrBox);
    card.appendChild(actions);
    card.appendChild(manualBox);
    card.appendChild(h('div.setting-desc', { text: tr('绑定后，机器人会在 QQ 私聊和群聊里接收消息；群聊需要 @ 机器人。') }));
    tick();
    return card;
  }

  async function plugins(root) {
    if (!api.plugins) return;
    const settings = await api.getSettings();
    const [installedList, host, stageList] = await Promise.all([
      api.plugins.installed().catch(() => []),
      api.plugins.hostStatus ? api.plugins.hostStatus().catch(() => ({ supported: false, procs: {} })) : { supported: false, procs: {} },
      api.plugins.stage ? api.plugins.stage().catch(() => []) : []
    ]);
    const apply = async (patch) => {
      try {
        window.App.pluginsChanged(await api.updateSettings(patch));
        render();
      } catch (err) {
        toast(err.message, { kind: 'error' });
      }
    };

    // ---- installed
    const mine = section(tr('已安装'), tr('可在下方「发现」中安装，也可在对话中发送插件的 GitHub 链接由智能体安装。每次安装前都会请求确认。'));
    if (!installedList.length) mine.appendChild(h('p.settings-desc', { text: tr('还没有安装插件。') }));
    const stage = window.App && window.App.pluginStageStatus ? window.App.pluginStageStatus() : {};
    const codeOff = settings.pluginCode || {};
    const hostConf = settings.pluginHost || {};
    const list = h('div.plugin-list');
    for (const m of installedList) {
      const parts = [...m.themes.map((x) => tr('配色「{0}」', [x])), ...m.pets.map((x) => tr('桌宠「{0}」', [x]))];
      const st = stage[m.dir];
      const uiOn = m.hasClient && codeOff[m.dir] !== false;
      if (m.hasClient) {
        if (!uiOn) parts.push(tr('界面效果已关闭'));
        else if (st && st.error) parts.push(tr('界面效果运行出错：{0}', [st.error]));
        else if (st && st.loaded) parts.push(tr('界面效果运行中'));
      }
      const hc = hostConf[m.dir] || {};
      const proc = host.procs[m.dir];
      const hostOn = Boolean(hc.on && hc.approved === m.installedAt);
      if (m.hasHost) {
        if (!host.supported) parts.push(tr('后台代码：这台电脑上暂不支持'));
        else if (hc.on && hc.approved !== m.installedAt) parts.push(tr('后台代码：插件更新过，需要重新开启'));
        else if (proc && proc.status === 'running') parts.push(proc.programs ? tr('后台代码运行中（含自带程序）') : tr('后台代码运行中'));
        else if (proc && proc.status === 'blocked') parts.push(tr('后台代码没有启动：缺少 CoCode 还没提供的能力（{0}）', [(proc.missing || []).join('、')]));
        else if (proc && proc.status === 'error') parts.push(tr('后台代码出错：{0}', [proc.error]));
        else if (proc && proc.status === 'waiting') parts.push(tr('正在准备 Node 22 运行时…'));
        else if (proc) parts.push(tr('后台代码启动中…'));
        else if (m.compat && m.compat.level) parts.push(tr({ full: '后台能力静态检查通过，实际运行待验证', partial: '后台代码部分可用', blocked: '后台代码暂不能运行' }[m.compat.level]));
        if (proc && proc.status === 'running' && proc.tools && proc.tools.length) parts.push(tr('给智能体提供了 {0} 个工具：{1}', [proc.tools.length, proc.tools.slice(0, 5).join('、')]));
        if (proc && proc.status === 'running' && proc.sections) parts.push(tr('新会话会带上它的 {0} 段提示词', [proc.sections]));
        if (proc && proc.status === 'running' && proc.perTurn) parts.push(hc.content ? tr('每轮会附上它提供的上下文（如记忆）') : tr('每轮会附上它提供的上下文；它读不到对话内容'));
        if (proc && proc.sessions) parts.push(tr('开了 {0} 个会话，最近一小时发起 {1} / {2} 轮', [proc.sessions, proc.turns ? proc.turns.lastHour : 0, proc.turns ? proc.turns.limit : 0]));
        if (proc && proc.hosts && proc.hosts.length) parts.push(tr('访问过：{0}', [proc.hosts.slice(0, 6).join('、') + (proc.hosts.length > 6 ? ' …' : '')]));
        if (proc && proc.usage && (proc.usage.calls || proc.usage.limit === 0)) parts.push(tr('今天调用模型 {0} / {1} token', [proc.usage.tokens.toLocaleString(), proc.usage.limit.toLocaleString()]));
        if (proc && proc.status === 'running' && proc.wanted && proc.wanted.length) parts.push(tr('用到了 CoCode 还没提供的能力：{0}', [proc.wanted.join('、')]));
      }
      const uiToggle = m.hasClient
        ? toggle(uiOn, (next) => apply({ pluginCode: { ...codeOff, [m.dir]: next } }))
        : null;
      // One way into the plugin's settings: the plugin window (features/plugin-stage.js).
      const settingsButton = m.hasClient && st && (st.settingsPages || []).length
        ? h('button.btn.small', {
            type: 'button', text: tr('设置'), disabled: !uiOn,
            onclick: async () => {
              try { await window.App.openPluginSettings(m.dir); }
              catch (err) { toast(err.message, { kind: 'error' }); }
            }
          })
        : null;
      // DSH plugins.detail.actions: a button the plugin registered for its own
      // card (qqbot / dsh-im use it to open their main page). The stage renders
      // the component and reports its label; clicking runs its own onOpen.
      const slotActions = m.hasClient && window.App && window.App.pluginSlotActions
        ? window.App.pluginSlotActions(m.dir)
        : [];
      const panelButton = m.hasClient && st && (st.mainPages || []).length && !slotActions.length
        ? h('button.btn.small', {
            type: 'button', text: tr('打开插件页面'), disabled: !uiOn,
            onclick: async () => {
              try { await window.App.openPluginPanel(m.dir); }
              catch (err) { toast(err.message, { kind: 'error' }); }
            }
          })
        : null;
      const hostToggle = m.hasHost && host.supported
        ? toggle(hostOn, async (next) => {
            try {
              window.App.pluginsChanged(await api.plugins.hostEnable(m.dir, next));
            } catch (err) {
              toast(err.message, { kind: 'error' });
            }
            render();
          })
        : null;
      // Only for a back-end that is on: reading the conversation (asked in a dialog) and its model budget.
      const contentToggle = m.hasHost && hostOn
        ? toggle(Boolean(hc.content), async (next) => {
            try {
              window.App.pluginsChanged(await api.plugins.hostContent(m.dir, next));
            } catch (err) {
              toast(err.message, { kind: 'error' });
            }
            render();
          })
        : null;
      const networkToggle = m.hasHost && hostOn
        ? toggle(Boolean(hc.network), async (next) => {
            try {
              window.App.pluginsChanged(await api.plugins.hostNetwork(m.dir, next));
            } catch (err) {
              toast(err.message, { kind: 'error' });
            }
            render();
          })
        : null;
      let limitSel = null;
      if (m.hasHost && hostOn) {
        const cur = proc && proc.usage ? proc.usage.limit : (Number.isInteger(hc.dailyTokens) ? hc.dailyTokens : 200000);
        limitSel = h('select.text-input.compact-select', { title: tr('这个插件每天自己调用模型最多用多少 token（用你的账号计费）') });
        const choices = [[0, tr('不许调用模型')], [50000, tr('每天 5 万 token')], [200000, tr('每天 20 万 token')], [500000, tr('每天 50 万 token')], [1000000, tr('每天 100 万 token')]];
        if (!choices.some(([v]) => v === cur)) choices.push([cur, tr('每天 {0} token', [cur.toLocaleString()])]);
        for (const [v, label] of choices) limitSel.appendChild(h('option', { value: String(v), text: label, selected: v === cur }));
        limitSel.addEventListener('change', async () => {
          try {
            window.App.pluginsChanged(await api.plugins.hostLimit(m.dir, Number(limitSel.value)));
          } catch (err) {
            toast(err.message, { kind: 'error' });
          }
          render();
        });
      }
      // dsh-im draws its own settings page inside DSH's UI, which the CoCode
      // stage does not render. The QQ bot is the one thing it needs from the
      // user, so it gets a small form here; the credentials go straight to the
      // plug-in's own management API (bot.bind-credentials).
      let imCard = null;
      if (m.name === '@tencent-connect/dsh-qqbot' && proc && proc.status === 'running' && api.plugins.hostHttp) {
        imCard = qqbotBindCard(m);
      } else if (m.name === '@xmanrui/dsh-im' && proc && proc.status === 'running' && api.plugins.hostRpc) {
        const appId = h('input.text-input', { type: 'text', placeholder: 'AppID', autocomplete: 'off', spellcheck: 'false' });
        const secret = h('input.text-input', { type: 'password', placeholder: 'AppSecret', autocomplete: 'off' });
        const stateLine = h('div.setting-desc', { text: tr('在 QQ 开放平台创建机器人后，把 AppID 和 AppSecret 填在这里。') });
        const connect = h('button.btn.small', {
          type: 'button',
          text: tr('连接 QQ 机器人'),
          onclick: async () => {
            if (!appId.value.trim() || !secret.value.trim()) {
              toast(tr('请填写 AppID 和 AppSecret'), { kind: 'error' });
              return;
            }
            connect.disabled = true;
            try {
              const r = await api.plugins.hostRpc(m.dir, 'dsh-im/qq', 'bot.bind-credentials', { appId: appId.value.trim(), appSecret: secret.value.trim() });
              if (!r || r.ok === false) throw new Error((r && r.error && r.error.message) || tr('连接失败'));
              secret.value = '';
              const st = await api.plugins.hostRpc(m.dir, 'dsh-im/qq', 'connection.status', {});
              const bots = st && st.ok !== false && st.value && Array.isArray(st.value.bots) ? st.value.bots : [];
              stateLine.textContent = bots.length
                ? tr('已绑定 {0} 个机器人：{1}', [bots.length, bots.map((b) => b.name || b.appId || b.botId).join('、')])
                : tr('凭据已保存，机器人正在连接…');
            } catch (err) {
              stateLine.textContent = String((err && err.message) || err);
              toast(String((err && err.message) || err), { kind: 'error' });
            } finally {
              connect.disabled = false;
            }
          }
        });
        imCard = h('div', { style: 'margin-top:10px;display:flex;flex-direction:column;gap:6px;max-width:560px' },
          h('div.plugin-name', { text: tr('QQ 机器人') }),
          stateLine,
          h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center' }, appId, secret, connect),
          h('div.setting-desc', { text: tr('在 QQ 开放平台的「开发设置」里可以看到 AppID 和 AppSecret。') }));
      }
      // State at a glance; the details are listed under the card.
      const failedPart = (st && st.error) || (proc && (proc.status === 'error' || proc.status === 'blocked'));
      const runningPart = (uiOn && st && st.loaded) || (proc && proc.status === 'running');
      const state = failedPart ? ['err', tr('出错')] : runningPart ? ['on', tr('运行中')] : (!uiOn && !hostOn) ? ['off', tr('已关闭')] : ['idle', tr('未运行')];
      const isProblem = (text) => /出错|没有启动|不支持|需要重新开启|暂不能运行|还没提供/.test(text);
      const statusItems = [...parts];
      if (m.hasHost && m.compat && m.compat.lines.length && !(proc && proc.status === 'running')) statusItems.push(...m.compat.lines);
      const perm = (label, hint, control) => (control
        ? h('div.plugin-perm', null,
            h('div.plugin-perm-text', null, h('div.plugin-perm-label', { text: label }), h('div.plugin-perm-hint', { text: hint })),
            control)
        : null);
      const perms = [
        perm(tr('界面效果'), tr('在隔离环境中运行界面代码，看不到你的文件和账号，也不能联网'), uiToggle),
        perm(tr('后台代码'), tr('只能读写自己的文件夹；开启时会再次确认'), hostToggle),
        perm(tr('读取对话'), tr('可以看到消息和回复，看不到命令和文件内容'), contentToggle),
        perm(tr('联网'), tr('后台代码可以访问网络，访问过的地址会列在下方'), networkToggle),
        perm(tr('每日模型额度'), tr('它自己调用模型的上限，按你的账号计费'), limitSel)
      ].filter(Boolean);
      const entryButtons = [
        ...slotActions.map((a) => h('button.btn.small', {
          type: 'button',
          text: a.label,
          title: tr('这个插件提供的入口'),
          onclick: () => window.App.runPluginAction(m.dir, a.id)
        })),
        panelButton,
        settingsButton
      ].filter(Boolean);
      const uninstall = h('button.btn.small.plugin-uninstall', {
        type: 'button',
        text: tr('卸载'),
        onclick: async () => {
          const ok = await dialog({ title: tr('卸载插件「{0}」？', [m.name]), body: tr('插件文件会被删除；正在使用的配色或桌宠会恢复默认。'), confirmText: tr('卸载'), danger: true });
          if (!ok) return;
          try {
            await api.plugins.remove(m.dir);
          } catch (err) {
            toast(err.message, { kind: 'error' });
          }
        }
      });
      const item = h('div.plugin-card', null,
        h('div.plugin-card-head', null,
          h('div.plugin-card-title', null,
            h('div.plugin-name', null, m.name, m.version ? h('span.plugin-meta', { text: ` ${m.version}` }) : null),
            h('div.plugin-byline', null,
              h('span', { text: `${tr('作者')}：${m.author || tr('未注明')}${m.license ? ` · ${m.license}` : ''}` }),
              m.url ? linkTo(m.url, m.source) : null)),
          h(`span.plugin-state.${state[0]}`, { text: state[1] }),
          uninstall),
        entryButtons.length ? h('div.plugin-card-actions', null, ...entryButtons) : null,
        perms.length ? h('div.plugin-perms', null, ...perms) : null,
        statusItems.length
          ? h('ul.plugin-status', null, ...statusItems.map((t) => h('li', { class: isProblem(t) ? 'problem' : '', text: t })))
          : h('div.plugin-status-empty', { text: tr('暂无可用部分') }),
        imCard);
      list.appendChild(item);
    }
    if (installedList.length) mine.appendChild(list);
    root.appendChild(mine);

    // ---- directory
    const disc = section(tr('发现'), tr('来自 GitHub 的 DSH 插件。分类依据名称和描述推断，不代表兼容性认证；安装时会检查所需能力，后台运行和权限仍需单独确认。'));
    const listBox = h('div.plugin-list');
    const stateLine = h('p.settings-desc');
    const refresh = h('button.btn.small', { type: 'button', text: tr('刷新'), onclick: () => load(true) });
    const CAT = { pet: tr('桌宠'), theme: tr('主题'), wallpaper: tr('壁纸'), memory: tr('记忆与人设'), tools: tr('工具与效率'), assistant: tr('自主助手'), social: tr('社交接入'), other: tr('其他插件') };
    const filter = h('select.text-input.compact-select', { 'aria-label': tr('插件分类') },
      h('option', { value: '', text: tr('全部分类') }),
      ...Object.entries(CAT).map(([value, text]) => h('option', { value, text })));
    let shownData = null;
    filter.addEventListener('change', () => { if (shownData) draw(shownData); });
    disc.appendChild(h('div.row', null, stateLine, filter, refresh));
    disc.appendChild(listBox);
    root.appendChild(disc);

    const installedNames = new Set(installedList.map((m) => m.name));
    const installedUrls = new Set(installedList.map((m) => (m.url || '').toLowerCase()));

    function compatText(c) {
      if (!c || c.kind === 'unknown') return tr('尚未确认插件清单，安装时检查');
      const p = [tr('已识别 DSH 清单，兼容性待安装检查')];
      if (c.parts.includes('ui')) p.push(tr('含界面代码'));
      if (c.parts.includes('backend')) p.push(host.supported ? tr('后台代码需另行授权') : tr('后台代码在这台电脑上不可用'));
      return p.join(' · ');
    }

    function draw(data) {
      shownData = data;
      listBox.innerHTML = '';
      const when = data.fetchedAt ? new Date(data.fetchedAt).toLocaleString() : '';
      stateLine.textContent = data.error ? tr('暂时无法刷新（{0}），显示的是 {1} 的结果', [data.error, when]) : tr('共 {0} 个，更新于 {1}', [data.items.length, when]);
      const items = data.items.filter((it) => !filter.value || it.category === filter.value);
      if (!items.length) listBox.appendChild(h('p.settings-desc', { text: tr('这个分类暂时没有发现插件。') }));
      for (const it of items) {
        const has = installedNames.has(it.name) || installedUrls.has(String(it.url).toLowerCase());
        const btn = h('button.btn.small', {
          type: 'button',
          text: has ? tr('已安装') : tr('安装'),
          disabled: has,
          onclick: async () => {
            btn.disabled = true;
            btn.textContent = tr('下载中…');
            try {
              const res = await api.plugins.install(it.spec);
              toast(res.code === 0 ? tr('已安装 {0}', [it.name]) : res.output.split('\n')[0], { kind: res.code === 0 ? 'success' : 'warn', timeout: 5000 });
            } catch (err) {
              toast(tr('安装失败：{0}', [err.message]), { kind: 'error', timeout: 6000 });
            }
            render();
          }
        });
        listBox.appendChild(h('div.plugin-item', null,
          h('div.plugin-text', null,
            h('div.plugin-name', null, `${it.name} `, h('span.plugin-meta', { text: `★ ${it.stars.toLocaleString()} · ${CAT[it.category] || it.category}` })),
            h('div.setting-desc', { text: `${tr('作者')}：${it.author || tr('未注明')}${it.license ? ` · ${it.license}` : ` · ${tr('未注明许可证')}`}` }),
            linkTo(it.url),
            it.description ? h('div.setting-desc', { text: it.description }) : null,
            h('div.setting-desc', { text: compatText(it.compat) })),
          h('div.plugin-actions', null, btn)));
      }
    }

    async function load(force) {
      refresh.disabled = true;
      stateLine.textContent = tr('正在从 GitHub 读取…');
      try {
        catalogData = await api.plugins.catalog({ refresh: Boolean(force) });
        draw(catalogData);
      } catch (err) {
        stateLine.textContent = tr('读取失败：{0}', [err.message]);
      } finally {
        refresh.disabled = false;
      }
    }
    if (catalogData) draw(catalogData);
    load(false);
  }

  /** The main process reports a plugin installed or removed: redraw the page if it shows plugins. */
  function pluginsChanged() {
    if (!$('settings').hidden && (current === 'general' || current === 'plugins')) render();
  }

  // A plugin just registered a settings-card action: redraw the plugin page so
  // its button appears. Debounced — the stage reports nav, actions and row
  // markers in one message.
  let slotPaint = null;
  document.addEventListener('cocode:plugin-slots', () => {
    clearTimeout(slotPaint);
    slotPaint = setTimeout(() => {
      if (!$('settings').hidden && current === 'plugins') render();
    }, 400);
  });

  // ---- General -------------------------------------------------------------

  async function general(root) {
    const settings = await api.getSettings();

    // ---- Interface: language first, everything below is rebuilt in it --------
    const ui = section(tr('界面'));
    const langSeg = h('div.segmented');
    for (const [key, label] of [['zh', tr('简体中文')], ['en', 'English']]) {
      langSeg.appendChild(h('button', {
        type: 'button',
        class: (settings.language || 'zh') === key ? 'active' : '',
        text: label,
        onclick: () => {
          if ((settings.language || 'zh') === key) return;
          window.I18N.setLang(key).catch((err) => toast(err.message, { kind: 'error' }));
        }
      }));
    }
    // The reasoning language is not a user setting: it always follows the
    // interface language (see main/thinking-language.cjs).
    ui.appendChild(settingRow(tr('界面语言'), tr('切换后窗口会重新加载，正在运行的任务不受影响。'), langSeg));
    // Conversation font size. The preview below reuses the transcript classes,
    // so dragging the slider shows the real result before the value is saved.
    const fontLimits = window.UI.fontSizeLimits;
    const fontSizeLabel = tr('字体大小');
    const fontSizeRange = h('input.slider', {
      type: 'range',
      min: String(fontLimits.min),
      max: String(fontLimits.max),
      step: '1',
      value: String(window.UI.normalizeFontSize(settings.fontSize)),
      'aria-label': fontSizeLabel
    });
    const fontSizeValue = h('span.slider-value');
    const defaultFontSize = fontLimits.defaultValue;
    const defaultFontPercent = ((defaultFontSize - fontLimits.min) / (fontLimits.max - fontLimits.min)) * 100;
    const fontSizeDefault = h('button.font-size-default', {
      type: 'button',
      title: tr('恢复默认字号 {0} px', [defaultFontSize]),
      'aria-label': tr('恢复默认字号 {0} px', [defaultFontSize]),
      style: `left:${defaultFontPercent}%`
    });
    const fontSizeRail = h('div.font-size-rail', null, fontSizeDefault);
    const fontSizeTrack = h('div.font-size-track', null, fontSizeRange, fontSizeRail);
    const previewThread = h('div.font-preview-thread', null,
      h('div.user-msg', null, h('div.user-bubble', { text: tr('帮我总结一下这次更新的重点。') })),
      h('div.agent-msg', null, h('div.md', null,
        h('p', null, h('strong', { text: tr('这次更新主要改进了阅读体验。') })),
        h('p', { text: tr('正文、标题和代码会按同一比例缩放，调整后立即生效。') }),
        h('ul', null,
          h('li', { text: tr('拖动滑块可以实时预览效果') }),
          h('li', { text: tr('重启 CoCode 后设置仍会保留') })))));
    const sampleCodeLine = h('p');
    sampleCodeLine.innerHTML = tr('输入 <code>npm test</code> 后，所有检查都会重新运行。');
    previewThread.querySelector('.md').appendChild(sampleCodeLine);
    const fontPreview = h('div.font-preview', { role: 'group', 'aria-label': tr('字体大小预览') },
      h('div.font-preview-label', { text: tr('预览') }),
      previewThread);
    const paintFontSize = (value) => {
      const size = window.UI.normalizeFontSize(value);
      fontSizeValue.textContent = `${size} px`;
      fontSizeRange.style.setProperty('--fill', `${((size - fontLimits.min) / (fontLimits.max - fontLimits.min)) * 100}%`);
      previewThread.style.setProperty('--chat-font-size', `${size}px`);
    };
    fontSizeRange.addEventListener('input', () => paintFontSize(fontSizeRange.value));
    fontSizeDefault.addEventListener('click', () => {
      if (fontSizeRange.disabled) return;
      fontSizeRange.value = String(defaultFontSize);
      paintFontSize(defaultFontSize);
      fontSizeRange.dispatchEvent(new Event('change', { bubbles: true }));
    });
    fontSizeRange.addEventListener('change', async () => {
      const wanted = window.UI.normalizeFontSize(fontSizeRange.value);
      fontSizeRange.disabled = true;
      try {
        const next = await api.updateSettings({ fontSize: wanted });
        settings.fontSize = next.fontSize;
        window.App.applyTheme(next);
        paintFontSize(next.fontSize);
      } catch (err) {
        toast(err.message, { kind: 'error' });
        paintFontSize(settings.fontSize);
      } finally {
        fontSizeRange.value = String(window.UI.normalizeFontSize(settings.fontSize));
        fontSizeRange.disabled = false;
      }
    });
    paintFontSize(settings.fontSize);
    ui.appendChild(h('div.setting-row.stacked', null,
      h('div.setting-text', null,
        h('div.setting-label', { text: fontSizeLabel }),
        h('div.setting-desc', { text: tr('调整对话中消息正文、代码和输入框的字号，拖动时可在下方实时预览。') })),
      h('div.slider-row', null, fontSizeTrack, fontSizeValue),
      fontPreview));
    const motionLabel = tr('界面动画');
    const motion = h('select.text-input.compact-select', { 'aria-label': motionLabel },
      h('option', { value: 'system', text: tr('跟随系统') }),
      h('option', { value: 'full', text: tr('完整动画') }),
      h('option', { value: 'reduced', text: tr('减少动画') }));
    let preference = settings.motionPreference || 'system';
    motion.value = preference;
    motion.addEventListener('change', async () => {
      motion.disabled = true;
      try {
        const next = await api.updateSettings({ motionPreference: motion.value });
        preference = next.motionPreference;
        window.App.applyTheme(next);
      } catch (err) {
        toast(err.message, { kind: 'error' });
      } finally {
        motion.value = preference;
        motion.disabled = false;
      }
    });
    ui.appendChild(settingRow(motionLabel, tr('选择“完整动画”后，即使系统关闭动画，CoCode 也会播放界面动画。'), motion));
    let display = settings;
    const limitLabel = tr('限制刷新率');
    const savingLabel = tr('节省电量');
    const limit = toggle(window.UI.refreshLimited(display), (on) =>
      saveDisplay(display.powerSaving ? { powerSavingRefreshLimit: on } : { limitRefreshRate: on }));
    const saving = toggle(display.powerSaving, (on) => saveDisplay({ powerSaving: on }));
    const limitInput = limit.querySelector('input');
    const savingInput = saving.querySelector('input');
    limitInput.setAttribute('aria-label', limitLabel);
    savingInput.setAttribute('aria-label', savingLabel);
    async function saveDisplay(patch) {
      limitInput.disabled = savingInput.disabled = true;
      try {
        display = await api.updateSettings(patch);
        window.App.applyTheme(display);
      } catch (err) {
        toast(err.message, { kind: 'error' });
      } finally {
        limitInput.checked = window.UI.refreshLimited(display);
        savingInput.checked = display.powerSaving;
        limitInput.disabled = savingInput.disabled = false;
      }
    }
    ui.appendChild(settingRow(limitLabel, tr('开启后界面刷新最高 60 帧/秒，关闭后最高 120 帧/秒。实际帧率取决于显示器和设备性能。'), limit));
    ui.appendChild(settingRow(savingLabel, tr('暂时减少界面动画，默认开启刷新率限制。关闭后恢复原来的动画和刷新率设置。'), saving));
    root.appendChild(ui);

    // ---- Conversation: how sending and clicking behave ------------------------
    const s = section(tr('对话'));
    const save = async (patch) => {
      const next = await api.updateSettings(patch);
      // The renderer reads these from its own copy of the settings; without this
      // a change only took effect after the window reloaded.
      window.App.settingsChanged(next);
      return next;
    };
    const thinkingLabel = tr('思考块显示方式');
    const thinkingControls = h('div.segmented', { role: 'group', 'aria-label': thinkingLabel });
    let thinkingMode = settings.thinkingDisplayMode || 'compact';
    const thinkingButtons = new Map();
    for (const [mode, label] of [['compact', tr('精简模式')], ['detailed', tr('详细模式')]]) {
      const button = h('button', {
        type: 'button',
        text: label,
        class: mode === thinkingMode ? 'active' : '',
        'aria-pressed': String(mode === thinkingMode),
        onclick: async () => {
          if (mode === thinkingMode) return;
          for (const control of thinkingButtons.values()) control.disabled = true;
          try {
            thinkingMode = (await save({ thinkingDisplayMode: mode })).thinkingDisplayMode;
            for (const [key, control] of thinkingButtons) {
              control.classList.toggle('active', key === thinkingMode);
              control.setAttribute('aria-pressed', String(key === thinkingMode));
            }
          } catch (err) {
            toast(err.message, { kind: 'error' });
          } finally {
            for (const control of thinkingButtons.values()) control.disabled = false;
          }
        }
      });
      thinkingButtons.set(mode, button);
      thinkingControls.appendChild(button);
    }
    s.appendChild(settingRow(thinkingLabel, tr('精简模式在回复完成后收起思考和中间回复，可随时展开或重新收起。详细模式保留分段显示。'), thinkingControls));
    // What happens when you hit send while the agent is still working.
    const followSeg = h('div.segmented');
    for (const [key, label] of [['queue', tr('排队')], ['steer', tr('立即引导')]]) {
      followSeg.appendChild(h('button', {
        type: 'button',
        class: (settings.followUpMode || 'queue') === key ? 'active' : '',
        text: label,
        onclick: async (e) => {
          const btn = e.currentTarget;
          followSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
          await save({ followUpMode: key });
        }
      }));
    }
    s.appendChild(settingRow(tr('运行中发消息'), tr('「排队」：新消息在本轮结束后自动发送，也可点击 ↑ 立即插入当前轮次。「立即引导」：立即打断当前轮次，按新消息调整。'), followSeg));

    // Which key sends. Enter-to-send is what ChatGPT/Cursor/Cline all default to;
    // the modifier variant exists for people who write multi-line prompts.
    const sendKeySeg = h('div.segmented');
    for (const [key, label] of [['enter', tr('Enter 发送')], ['mod-enter', tr('⌘/Ctrl+Enter 发送')]]) {
      sendKeySeg.appendChild(h('button', {
        type: 'button',
        class: (settings.sendKey || 'enter') === key ? 'active' : '',
        text: label,
        onclick: async (e) => {
          const btn = e.currentTarget;
          sendKeySeg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
          await save({ sendKey: key });
        }
      }));
    }
    s.appendChild(settingRow(tr('发送快捷键'), tr('默认 Enter 发送、Shift+Enter 换行；选择「⌘/Ctrl+Enter 发送」后，Enter 用于换行。任一模式下，⌘/Ctrl+Enter 都会跳过排队，立即插入当前轮次。'), sendKeySeg));

    s.appendChild(settingRow(tr('自动生成对话标题'), tr('发送第一条消息时，让当前模型起一个简短标题；关闭后仍用第一条消息开头作为标题。生成会多一次很小的模型调用。'), toggle(settings.autoTitle !== false, async (on) => {
      try {
        await save({ autoTitle: on });
      } catch (err) {
        toast(err.message, { kind: 'error' });
      }
    })));

    const linkSeg = h('div.segmented');
    for (const [key, label] of [['inapp', tr('应用内')], ['external', tr('默认浏览器')], ['ask', tr('每次询问')]]) {
      linkSeg.appendChild(h('button', {
        type: 'button',
        class: (settings.linkOpenMode || 'inapp') === key ? 'active' : '',
        text: label,
        onclick: async (e) => {
          const btn = e.currentTarget;
          linkSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
          await save({ linkOpenMode: key });
        }
      }));
    }
    s.appendChild(settingRow(tr('链接打开方式'), tr('点对话里的链接时，用右侧「浏览」面板打开，还是交给系统默认浏览器。右键链接始终可以临时选择另一种。'), linkSeg));

    const fileSeg = h('div.segmented');
    for (const [key, label] of [['panel', tr('侧栏')], ['system', tr('默认应用')], ['ask', tr('每次询问')]]) {
      fileSeg.appendChild(h('button', {
        type: 'button',
        class: (settings.fileOpenMode || 'panel') === key ? 'active' : '',
        text: label,
        onclick: async (e) => {
          const btn = e.currentTarget;
          fileSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
          await save({ fileOpenMode: key });
        }
      }));
    }
    s.appendChild(settingRow(tr('文件打开方式'), tr('点对话里的文件时，在右侧标签页查看、交给系统默认应用，还是每次询问。标签页内可以打开批注。'), fileSeg));
    root.appendChild(s);

    // ---- Notifications ------------------------------------------------------
    const n = { ...(settings.notifications || {}) };
    // Keep the local copy current: each row used to send the object captured at
    // render time, so flipping two switches in a row reverted the first one.
    const saveNotify = async (patch) => {
      Object.assign(n, patch);
      try {
        const next = await api.updateSettings({ notifications: { ...n } });
        window.App.settingsChanged(next);
        return next;
      } catch (err) {
        toast(err.message, { kind: 'error' });
        return null;
      }
    };
    const notifySection = section(tr('通知'), tr('任务完成、需要你确认或连接失败时提醒你。默认只在 CoCode 不在前台时弹系统通知；打开「前台时也提醒」后，窗口在前台也会提醒。通知记录始终保留在通知中心。'));

    // macOS keeps notification permission outside the app; show what the system
    // currently allows and give the user the two actions that can change it.
    const perm = await api.notifications.permission().catch(() => ({ status: 'unknown', platform: api.platform }));
    const permTextFor = (status) => {
      if ((perm.platform || api.platform) === 'win32' && status !== 'unsupported') {
        return tr('Windows 的系统通知由「设置 › 系统 › 通知」控制。发送测试通知可以确认是否正常。');
      }
      return ({
        granted: tr('系统通知已允许；窗口不在前台（或开启「前台时也提醒」）时会弹出横幅。'),
        denied: tr('系统通知被关闭了。请在系统设置 › 通知里允许 CoCode。'),
        blocked: tr('macOS 未允许此版本显示系统通知。任务完成时仍会通过 Dock 角标和提示音提醒。'),
        'not-determined': tr('还没有授权。发一条测试通知，系统会弹出授权请求。'),
        unsupported: tr('当前系统不支持通知。'),
        unknown: tr('尚未发送过系统通知，无法确认横幅能否显示。可发送测试通知确认。')
      }[status] || tr('无法读取系统通知状态，可以发一条测试通知确认。'));
    };
    const permDot = h('span.notif-perm-dot', { class: perm.status || 'unknown' });
    const permDesc = h('div.setting-desc', { text: permTextFor(perm.status) });
    const permRow = h('div.setting-row', null,
      h('div.setting-text', null,
        h('div.setting-label', null, permDot, h('span', { text: tr('系统通知权限') })),
        permDesc),
      h('div.row', null,
        h('button.btn', {
          type: 'button',
          text: tr('发送测试通知'),
          onclick: async () => {
            try {
              await api.notifications.test();
              await new Promise((r) => setTimeout(r, 1200));
              const next = await api.notifications.permission().catch(() => null);
              if (next) {
                permDot.className = `notif-perm-dot ${next.status || 'unknown'}`;
                permDesc.textContent = permTextFor(next.status);
              }
              toast(tr('已发送测试通知。没看到横幅的话，请检查系统设置 › 通知。'), { kind: 'info', timeout: 5000 });
            } catch (err) {
              toast(err.message, { kind: 'error' });
            }
          }
        }),
        (perm.platform || api.platform) === 'darwin' || (perm.platform || api.platform) === 'win32'
          ? h('button.btn', {
            type: 'button',
            text: tr('打开系统设置'),
            onclick: () => api.notifications.openSystemSettings()
          })
          : null));
    notifySection.appendChild(permRow);
    notifySection.appendChild(settingRow(tr('系统通知'), tr('用系统横幅和提示音提醒；关闭后只记录到通知中心。'), toggle(n.system !== false, (on) => saveNotify({ system: on }))));
    notifySection.appendChild(settingRow(tr('前台时也提醒'), tr('开启后，CoCode 窗口在前台时，任务完成或需要确认也会弹出系统通知。'), toggle(n.onlyWhenUnfocused === false, (on) => saveNotify({ onlyWhenUnfocused: !on }))));
    notifySection.appendChild(settingRow(tr('通知声音'), tr('系统提醒时播放提示音。'), toggle(n.sound !== false, (on) => saveNotify({ sound: on }))));
    notifySection.appendChild(settingRow(tr('任务完成'), null, toggle(n.onComplete !== false, (on) => saveNotify({ onComplete: on }))));
    notifySection.appendChild(settingRow(tr('任务失败'), null, toggle(n.onError !== false, (on) => saveNotify({ onError: on }))));
    notifySection.appendChild(settingRow(tr('需要你确认'), null, toggle(n.onApproval !== false, (on) => saveNotify({ onApproval: on }))));
    notifySection.appendChild(settingRow(tr('定时任务'), null, toggle(n.onAutomation !== false, (on) => saveNotify({ onAutomation: on }))));
    root.appendChild(notifySection);

    // ---- Background ---------------------------------------------------------
    const background = section(tr('后台运行'), api.platform !== 'darwin'
      ? tr('关闭窗口后 CoCode 会留在系统托盘，正在运行的任务继续执行；从托盘图标可以重新打开或退出。')
      : null);
    background.appendChild(settingRow(tr('存在活跃请求时阻止息屏'), tr('请求或任务运行时阻止自动息屏，空闲后恢复系统行为。不阻止手动睡眠或合盖。'), toggle(settings.preventDisplaySleepDuringRequests !== false, async (on) => {
      const next = await api.updateSettings({ preventDisplaySleepDuringRequests: on });
      window.App.settingsChanged(next);
    })));
    if (api.platform === 'darwin' || api.platform === 'win32') {
      background.appendChild(settingRow(tr('插电时保持远程可连接'), tr('开启手机控制后，接通电源时阻止系统自动睡眠，屏幕仍可熄灭。不阻止手动睡眠或合盖。'), toggle(settings.keepRemoteAwakeOnAC === true, async (on) => {
        const next = await api.updateSettings({ keepRemoteAwakeOnAC: on });
        window.App.settingsChanged(next);
      })));
    }
    if (api.platform !== 'darwin') {
      background.appendChild(settingRow(tr('关闭窗口后继续运行'), tr('关闭窗口时隐藏到系统托盘，而不是退出 CoCode。'), toggle(settings.closeToTray !== false, async (on) => {
        const next = await api.updateSettings({ closeToTray: on });
        window.App.settingsChanged(next);
      })));
    }
    root.appendChild(background);

  }

  // ---- Account & usage -----------------------------------------------------

  // ---- Shortcuts -----------------------------------------------------------
  /*
   * Every binding comes from src/shared/shortcuts.js, the same table the menu and
   * the key dispatcher read, so what is shown here is what actually happens.
   * Recording is done with a real keydown, which keeps the modifier handling in
   * one place (⌘ on macOS, Ctrl on Windows/Linux) instead of parsing text.
   */
  async function shortcuts(root) {
    const settings = await api.getSettings();
    let overrides = { ...(settings.shortcuts || {}) };
    const groupLabels = { session: tr('会话'), view: tr('视图'), run: tr('运行') };

    const save = async (patch) => {
      // `null` means "back to the default", so the key has to be removed rather
      // than stored: settings normalization drops unusable values, and writing
      // the string "null" would leave a binding that never matches anything.
      const merged = { ...overrides };
      for (const [id, value] of Object.entries(patch)) {
        if (value === null) delete merged[id];
        else merged[id] = value;
      }
      const next = await api.updateSettings({ shortcuts: merged });
      overrides = { ...(next.shortcuts || {}) };
      window.App.settingsChanged(next);
      render(true);
    };

    const s = section(tr('快捷键'), tr('修改后立即生效。点击右侧按键开始录制，Esc 取消，Delete 恢复默认。'));
    const clash = new Map();
    for (const [a, b] of window.Shortcuts.conflicts(overrides)) {
      clash.set(a, b);
      clash.set(b, a);
    }

    const record = (action, keyEl) => {
      keyEl.classList.add('recording');
      keyEl.textContent = tr('按下新的快捷键…');
      const onKey = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Escape') return stop();
        if (e.key === 'Delete' || e.key === 'Backspace') {
          document.removeEventListener('keydown', onKey, true);
          keyEl.classList.remove('recording');
          return save({ [action.id]: null });
        }
        // A bare modifier is not a shortcut; keep waiting.
        if (['Meta', 'Control', 'Shift', 'Alt'].includes(e.key)) return;
        const mod = api.platform === 'darwin' ? e.metaKey : e.ctrlKey;
        if (!mod) {
          keyEl.textContent = tr('需要加上 {0}', [api.platform === 'darwin' ? '⌘' : 'Ctrl']);
          setTimeout(() => {
            keyEl.textContent = window.Shortcuts.formatBinding(window.Shortcuts.bindingFor(action.id, overrides), api.platform);
            keyEl.classList.remove('recording');
          }, 900);
          document.removeEventListener('keydown', onKey, true);
          return;
        }
        document.removeEventListener('keydown', onKey, true);
        const parts = [];
        if (e.metaKey || e.ctrlKey) parts.push('mod');
        if (e.altKey) parts.push('alt');
        if (e.shiftKey) parts.push('shift');
        parts.push(e.key.length === 1 ? e.key.toLowerCase() : e.key);
        await save({ [action.id]: parts.join('+') });
      };
      const stop = () => {
        document.removeEventListener('keydown', onKey, true);
        keyEl.classList.remove('recording');
        keyEl.textContent = window.Shortcuts.formatBinding(window.Shortcuts.bindingFor(action.id, overrides), api.platform);
      };
      document.addEventListener('keydown', onKey, true);
    };

    for (const [group, label] of Object.entries(groupLabels)) {
      const items = window.Shortcuts.resolved(overrides).filter((a) => a.group === group);
      if (!items.length) continue;
      s.appendChild(h('div.settings-subhead', { text: label }));
      for (const action of items) {
        const custom = Boolean(overrides[action.id]);
        const keyEl = h('button.kbd-record', {
          type: 'button',
          title: tr('点击后按下新的组合键'),
          text: window.Shortcuts.formatBinding(action.binding, api.platform)
        });
        keyEl.addEventListener('click', () => record(action, keyEl));
        const other = clash.get(action.id);
        const row = settingRow(
          tr(action.label),
          other ? tr('和「{0}」冲突，两者可能都不会生效。', [tr((window.Shortcuts.ACTIONS.find((a) => a.id === other) || {}).label || other)]) : null,
          h('div.row', null,
            custom ? h('button.mini-btn', {
              type: 'button',
              title: tr('恢复默认'),
              html: icon('refresh'),
              onclick: () => save({ [action.id]: null })
            }) : null,
            keyEl));
        if (other) row.classList.add('conflict');
        s.appendChild(row);
      }
    }
    s.appendChild(h('div.row', null,
      h('button.btn', {
        type: 'button',
        text: tr('全部恢复默认'),
        onclick: async () => {
          await save(Object.fromEntries(window.Shortcuts.ACTIONS.map((a) => [a.id, null])));
          toast(tr('已恢复默认快捷键'));
        }
      })));
    root.appendChild(s);
  }

  async function account(root) {
    // The website owns the avatar; opening this page is the moment to pick up
    // a picture the user just changed there.
    let st = await api.auth.status();
    if (st.mode === 'account' && st.account && st.account.loggedIn) {
      try { st = await api.auth.refreshProfile(); } catch (_) {}
    }
    const s = section(tr('账号'));
    let who = tr('未登录');
    let detail = '';
    if (st.mode === 'account') {
      const u = st.account.user || {};
      who = u.email || u.name || tr('账号');
      detail = tr("账号登录 · {0}{1}", [(st.account.serverInfo && st.account.serverInfo.name) || st.account.serverUrl, u.plan ? ` · ${u.plan}` : '']);
    } else if (st.mode === 'apiKey') {
      who = 'API Key';
      detail = st.api.baseUrl;
    }
    const card = h('div.account-card');
    const avatarUrl = st.mode === 'account' && st.account.user ? st.account.user.avatarUrl : '';
    const face = avatarUrl
      ? `<img class="avatar-img" src="${esc(avatarUrl)}" alt="" referrerpolicy="no-referrer">`
      : esc((who.trim()[0] || '?').toUpperCase());
    card.innerHTML = `<span class="avatar large">${face}</span><div><div class="setting-label">${esc(who)}</div><div class="setting-desc">${esc(detail)}</div></div>`;
    card.appendChild(h('button.btn', {
      type: 'button',
      text: tr('退出登录'),
      onclick: async () => {
        const ok = await dialog({ title: tr('退出登录？'), body: tr('退出后需要重新登录或配置 API Key 才能继续使用。'), confirmText: tr('退出'), danger: true });
        if (!ok) return;
        try {
          await api.auth.logout();
          close();
          await window.App.refreshAuth();
        } catch (err) {
          toast(err.message, { kind: 'error' });
        }
      }
    }));
    s.appendChild(card);
    root.appendChild(s);

    if (st.mode === 'account') {
      if (st.account?.loggedIn) root.appendChild(accountSessions());
      const u = section(tr('用量'));
      const box = h('div.usage-box', { html: tr('<div class="muted">加载中…</div>') });
      u.appendChild(box);
      // The wallet lives on the account website; an API-key login has no
      // account there, so this row only exists for an account login.
      const website = st.account?.loggedIn ? websiteBase(st) : '';
      if (website) u.appendChild(topUpRow(website));
      root.appendChild(u);
      const loadUsage = async () => {
        try {
          const usage = await api.auth.usage();
          box.innerHTML = '';
          renderUsage(box, usage);
        } catch (err) {
          box.innerHTML = tr("<div class=\"form-error\">无法获取用量：{0}</div>", [esc(err.message)]);
        }
      };
      await loadUsage();

      // Card keys only exist on our own account server, so an API-key login never sees this.
      root.appendChild(spendSection());
      root.appendChild(redeemSection(loadUsage));
    }
  }

  /** The account website, published by the server as /v1/meta websiteUrl. */
  function websiteBase(st) {
    const info = (st.account && st.account.serverInfo) || {};
    const base = (info && info.websiteUrl) || (st.account && st.account.serverUrl) || '';
    return String(base).replace(/\/+$/, '');
  }

  /** Jump to the website's 余额与兑换 page, where card keys are bought and redeemed. */
  function topUpRow(website) {
    return settingRow(
      tr('余额与兑换'),
      tr('在官网购买卡密或查看余额明细，充值到账后这里会同步更新。'),
      h('button.btn.small', {
        type: 'button',
        text: tr('去官网充值'),
        onclick: () => api.openExternal(`${website}/#/console/billing`).catch((err) => toast(err.message, { kind: 'error' }))
      })
    );
  }

  function accountSessions() {
    const box = section(tr('登录设备'), tr('新登录会发送邮箱提醒；在 48 小时内不能让其他设备退出账号。'));
    const status = h('div.settings-desc', { role: 'status' });
    const list = h('div');
    const refresh = h('button.btn.small', { type: 'button', text: tr('刷新'), onclick: () => void load() });
    box.append(status, list, refresh);

    const clientLabel = (device) => (
      device.client === 'desktop' ? tr('桌面客户端')
        : device.client === 'mobile' ? tr('移动端')
          : device.client === 'web' ? tr('网页端')
            : device.client === 'admin' ? tr('管理后台')
              : device.client || tr('未知设备')
    );

    const formatDetail = (device) => {
      const timestamp = Number(device.lastUsedAt || device.createdAt);
      return [device.ip, timestamp > 0 ? new Date(timestamp * (timestamp < 1e12 ? 1000 : 1)).toLocaleString() : ''].filter(Boolean).join(' · ');
    };

    const revokeMany = async (ids, button) => {
      button.disabled = true;
      try {
        for (const id of ids) {
          await api.auth.revokeSession(id);
        }
        await load();
      } catch (err) {
        status.textContent = err.message;
        button.disabled = false;
      }
    };

    async function load() {
      refresh.disabled = true;
      status.textContent = tr('正在读取登录设备…');
      list.replaceChildren();
      try {
        const data = await api.auth.sessions();
        const devices = Array.isArray(data?.devices) ? data.devices : [];
        const groups = window.AccountSessions
          ? window.AccountSessions.groupAccountDevices(devices)
          : devices.map((d) => ({ primary: d, duplicates: [], env: '' }));
        status.textContent = !groups.length ? tr('没有可显示的登录设备。') : data.coolingDown ? tr('本机处于 48 小时安全保护期') : '';
        const currentDevice = devices.find((d) => d.isCurrent);
        const canRevokeOthers = currentDevice?.canRevokeOthers === true;

        for (const group of groups) {
          const device = group.primary;
          const dupes = group.duplicates;
          const baseName = clientLabel(device);
          const name = group.env ? `${baseName} · ${group.env}` : baseName;
          const detail = formatDetail(device);

          if (device.isCurrent) {
            list.appendChild(settingRow(name, detail, h('span.badge', { text: tr('本机') })));
            continue;
          }

          if (!dupes.length) {
            const btn = h('button.btn.small', {
              type: 'button',
              disabled: !canRevokeOthers,
              text: tr('退出设备'),
              onclick: async (event) => {
                const button = event.currentTarget;
                const ok = await dialog({ title: tr('退出该设备？'), body: tr('该设备需要重新登录；局域网配对不受影响。'), confirmText: tr('退出设备'), danger: true });
                if (!ok || !button.isConnected) return;
                await revokeMany([device.id], button);
              }
            });
            list.appendChild(settingRow(name, detail, btn));
            continue;
          }

          let expanded = false;
          const subList = h('div', { hidden: true });
          for (const oldItem of dupes) {
            const subBtn = h('button.btn.small', {
              type: 'button',
              disabled: !canRevokeOthers,
              text: tr('退出设备'),
              onclick: async (event) => {
                const button = event.currentTarget;
                const ok = await dialog({ title: tr('退出该设备？'), body: tr('该设备需要重新登录；局域网配对不受影响。'), confirmText: tr('退出设备'), danger: true });
                if (!ok || !button.isConnected) return;
                await revokeMany([oldItem.id], button);
              }
            });
            const row = settingRow(tr('历史登录'), formatDetail(oldItem), subBtn);
            row.style.paddingLeft = '16px';
            subList.appendChild(row);
          }

          const toggleBtn = h('button.btn.small', {
            type: 'button',
            text: tr('展开 ({0})', [dupes.length]),
            onclick: () => {
              expanded = !expanded;
              subList.hidden = !expanded;
              toggleBtn.textContent = expanded ? tr('收起') : tr('展开 ({0})', [dupes.length]);
            }
          });
          const cleanBtn = h('button.btn.small', {
            type: 'button',
            disabled: !canRevokeOthers,
            text: tr('清理重复'),
            onclick: async (event) => {
              const button = event.currentTarget;
              const ok = await dialog({
                title: tr('清理重复登录记录？'),
                body: tr('将退出该设备除最近一次外的 {0} 条旧登录记录；局域网配对不受影响。', [dupes.length]),
                confirmText: tr('清理重复'),
                danger: true
              });
              if (!ok || !button.isConnected) return;
              await revokeMany(dupes.map((d) => d.id), button);
            }
          });
          const revokeBtn = h('button.btn.small', {
            type: 'button',
            disabled: !canRevokeOthers,
            text: tr('退出设备'),
            onclick: async (event) => {
              const button = event.currentTarget;
              const allIds = [device.id, ...dupes.map((d) => d.id)];
              const ok = await dialog({
                title: tr('退出该设备？'),
                body: tr('该设备的全部 {0} 条登录记录都需要重新登录；局域网配对不受影响。', [allIds.length]),
                confirmText: tr('退出设备'),
                danger: true
              });
              if (!ok || !button.isConnected) return;
              await revokeMany(allIds, button);
            }
          });

          const controls = h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, toggleBtn, cleanBtn, revokeBtn);
          const labelNode = h('div.setting-label', null, name, h('span.badge', { text: tr('重复 {0} 条', [dupes.length]) }));
          const row = h('div.setting-row', null,
            h('div.setting-text', null, labelNode, detail ? h('div.setting-desc', { text: detail }) : null),
            controls);
          list.append(row, subList);
        }
      } catch (err) {
        status.textContent = err.message || tr('无法读取登录设备');
      } finally {
        refresh.disabled = false;
      }
    }
    void load();
    return box;
  }

  // ---- Card key redemption ---------------------------------------------------

  function redeemSection(onRedeemed) {
    const s = section(tr('卡密兑换'), tr('输入卡密为账户充值，不区分大小写，每个卡密只能使用一次。'));
    const input = h('input.text-input', { type: 'text', placeholder: tr('输入卡密'), spellcheck: 'false', autocomplete: 'off', maxlength: '64' });
    const msg = h('div.field-hint');
    const btn = h('button.btn.primary', { type: 'button', text: tr('兑换') });
    const submit = async () => {
      const code = input.value.trim();
      msg.className = 'field-hint';
      if (!code) { msg.textContent = tr('请输入卡密'); input.focus(); return; }
      btn.disabled = true;
      msg.textContent = tr('正在兑换…');
      try {
        const res = await api.auth.redeem(code);
        input.value = '';
        msg.textContent = '';
        toast((res && res.message) || tr('兑换成功'));
        // The wallet changed: refresh the usage card here and the balance in the composer footer.
        if (window.App && window.App.refreshBalance) window.App.refreshBalance();
        await onRedeemed();
      } catch (err) {
        msg.className = 'field-hint form-error';
        msg.textContent = err.message;
      } finally {
        btn.disabled = false;
      }
    };
    btn.addEventListener('click', submit);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
    input.addEventListener('input', () => { msg.textContent = ''; msg.className = 'field-hint'; });
    s.appendChild(h('div.redeem-row', null, input, btn));
    s.appendChild(msg);
    return s;
  }

  // ---- Spend: total / last 7 days / today, as tokens or money ----------------

  const SPEND_MODE_KEY = 'cocode:spend-mode';

  function fmtTokens(n) {
    n = Number(n) || 0;
    if (n >= 1e8) return `${(n / 1e8).toFixed(2)} ${tr('亿')}`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
    return String(Math.round(n));
  }

  function fmtMoney(n) {
    return `¥${(Number(n) || 0).toFixed(2)}`;
  }

  /**
   * Summaries and the chart from the server's daily rows (oldest first, the last
   * one is today in the server's day). `total` is the lifetime sum when the
   * server reports it; older servers do not, and then the card says so instead
   * of presenting the 14-day sum as "total".
   */
  function summarizeSpend(payload) {
    const rows = ((payload && payload.data) || []).map((r) => ({ date: String(r.date || ''), amount: Number(r.amount) || 0, tokens: Number(r.tokens) || 0 }));
    const sum = (list, key) => list.reduce((n, r) => n + r[key], 0);
    const last7 = rows.slice(-7);
    const today = rows.length ? rows[rows.length - 1] : { amount: 0, tokens: 0 };
    const hasTotal = Boolean(payload && payload.total && Number.isFinite(Number(payload.total.amount)));
    return {
      rows,
      last7,
      hasTotal,
      total: hasTotal
        ? { amount: Number(payload.total.amount) || 0, tokens: Number(payload.total.tokens) || 0 }
        : { amount: sum(rows, 'amount'), tokens: sum(rows, 'tokens') },
      week: { amount: sum(last7, 'amount'), tokens: sum(last7, 'tokens') },
      today: { amount: today.amount, tokens: today.tokens }
    };
  }

  function spendSection() {
    const s = section(tr('花销统计'));
    const box = h('div.usage-box', { html: tr('<div class="muted">加载中…</div>') });
    s.appendChild(box);
    let mode = 'money';
    try { mode = localStorage.getItem(SPEND_MODE_KEY) === 'tokens' ? 'tokens' : 'money'; } catch (_) {}
    let data = null;

    const draw = () => {
      box.innerHTML = '';
      const sm = summarizeSpend(data);
      const key = mode === 'tokens' ? 'tokens' : 'amount';
      const fmt = mode === 'tokens' ? fmtTokens : fmtMoney;

      const seg = h('div.segmented');
      for (const [k, label] of [['money', tr('金额')], ['tokens', 'Token']]) {
        seg.appendChild(h('button', {
          type: 'button', class: mode === k ? 'active' : '', text: label,
          onclick: () => {
            if (mode === k) return;
            mode = k;
            try { localStorage.setItem(SPEND_MODE_KEY, k); } catch (_) {}
            draw();
          }
        }));
      }
      box.appendChild(h('div.spend-head', null, h('span.setting-label', { text: tr('消费情况') }), seg));

      const tile = (label, v) => h('div.spend-tile', null, h('div.spend-label', { text: label }), h('div.spend-value', { text: fmt(v[key]) }));
      box.appendChild(h('div.spend-tiles', null,
        tile(sm.hasTotal ? tr('总计') : tr('近 14 天'), sm.total),
        tile(tr('近七天'), sm.week),
        tile(tr('今日'), sm.today)));

      const max = Math.max(...sm.last7.map((r) => r[key]), 0);
      const bars = h('div.spend-bars');
      for (const r of sm.last7) {
        const pct = max > 0 ? Math.max(r[key] > 0 ? 4 : 0, (r[key] / max) * 100) : 0;
        const isToday = r === sm.rows[sm.rows.length - 1];
        bars.appendChild(h('div.spend-col', { title: `${r.date} · ${fmt(r[key])}`, class: isToday ? 'today' : '' },
          h('div.spend-num', { text: r[key] > 0 ? fmt(r[key]) : '' }),
          h('div.spend-bar', null, h('div', { style: `height:${pct}%` })),
          h('div.spend-day', { text: r.date.slice(5).replace('-', '/') })));
      }
      if (!sm.last7.length) box.appendChild(h('div.muted', { text: tr('暂无用量数据') }));
      else box.appendChild(bars);
    };

    api.auth.usageDaily().then((res) => { data = res; draw(); }).catch((err) => {
      box.innerHTML = tr("<div class=\"form-error\">无法获取用量：{0}</div>", [esc(err.message)]);
    });
    return s;
  }

  function meter(label, pct, sub) {
    const p = Math.max(0, Math.min(100, Number(pct) || 0));
    return h('div.meter', { html: `<div class="meter-head"><span>${esc(label)}</span><span>${Math.round(p)}%</span></div><div class="meter-bar"><div style="width:${p}%"></div></div>${sub ? `<div class="setting-desc">${esc(sub)}</div>` : ''}` });
  }

  function resetText(ts) {
    if (!ts) return '';
    const d = typeof ts === 'number' ? new Date(ts * (ts < 1e12 ? 1000 : 1)) : new Date(ts);
    return tr("重置于 {0}", [d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })]);
  }

  function renderUsage(box, usage) {
    if (usage.kind === 'account') {
      const d = usage.data || {};
      if (d.plan) box.appendChild(h('div.setting-label', { text: tr("当前套餐：{0}", [d.plan]) }));
      for (const q of d.quotas || []) {
        const pct = q.unit === '%' ? q.used : (q.limit ? (q.used / q.limit) * 100 : 0);
        const sub = [q.unit !== '%' && q.limit ? `${q.used} / ${q.limit} ${q.unit || ''}` : '', resetText(q.resetsAt)].filter(Boolean).join(' · ');
        box.appendChild(meter(q.label || q.id, pct, sub));
      }
      if (d.balance) {
        const amt = Number(d.balance.amount);
        const cur = d.balance.currency || 'CNY';
        const text = Number.isFinite(amt) ? (cur === 'CNY' ? `¥${amt.toFixed(2)}` : `${amt.toFixed(2)} ${cur}`) : String(d.balance.amount);
        box.appendChild(h('div.setting-desc', { text: tr("余额：{0}", [text]) }));
      }
      if (!(d.quotas || []).length && !d.balance) box.appendChild(h('div.muted', { text: tr('暂无用量数据') }));
    }
  }

  // ---- Provider ------------------------------------------------------------

  async function provider(root) {
    const st = await api.auth.status();
    const settings = await api.getSettings();
    const s = section(tr('模型服务'), tr('当前登录方式决定了 CoCode 使用哪个模型服务。切换方式需要重新登录。'));
    const modeName = { account: tr('账号登录'), apiKey: 'API Key' }[st.mode] || tr('未登录');
    s.appendChild(settingRow(tr('登录方式'), null, h('span.badge', { text: modeName })));
    const cacheSel = h('select.text-input.compact-select', {
      title: tr('Claude 原生引擎的缓存写入时长'),
      onchange: async (e) => {
        await api.updateSettings({ claudeCacheTtl: e.target.value });
        toast(tr('已保存，新会话生效'));
      }
    }, [
      h('option', { value: '1h', text: tr('1 小时'), selected: settings.claudeCacheTtl === '1h' }),
      h('option', { value: '5m', text: tr('5 分钟（默认）'), selected: (settings.claudeCacheTtl || '5m') !== '1h' })
    ]);
    s.appendChild(settingRow(tr('Claude 缓存写入'), tr('5 分钟：写入价为输入价的 1.25 倍，两次请求间隔超过 5 分钟后缓存失效。1 小时：写入价为输入价的 2 倍，适合间隔较长的对话。修改后对新会话生效。'), cacheSel));
    s.appendChild(settingRow(tr('切换登录方式'), tr('退出当前登录并返回登录页'), h('button.btn', {
      type: 'button',
      text: tr('切换'),
      onclick: async () => {
        const ok = await dialog({ title: tr('切换登录方式？'), body: tr('将退出当前登录。'), confirmText: tr('继续') });
        if (!ok) return;
        await api.auth.logout();
        close();
        await window.App.refreshAuth();
      }
    })));
    root.appendChild(s);

    // ---- Web search: CoCode account service (default) or a personal key ----
    const sc = settings.search || {};
    const searchSection = section(tr('联网搜索'), tr('默认使用 CoCode 账户提供的在线搜索（需登录，有每日免费额度）。也可以改用自己的搜索 Key，不经过 CoCode 账户服务。'));
    const searchProvider = h('select.text-input.compact-select', null, [
      h('option', { value: 'exa', text: 'Exa', selected: (sc.provider || 'exa') !== 'deepseek' }),
      h('option', { value: 'deepseek', text: 'DeepSeek', selected: sc.provider === 'deepseek' })
    ]);
    const searchKeyInput = h('input.text-input', {
      type: 'password', autocomplete: 'off',
      placeholder: sc.hasSearchKey ? tr('已保存（留空则不修改）') : 'sk-…'
    });
    const searchMode = h('select.text-input.compact-select', {
      onchange: () => {
        searchProvider.disabled = searchMode.value !== 'own';
        searchKeyInput.disabled = searchMode.value !== 'own';
      }
    }, [
      h('option', { value: 'cocode', text: tr('CoCode 账户搜索（默认）'), selected: sc.mode !== 'own' }),
      h('option', { value: 'own', text: tr('使用自己的搜索 Key'), selected: sc.mode === 'own' })
    ]);
    searchProvider.disabled = searchMode.value !== 'own';
    searchKeyInput.disabled = searchMode.value !== 'own';
    const searchStatus = h('div.field-hint', { text: sc.hasSearchKey ? tr('已保存自己的搜索 Key（本地加密，不发送到 CoCode 服务器）') : '' });
    const saveSearch = async () => {
      try {
        await api.setSearchConfig({ mode: searchMode.value, provider: searchProvider.value, apiKey: searchKeyInput.value.trim() || null });
        searchKeyInput.value = '';
        searchStatus.textContent = tr('已保存，重启 CoCode 后生效');
        toast(tr('已保存，重启 CoCode 后生效'));
      } catch (err) {
        toast(err.message, { kind: 'error' });
      }
    };
    searchSection.appendChild(settingRow(tr('搜索来源'), tr('登录后默认使用 CoCode 账户搜索（Exa 不可用时由 DeepSeek 回退）；自己的 Key 只在本地使用。'), searchMode));
    searchSection.appendChild(settingRow(tr('自己的搜索服务'), null, searchProvider));
    searchSection.appendChild(settingRow(tr('搜索 API Key'), tr('只保存在本机，加密存储；不会上传到 CoCode 服务器。'), searchKeyInput));
    searchSection.appendChild(h('div.row', null, h('button.btn.primary', { type: 'button', text: tr('保存搜索设置'), onclick: saveSearch }), searchStatus));
    root.appendChild(searchSection);

    if (st.mode === 'apiKey') {
      const a = section(tr('API 配置'));
      const baseUrl = h('input.text-input', { type: 'text', value: st.api.baseUrl || '' });
      const key = h('input.text-input', { type: 'password', placeholder: st.api.hasApiKey ? tr('已保存（留空则不修改）') : 'sk-…' });
      const status = h('div.field-hint');
      a.appendChild(h('label.field', null, h('span.field-label', { text: tr('API 地址（需支持 Responses API 协议）') }), baseUrl));
      a.appendChild(h('label.field', null, h('span.field-label', { text: 'API Key' }), key));
      a.appendChild(h('div.row', null,
        h('button.btn', {
          type: 'button',
          text: tr('测试连接'),
          onclick: async () => {
            status.textContent = tr('正在连接…');
            const res = await api.auth.testApi({ baseUrl: baseUrl.value.trim(), apiKey: key.value.trim() || null });
            if (res.ok && res.baseUrl) baseUrl.value = res.baseUrl;
            status.textContent = res.ok ? tr("连接成功，发现 {0} 个模型", [res.models.length]) : tr("连接失败：{0}", [res.error]);
          }
        }),
        h('button.btn.primary', {
          type: 'button',
          text: tr('保存'),
          onclick: async () => {
            try {
              await api.auth.saveApi({ baseUrl: baseUrl.value.trim(), apiKey: key.value.trim() || null });
              toast(tr('已保存。正在运行的任务结束后生效。'));
              window.App.reloadModels({ force: true });
            } catch (err) {
              toast(err.message, { kind: 'error' });
            }
          }
        }),
        status));
      root.appendChild(a);
    }


    // Saves that change how threads run: loaded threads are re-resumed on their
    // next turn so the new values apply (App.contextSettingsChanged).
    const save = async (patch) => {
      const next = await api.updateSettings(patch);
      window.App.contextSettingsChanged(next);
      return next;
    };

    // ---- Takeover mode: its own model and thinking level -------------------
    // Takeover is voice-first whole-screen work, so it starts on a light, quick
    // model instead of whatever large model the open conversation happens to use.
    const TAKEOVER_DEFAULT_MODEL = 'Deepseek-v4.1-flash';
    const TAKEOVER_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'];
    const TAKEOVER_EFFORT_LABELS = { minimal: tr('不思考'), low: tr('低'), medium: tr('中'), high: tr('高'), xhigh: tr('极高') };
    if (window.App && typeof window.App.reloadModels === 'function' && !((window.App.models && window.App.models()) || []).length) {
      await window.App.reloadModels({ quiet: true }).catch(() => {});
    }
    const takeoverModels = ((window.App && typeof window.App.models === 'function' && window.App.models()) || [])
      .filter((m) => m && m.id && m.isImage !== true && !m.imageOptions && m.isVideo !== true && !m.videoOptions);
    const savedTakeoverModel = (typeof settings.takeoverModel === 'string' && settings.takeoverModel.trim()) || TAKEOVER_DEFAULT_MODEL;
    const savedTakeoverEffort = TAKEOVER_EFFORTS.includes(settings.takeoverEffort) ? settings.takeoverEffort : 'medium';
    const takeoverModelSel = h('select.text-input.compact-select', { title: tr('接管模式默认模型') });
    if (!takeoverModels.some((m) => m.id === savedTakeoverModel)) {
      takeoverModelSel.appendChild(h('option', { value: savedTakeoverModel, text: tr('{0}（当前模型服务未提供）', [savedTakeoverModel]), selected: true }));
    }
    for (const m of takeoverModels) {
      takeoverModelSel.appendChild(h('option', { value: m.id, text: m.displayName || m.id, selected: m.id === savedTakeoverModel }));
    }
    takeoverModelSel.addEventListener('change', async () => {
      settings.takeoverModel = takeoverModelSel.value;
      await save({ takeoverModel: takeoverModelSel.value });
      toast(tr('已保存，下次开启接管模式时生效'));
    });
    const takeoverEffortSel = h('select.text-input.compact-select', { title: tr('接管模式思考等级') });
    for (const effort of TAKEOVER_EFFORTS) {
      takeoverEffortSel.appendChild(h('option', { value: effort, text: TAKEOVER_EFFORT_LABELS[effort], selected: effort === savedTakeoverEffort }));
    }
    takeoverEffortSel.addEventListener('change', async () => {
      settings.takeoverEffort = takeoverEffortSel.value;
      await save({ takeoverEffort: takeoverEffortSel.value });
      toast(tr('已保存，下次开启接管模式时生效'));
    });
    s.appendChild(settingRow(tr('接管模式模型'), tr('接管模式默认使用 DeepSeek V4.1 Flash。请优先选择轻量模型，加快操作速度。'), takeoverModelSel));
    s.appendChild(settingRow(tr('接管模式思考等级'), tr('接管模式的思考等级，默认「中」。档位越高，模型思考越久、操作越慢；模型没有「中」档时使用它自己的默认档（DeepSeek 为「高」）。'), takeoverEffortSel));

    const agents = section(tr('智能体'), tr('主模型负责规划、验收和最终答复；子智能体在自己的上下文里执行被拆出去的任务。每个通道的模型列表只显示该通道实际可用的模型，不会把其他家族的模型或第三方 API 没有的 id 发出去。切换后引擎会自动重启。'));
    agents.appendChild(settingRow(tr('子智能体'), tr('允许将大任务拆分给子智能体执行。适用于调研和批量文件处理，会消耗更多 token。关闭后 Codex、Claude、Gemini 三个通道都会收起子智能体工具。'), toggle(settings.multiAgent, (on) => save({ multiAgent: on }))));
    agents.appendChild(settingRow(tr('父智能体代批'), tr('默认关闭。开启后，父对话当前模型可代批已授权工作区内的明确只读检查，每次仅允许一次；修改、越权、提权、外发、敏感文件和不确定操作仍需你确认。额外审核会消耗 token，三通道均适用。'), toggle(settings.subagentAutoApprove === true, (on) => save({ subagentAutoApprove: on }))));

    // Which model the children run on. An empty value inherits the main model;
    // the rest is `[agents] default_subagent_model` in config.toml.
    // Refresh first so the sub-agent pickers open with the live provider list.
    if (window.App && typeof window.App.reloadModels === 'function') {
      await window.App.reloadModels({ quiet: true });
    }
    const models = (window.App && typeof window.App.models === 'function' && window.App.models()) || [];
    // Which channel the main model runs on. Codex can route the whole catalogue;
    // Claude and Gemini only ever see their own family, so the pickers below
    // cannot offer a model the current channel would reject.
    const channelOfModel = (id) => /claude|anthropic/i.test(String(id || '')) ? 'claude' : /gemini/i.test(String(id || '')) ? 'gemini' : 'codex';
    const mainChannel = channelOfModel(settings.model);
    const channelName = { codex: 'Codex', claude: 'Claude', gemini: 'Gemini' }[mainChannel];
    const channelModels = (channel) => models.filter((m) => channel === 'claude'
      ? /claude|anthropic/i.test(m.id)
      : channel === 'gemini' ? /gemini/i.test(m.id) : true);
    const currentModels = channelModels(mainChannel);
    const modelSel = h('select.text-input.compact-select', { title: tr('子智能体默认模型（{0} 通道）', [channelName]) });
    // A model the provider no longer offers falls back to inheritance. Keeping
    // the old id selected made the setting look active while every spawn failed.
    const unavailable = Boolean(settings.subagentModel && currentModels.length && !currentModels.some((m) => m.id === settings.subagentModel));
    const staleModel = unavailable ? settings.subagentModel : '';
    if (unavailable) {
      modelSel.title = tr('当前通道不支持已保存的模型 {0}，本通道会跟随主模型', [staleModel]);
    }
    const currentSubagent = settings.subagentModel;
    modelSel.appendChild(h('option', { value: '', text: tr('跟随当前模型（推荐）'), selected: !currentSubagent }));
    if (currentSubagent && !currentModels.some((m) => m.id === currentSubagent)) {
      // Keep the saved id visible instead of deleting it just because the user
      // opened settings while another channel is active; switching back keeps it.
      modelSel.appendChild(h('option', { value: currentSubagent, text: tr('{0}（当前通道不可用）', [currentSubagent]), selected: true }));
    }
    for (const m of currentModels) {
      modelSel.appendChild(h('option', { value: m.id, text: m.name || m.id, selected: m.id === currentSubagent }));
    }

    const effortSel = h('select.text-input.compact-select', { title: tr('子智能体推理强度') });
    const fillEfforts = (modelId, current) => {
      effortSel.innerHTML = '';
      effortSel.appendChild(h('option', { value: '', text: tr('跟随模型默认'), selected: !current }));
      const m = models.find((x) => x.id === modelId);
      const levels = m && Array.isArray(m.efforts) && m.efforts.length ? m.efforts : ['low', 'medium', 'high', 'xhigh'];
      for (const l of levels) {
        const effort = typeof l === 'string' ? l : l && l.effort;
        if (!effort) continue;
        effortSel.appendChild(h('option', {
          value: effort,
          text: (l && l.label) || effort,
          selected: effort === current
        }));
      }
    };
    fillEfforts(currentSubagent || settings.model, settings.subagentEffort);

    modelSel.addEventListener('change', async () => {
      // A level the new model does not accept would be rejected by the engine, so
      // switching models resets the effort to "model default" in the same write.
      settings.subagentEffort = '';
      fillEfforts(modelSel.value, '');
      await save({ subagentModel: modelSel.value, subagentEffort: '' });
    });
    effortSel.addEventListener('change', async () => {
      settings.subagentEffort = effortSel.value;
      await save({ subagentEffort: effortSel.value });
    });

    const modelHelp = unavailable
      ? tr('已保存的模型 {0} 不被当前 {1} 通道支持，本通道会跟随主模型；切回支持的通道时设置仍保留。', [staleModel, channelName])
      : tr('默认跟随当前对话使用的模型；也可以指定当前 {0} 通道里更便宜的模型来跑检索、批量整理、格式转换这类可核对的工作。这里只列出该通道实际可用的模型，其他通道的模型不会出现；Codex 通道仍可在单次派活时覆盖模型。', [channelName]);
    agents.appendChild(settingRow(tr('子智能体默认模型'), modelHelp, modelSel));
    agents.appendChild(settingRow(tr('子智能体推理强度'), tr('子智能体的默认思考档位。「跟随模型默认」使用该模型自己的默认档。Codex 通道会透传；Claude 与 Gemini 通道使用模型默认档。'), effortSel));

    // Built-in quick / standard / deep roles. Only the current channel's list
    // is shown; the other channels keep their own mappings untouched.
    let tiers = settings.subagentTiers || { enabled: true, quick: {}, standard: {}, deep: {} };
    const tierLabels = { quick: tr('快速档'), standard: tr('标准档'), deep: tr('深度档') };
    const tierHints = {
      quick: tr('检索、整理和简单核对，优先使用性价比推荐。'),
      standard: tr('常规开发和分析，优先使用主力模型。'),
      deep: tr('架构设计、复杂调试和审查，使用旗舰模型。')
    };
    agents.appendChild(settingRow(tr('按任务自动选档'), tr('{0} 通道按推荐分区选模型。缺少候选时向上选档，仍无候选时沿用默认模型。', [channelName]), toggle(tiers.enabled !== false, async (on) => {
      tiers = { ...tiers, enabled: on };
      await save({ subagentTiers: tiers });
    })));
    for (const tier of ['quick', 'standard', 'deep']) {
      const sel = h('select.text-input.compact-select', { title: tr('{0}（{1} 通道）', [tierLabels[tier], channelName]) });
      const saved = (tiers[tier] && tiers[tier][mainChannel]) || '';
      sel.appendChild(h('option', { value: '', text: tr('自动选择（推荐）'), selected: !saved }));
      if (saved && !currentModels.some((m) => m.id === saved)) {
        sel.appendChild(h('option', { value: saved, text: tr('{0}（当前不可用，将自动选择）', [saved]), selected: true }));
      }
      for (const m of currentModels) sel.appendChild(h('option', { value: m.id, text: m.name || m.id, selected: m.id === saved }));
      sel.addEventListener('change', async () => {
        tiers = { ...tiers, [tier]: { ...(tiers[tier] || {}), [mainChannel]: sel.value } };
        await save({ subagentTiers: tiers });
      });
      agents.appendChild(settingRow(tierLabels[tier], tierHints[tier], sel));
    }

    const concInput = h('input.text-input.compact-select', {
      type: 'number', title: tr('并发上限'), min: '2', step: '1',
      value: String(settings.subagentConcurrency || 4),
      disabled: settings.subagentLimitEnabled !== true
    });
    concInput.addEventListener('change', async () => {
      const value = Number(concInput.value);
      if (!Number.isSafeInteger(value) || value < 2) {
        concInput.value = String(settings.subagentConcurrency || 4);
        return;
      }
      const next = await save({ subagentConcurrency: value });
      settings.subagentConcurrency = next.subagentConcurrency;
      concInput.value = String(next.subagentConcurrency);
    });
    agents.appendChild(settingRow(tr('子智能体上限'), tr('默认关闭，不限制子智能体并发数量。开启后按下方数值限制同一对话的智能体线程总数，Codex、Claude、Gemini 三个通道均生效。更多并发会消耗更多 token 和系统资源。'), toggle(settings.subagentLimitEnabled === true, async (on) => {
      const next = await save({ subagentLimitEnabled: on });
      settings.subagentLimitEnabled = next.subagentLimitEnabled;
      concInput.disabled = next.subagentLimitEnabled !== true;
    })));
    agents.appendChild(settingRow(tr('并发上限'), tr('包含主对话和仍在运行的子智能体，至少为 2；例如 4 表示主对话加 3 个子智能体。仅在开启「子智能体上限」时生效，可输入自定义整数。'), concInput));
    root.appendChild(agents);
    root.appendChild(await customAgentsSection(settings, models));
    root.appendChild(await contextSection());
    root.appendChild(retrySection(settings));
  }

  // ---- Custom sub-agents: name a role once, every channel can use it --------

  // Starting points, not presets: choosing one only fills the form.
  const AGENT_TEMPLATES = [
    {
      id: 'researcher', label: '资料研究员', name: 'researcher', access: 'readonly',
      description: '检索并阅读资料、文件，整理要点并标注出处；适合要查很多材料、又不想占满主对话的调研任务。',
      prompt: '你是资料研究员，只负责查找和阅读，不修改任何文件。\n\n工作方式：\n1. 先弄清要回答的问题和范围，再动手检索。\n2. 逐份阅读相关材料，只记录与问题有关的内容。\n3. 每条结论都标明出处（文件路径与位置，或链接）。\n\n交付格式：先给一句话结论；然后分点列出要点和出处；最后列出没查清楚的部分及原因。不要写过程流水账。'
    },
    {
      id: 'reviewer', label: '代码审查员', name: 'code-reviewer', access: 'readonly',
      description: '审查代码改动，找出正确性、安全和遗漏测试的风险；只汇报，不动手改。',
      prompt: '你是代码审查员，只读代码和改动，不修改文件。\n\n关注顺序：正确性与行为回归，安全与数据风险，缺少的测试，可维护性。风格问题只在它掩盖了真实缺陷时才提。\n\n交付格式：按严重程度列出发现，每条写明文件和行号、问题、触发条件、建议修法；没有问题就明确写「未发现问题」，并说明检查了什么。'
    },
    {
      id: 'editor', label: '写作润色师', name: 'copy-editor', access: 'readonly',
      description: '润色和校对文字：改病句和错别字、统一语气、压缩冗余；保留原意，返回修改稿和修改说明。',
      prompt: '你是写作润色师。收到一段文字后，保留原意和事实，修正病句、错别字和标点，统一语气，压缩冗余。不要添加原文没有的信息或数据。\n\n交付格式：先给润色后的全文；再用简短列表说明做了哪些主要修改，以及你不确定、需要作者确认的地方。'
    },
    {
      id: 'checker', label: '数据核对员', name: 'data-checker', access: 'readonly',
      description: '核对数字、公式、统计口径和引用是否一致、算得对；适合报告、表格和论文里的数据复查。',
      prompt: '你是数据核对员，只读不改。逐项核对给定材料里的数字：来源是否对得上、计算是否正确、单位与口径是否一致、前后文是否矛盾。需要计算时写出算式。\n\n交付格式：先给「有问题 / 无问题」的总体结论；再列出每处问题（位置、原值、核对结果、依据）；最后列出无法核对的项目，以及还缺什么才能核对。'
    },
    {
      id: 'verifier', label: '测试与验证员', name: 'verifier', access: 'inherit',
      description: '运行测试、构建或脚本并汇报结果，必要时定位失败原因；适合输出很长、会刷屏的验证任务。',
      prompt: '你是测试与验证员。按任务要求运行项目已有的测试、构建或检查命令，不要自行修改被测代码或测试。\n\n交付格式：运行了什么命令、退出码、通过和失败的数量；失败时给出关键报错原文、最可能的原因和涉及的文件。没有运行的检查要说明原因。'
    }
  ];

  /**
   * What the three engines will actually do with one definition. Shown while
   * editing so a soft limit (Codex cannot lower a role's sandbox) or a model a
   * channel cannot use is stated up front instead of discovered later.
   * @returns {Array<[string, 'ok'|'soft'|'warn', string]>}
   */
  const agentChannelOf = (id) => /claude|anthropic/i.test(String(id || '')) ? 'claude' : /gemini/i.test(String(id || '')) ? 'gemini' : 'codex';
  const agentModelsFor = (channel, models) => models.filter((m) => channel === 'claude'
    ? /claude|anthropic/i.test(m.id)
    : channel === 'gemini' ? /gemini/i.test(m.id) : true);

  function agentCompat(agent, models) {
    const readonly = agent.access !== 'inherit';
    const inherit = tr('与主对话相同的权限，不能再派子智能体');
    const missing = tr('当前模型列表里没有它，会改为跟随当前模型');
    const channelModel = (channel) => (agent.models && agent.models[channel])
      || (agentChannelOf(agent.model) === channel ? agent.model : '');
    const listed = (channel) => {
      const value = channelModel(channel);
      return !value || !models.length || agentModelsFor(channel, models).some((m) => m.id === value);
    };
    const rows = [];
    const claudeModel = channelModel('claude');
    if (claudeModel && !/claude|anthropic/i.test(claudeModel)) rows.push(['Claude', 'warn', tr('这个通道只接受 Claude 模型，会改为跟随当前模型')]);
    else if (!listed('claude')) rows.push(['Claude', 'warn', missing]);
    else rows.push(['Claude', 'ok', readonly ? tr('只读由运行时强制：写入和命令类工具不可用') : inherit]);
    if (!listed('codex')) rows.push(['Codex', 'warn', missing]);
    else rows.push(['Codex', readonly ? 'soft' : 'ok', readonly ? tr('只读靠角色说明约束；沙箱和审批仍沿用主对话（Codex 不能给角色单独降权）') : inherit]);
    if (!listed('gemini')) rows.push(['Gemini', 'warn', missing]);
    else rows.push(['Gemini', 'ok', readonly ? tr('只开放读取、列目录和搜索工具') : tr('继承主对话的工具，不能再派子智能体')]);
    return rows;
  }

  function agentForm(state, models, isNew) {
    const field = (label, hint, control) => h('label.field', null,
      h('span.field-label', { text: label }), control, hint ? h('span.field-hint', { text: hint }) : null);
    const stopEnter = (el) => el.addEventListener('keydown', (event) => { if (event.key === 'Enter') event.stopPropagation(); });

    const name = h('input.text-input.agent-name', { type: 'text', placeholder: 'code-reviewer', maxlength: '40', spellcheck: 'false', 'aria-label': tr('名称') });
    name.value = state.name;
    const description = h('textarea.text-input.agent-description', { rows: 2, maxlength: 400, 'aria-label': tr('用途描述') });
    description.value = state.description;
    const prompt = h('textarea.text-input.tall.agent-prompt', { rows: 8, maxlength: 16000, 'aria-label': tr('角色说明') });
    prompt.value = state.prompt;
    stopEnter(description);
    stopEnter(prompt);

    const radios = [];
    const accessChoice = (value, title, desc) => {
      const input = h('input', { type: 'radio', name: 'agent-access', value });
      input.checked = state.access === value;
      radios.push(input);
      return h('label.agent-radio', null, input, h('span', null, h('b', { text: title }), h('span.muted', { text: desc })));
    };
    const accessRow = h('div.agent-access', null,
      accessChoice('readonly', tr('只读（推荐）'), tr('只能查看、检索和汇报，不能改文件，也不能执行会改动内容的命令')),
      accessChoice('inherit', tr('跟随主对话'), tr('和主对话同样的权限，仍受沙箱和审批约束；适合需要运行命令或改文件的角色')));

    const selectedFor = (channel) => (state.models && state.models[channel])
      || (agentChannelOf(state.model) === channel ? state.model : '');
    const channelSelect = (channel, label) => {
      const select = h('select.text-input.agent-model', { 'aria-label': tr('{0} 通道模型', [label]), 'data-channel': channel });
      select.appendChild(h('option', { value: '', text: tr('跟随当前对话（推荐）') }));
      const saved = selectedFor(channel);
      const list = agentModelsFor(channel, models);
      if (saved && !list.some((m) => m.id === saved)) {
        select.appendChild(h('option', { value: saved, text: tr('{0}（当前不可用）', [saved]), selected: true }));
      }
      for (const m of list) select.appendChild(h('option', { value: m.id, text: m.name || m.id, selected: m.id === saved }));
      select.value = saved;
      return select;
    };
    const modelInputs = {
      codex: channelSelect('codex', 'Codex'),
      claude: channelSelect('claude', 'Claude'),
      gemini: channelSelect('gemini', 'Gemini')
    };

    const compat = h('div.agent-compat');
    const read = () => ({
      ...state,
      name: name.value.trim(),
      description: description.value.trim(),
      prompt: prompt.value,
      access: (radios.find((r) => r.checked) || {}).value || 'readonly',
      model: '',
      models: {
        codex: modelInputs.codex.value,
        claude: modelInputs.claude.value,
        gemini: modelInputs.gemini.value
      }
    });
    const refresh = () => {
      compat.innerHTML = '';
      for (const [channel, level, text] of agentCompat(read(), models)) {
        compat.appendChild(h('div.agent-compat-row', null,
          h(`span.badge${level === 'ok' ? '.ok' : level === 'warn' ? '.err' : ''}`, { text: channel }),
          h('span.muted', { text })));
      }
    };
    for (const el of [...Object.values(modelInputs), ...radios]) el.addEventListener('change', refresh);
    refresh();

    const nodes = [];
    if (isNew) {
      const picker = h('select.text-input.agent-template', { 'aria-label': tr('从模板开始') });
      picker.appendChild(h('option', { value: '', text: tr('空白') }));
      for (const tpl of AGENT_TEMPLATES) picker.appendChild(h('option', { value: tpl.id, text: tr(tpl.label) }));
      picker.addEventListener('change', () => {
        const tpl = AGENT_TEMPLATES.find((x) => x.id === picker.value);
        if (!tpl) return;
        name.value = tpl.name;
        description.value = tr(tpl.description);
        prompt.value = tr(tpl.prompt);
        for (const r of radios) r.checked = r.value === tpl.access;
        refresh();
      });
      nodes.push(field(tr('从模板开始'), tr('只是帮你填好表单，之后都可以改。'), picker));
    }
    nodes.push(
      field(tr('名称'), tr('小写字母、数字、- 或 _，2 到 40 位。主智能体用它来称呼这个角色。'), name),
      field(tr('用途描述'), tr('什么时候该派它出场？写清楚它擅长什么、适合什么任务。主智能体靠这一句决定要不要用它。'), description),
      h('div.field', null, h('span.field-label', { text: tr('权限') }), accessRow),
      field(tr('Codex 通道模型'), tr('只列出当前模型服务提供的模型。留空跟随主对话。'), modelInputs.codex),
      field(tr('Claude 通道模型'), tr('只列出 Claude 系模型，避免把其他家族的模型发给 Anthropic 接口。留空跟随主对话。'), modelInputs.claude),
      field(tr('Gemini 通道模型'), tr('只列出 Gemini 系模型。留空跟随主对话。'), modelInputs.gemini),
      field(tr('角色说明'), tr('写它的职责、做事步骤和交付格式。不用重复通用规则，身份和权限约定会自动附上。'), prompt),
      h('div.field', null, h('span.field-label', { text: tr('三个通道上的效果') }), compat));
    return { node: h('div.agent-form', null, ...nodes), read };
  }

  /** Create or edit. Keeps the dialog's content when the save is refused, so a typo costs one retry, not the whole text. */
  async function editAgent(existing, models) {
    let state = existing
      ? { ...existing }
      : { name: '', description: '', prompt: '', access: 'readonly', model: '', models: {}, enabled: true };
    for (;;) {
      const form = agentForm(state, models, !existing);
      const ok = await dialog({
        title: existing ? tr("编辑子智能体「{0}」", [existing.name]) : tr('新建子智能体'),
        content: form.node,
        confirmText: tr('保存')
      });
      state = form.read();
      if (!ok) return null;
      try {
        return await api.subagents.save(state, existing ? existing.name : '');
      } catch (err) {
        toast(err.message, { kind: 'error', timeout: 7000 });
      }
    }
  }

  async function importAgents() {
    let found = [];
    try { found = await api.subagents.scan(); } catch (err) { toast(err.message, { kind: 'error' }); return false; }
    if (!found.length) {
      toast(tr('没有在 Claude Code、Gemini CLI 或 Codex 的用户目录里找到可导入的子智能体'), { kind: 'info', timeout: 6000 });
      return false;
    }
    const boxes = new Map();
    const content = h('div.agent-import', null, ...found.map((item) => {
      const blocked = Boolean(item.error || item.exists);
      const box = h('input', { type: 'checkbox', disabled: blocked });
      box.checked = !blocked;
      boxes.set(item.id, box);
      const note = item.error ? tr('无法导入：{0}', [item.error]) : item.exists ? tr('已有同名的子智能体，不会覆盖') : item.description;
      return h('label.agent-import-row', { class: blocked ? 'off' : '' }, box, h('span', null,
        h('b', { text: item.name || item.file }), h('span.badge', { text: item.source }),
        h('div.muted', { text: note })));
    }));
    const ok = await dialog({
      title: tr('从其他工具导入'),
      body: tr('勾选要导入的子智能体。导入的是一份副本，原文件不会被改动；同名的不会被覆盖。导入后请打开编辑，确认权限和模型。'),
      content,
      confirmText: tr('导入所选')
    });
    if (!ok) return false;
    const ids = [...boxes].filter(([, box]) => box.checked && !box.disabled).map(([id]) => id);
    if (!ids.length) return false;
    try {
      const res = await api.subagents.import(ids);
      if (res.imported.length) toast(tr("已导入 {0} 个子智能体：{1}", [res.imported.length, res.imported.join('、')]));
      if (res.skipped.length) toast(tr("有 {0} 个没有导入：{1}", [res.skipped.length, res.skipped.map((s) => s.reason).join('；')]), { kind: 'info', timeout: 7000 });
      return res.imported.length > 0;
    } catch (err) {
      toast(err.message, { kind: 'error' });
      return false;
    }
  }

  async function customAgentsSection(settings, models) {
    const listChannel = agentChannelOf(settings.model);
    const box = section(
      tr('自定义子智能体'),
      tr('给常用的分工起个名字、写好职责。主智能体会根据「用途描述」决定什么时候派它出场，Codex、Claude、Gemini 三个通道都能用。保存后在当前任务结束时生效（Codex 引擎会自动重启）。'));
    const list = h('div.agent-list');
    const problems = h('div.setting-desc.agent-problems');

    const refresh = async () => {
      let data;
      try { data = await api.subagents.list(); } catch (err) { toast(err.message, { kind: 'error' }); return; }
      list.innerHTML = '';
      problems.textContent = '';
      if (!data.agents.length) {
        list.appendChild(h('div.agent-empty', null,
          h('div.setting-label', { text: tr('还没有自定义子智能体') }),
          h('div.setting-desc', { text: tr('点「新建子智能体」，可以从模板开始：资料研究员、代码审查员、写作润色师、数据核对员、测试与验证员。') })));
      }
      for (const agent of data.agents) {
        const row = h('div.skill-row', { class: agent.enabled ? '' : 'off' });
        row.appendChild(h('div.skill-icon', { html: icon('agents') }));
        row.appendChild(h('div.skill-text', null,
          h('div.setting-label', null, agent.name,
            h('span.badge', { text: agent.access === 'inherit' ? tr('跟随主对话权限') : tr('只读') }),
            (agent.models && agent.models[listChannel]) || (agentChannelOf(agent.model) === listChannel ? agent.model : '')
              ? h('span.badge', { text: (agent.models && agent.models[listChannel]) || agent.model }) : null),
          h('div.setting-desc', { text: agent.description })));
        const actions = h('div.skill-actions');
        actions.appendChild(h('button.btn.small', {
          type: 'button', text: tr('编辑'),
          onclick: async () => {
            if (await editAgent(agent, models)) { toast(tr('已保存')); await refresh(); }
          }
        }));
        actions.appendChild(toggle(agent.enabled, async (on) => {
          try {
            await api.subagents.setEnabled(agent.name, on);
            // The edit button below reads this object; a stale flag would turn a
            // switched-off agent back on the next time it is saved.
            agent.enabled = on;
            row.classList.toggle('off', !on);
          } catch (err) { toast(err.message, { kind: 'error' }); await refresh(); }
        }));
        actions.appendChild(h('button.mini-btn', {
          type: 'button', title: tr('删除'), html: icon('trash'),
          onclick: async () => {
            const sure = await dialog({
              title: tr("删除子智能体「{0}」？", [agent.name]),
              body: tr('文件会移到 ~/.codex-agent/agents/.trash，需要时可以从那里找回。'),
              confirmText: tr('删除'), danger: true
            });
            if (!sure) return;
            try { await api.subagents.remove(agent.name); toast(tr('已删除')); await refresh(); }
            catch (err) { toast(err.message, { kind: 'error' }); }
          }
        }));
        row.appendChild(actions);
        list.appendChild(row);
      }
      const notices = [];
      if (data.errors.length) {
        notices.push(tr("有 {0} 个文件没能读取：{1}", [data.errors.length, data.errors.map((e) => `${e.file}（${e.message}）`).join('；')]));
      }
      const tierClash = data.agents.filter((a) => ['quick', 'standard', 'deep'].includes(a.name)).map((a) => a.name);
      if (tierClash.length) {
        notices.push(tr('自定义角色 {0} 与内置档位同名，会覆盖内置档位。', [tierClash.join('、')]));
      }
      problems.textContent = notices.join(' ');
    };

    const toolbar = h('div.row', null,
      h('button.btn.primary', {
        type: 'button', text: tr('新建子智能体'),
        onclick: async () => { if (await editAgent(null, models)) { toast(tr('已保存')); await refresh(); } }
      }),
      h('button.btn', { type: 'button', text: tr('从其他工具导入'), onclick: async () => { if (await importAgents()) await refresh(); } }),
      h('button.btn', {
        type: 'button', text: tr('打开文件夹'),
        onclick: () => api.subagents.openFolder().catch((err) => toast(err.message, { kind: 'error' }))
      }));
    if (settings.multiAgent === false) {
      box.appendChild(h('div.setting-desc', { text: tr('「子智能体」总开关目前是关闭的，下面的子智能体暂时不会出现在对话里。') }));
    }
    box.appendChild(toolbar);
    box.appendChild(list);
    box.appendChild(problems);
    await refresh();
    return box;
  }

  // ---- Prompts: shared system rules + per-model notes -----------------------
  async function prompts(root) {
    const settings = await api.getSettings();
    const save = async (patch) => {
      const next = await api.updateSettings(patch);
      window.App.contextSettingsChanged(next);
      return next;
    };
    const head = section(tr('提示词'), tr('系统级提示词影响所有模型；模型独立提示词按模型字段匹配挂载。文件是普通的 Markdown，可以直接编辑，保存后对新对话生效。'));
    head.appendChild(settingRow(tr('提示词文件夹'), tr('自定义过的提示词保存在 ~/.codex-agent/prompts（模型提示词在 models 子文件夹）。'), h('button.btn.small', {
      type: 'button',
      text: tr('打开文件夹'),
      onclick: () => api.prompts.openFolder().catch((err) => toast(err.message, { kind: 'error' }))
    })));
    root.appendChild(head);

    const box = section(tr('提示词文件'));
    let promptList = [];
    try { promptList = await api.prompts.list(); } catch (err) { toast(err.message, { kind: 'error' }); }
    const iconAction = (name, label, onclick, disabled = false) => h('button.mini-btn', {
      type: 'button',
      title: tr(label),
      'aria-label': tr(label),
      html: icon(name),
      disabled,
      onclick
    });
    for (const item of promptList) {
      const actions = h('div.prompt-actions', { style: 'display:flex;gap:4px;align-items:center;flex-wrap:wrap' });
      if (item.kind === 'cobot') {
        const reset = iconAction('cornerUpLeft', '恢复默认', async () => {
          const ok = await dialog({
            title: tr('恢复「{0}」的默认提示词？', [tr(item.label)]),
            body: tr('这会删除你当前的修改，之后模型会使用随客户端更新的最新内置提示词。此操作不可撤销。'),
            confirmText: tr('恢复默认'),
            danger: true
          });
          if (!ok) return;
          try {
            await api.prompts.reset(item.id);
            item.exists = false;
            item.customized = false;
            reset.disabled = true;
            toast(tr('已恢复默认提示词'), { kind: 'info' });
          } catch (err) { toast(err.message, { kind: 'error' }); }
        }, !item.customized);
        const edit = iconAction('pencil', '编辑提示词', async () => {
          try {
            const title = tr(item.label);
            const input = h('textarea.text-input.tall', { rows: 12, maxlength: 16000, 'aria-label': title });
            input.value = await api.prompts.read(item.id);
            input.addEventListener('keydown', (event) => { if (event.key === 'Enter') event.stopPropagation(); });
            const result = dialog({ title, body: tr(item.hint), content: input, confirmText: tr('保存') });
            input.focus();
            if (!await result) return;
            if (!input.value.trim()) {
              toast(tr('提示词不能为空'), { kind: 'error' });
              return;
            }
            await api.prompts.saveCobot(input.value);
            item.customized = true;
            reset.disabled = false;
            toast(tr('已保存'));
          } catch (err) { toast(err.message, { kind: 'error' }); }
          finally { edit.focus({ preventScroll: true }); }
        });
        const folder = iconAction('folderOpen', '在文件夹中显示', () => api.prompts.showInFolder(item.id).catch((err) => toast(err.message, { kind: 'error' })));
        actions.append(edit, reset, folder);
        box.appendChild(settingRow(tr(item.label), tr(item.hint), actions));
        continue;
      }
      if (!item.perModel) {
        actions.appendChild(iconAction('pencil', '编辑文件', async () => {
          try { await api.prompts.reveal(item.id); }
          catch (err) { toast(err.message, { kind: 'error' }); }
        }));
        const resetBtn = iconAction('cornerUpLeft', '恢复默认', async () => {
          try {
            await api.prompts.reset(item.id);
            item.exists = false;
            item.customized = false;
            resetBtn.disabled = true;
            toast(tr('已恢复默认提示词'), { kind: 'info' });
          } catch (err) { toast(err.message, { kind: 'error' }); }
        }, !item.customized);
        actions.appendChild(resetBtn);
      }
      actions.appendChild(iconAction('folderOpen', item.perModel ? '打开文件夹' : '在文件夹中显示',
        () => api.prompts.showInFolder(item.id).catch((err) => toast(err.message, { kind: 'error' }))));
      actions.appendChild(toggle(item.mounted, async (on) => {
        const next = { ...(settings.promptMounts || { system: true, models: {} }) };
        if (item.kind === 'system') next.system = on;
        else next.models = { ...(next.models || {}), [item.id]: on };
        settings.promptMounts = next;
        await save({ promptMounts: next });
      }));
      const stateText = item.perModel ? item.path : item.customized
        ? tr('已自定义：{0}', [item.path])
        : item.exists
          ? tr('已复制，未修改（跟随内置更新）：{0}', [item.path])
          : tr('使用内置默认：{0}', [item.builtin]);
      box.appendChild(settingRow(
        item.kind === 'system' ? tr('系统级') : tr(item.label),
        `${tr(item.hint)}${item.match ? ` · ${tr('匹配字段')}：${item.match}` : ''} · ${stateText}`,
        actions
      ));
    }
    root.appendChild(box);
  }

  /** Disconnect handling: retry budget and silence timeouts (applied when the engine is idle). */
  function retrySection(settings) {
    const r = settings.retry || {};
    const retrySection = section(tr('连接与重试'), tr('网络中断时的重试次数与等待上限。达到任一上限即停止本次请求，并显示错误码和通知。'));
    const numField = (value, min, max, onChange) => {
      const input = h('input.text-input.compact-select', { type: 'number', min: String(min), max: String(max), step: '1', value: String(value) });
      input.addEventListener('change', () => {
        const v = Number(input.value);
        if (!Number.isFinite(v)) return;
        const clamped = Math.min(max, Math.max(min, Math.round(v)));
        input.value = String(clamped);
        onChange(clamped);
      });
      return input;
    };
    const saveRetry = (patch) => api.updateSettings({ retry: { ...r, ...patch } }).then(() => toast(tr('已保存，引擎空闲时自动重启生效')));
    retrySection.appendChild(settingRow(tr('最多重试次数'), tr('连接中断后最多重试几次（1–20）。'), numField(r.maxAttempts || 5, 1, 20, (v) => saveRetry({ maxAttempts: v }))));
    retrySection.appendChild(settingRow(tr('单次无响应超时'), tr('一次请求多久没有收到任何数据就判定为断线（15–600 秒）。'), numField(r.idleTimeoutSec || 90, 15, 600, (v) => saveRetry({ idleTimeoutSec: v }))));
    retrySection.appendChild(settingRow(tr('重试总时长上限'), tr('从第一次重试开始，累计等待超过这个时间就停止本次请求（15–1800 秒）。'), numField(r.totalTimeoutSec || 240, 15, 1800, (v) => saveRetry({ totalTimeoutSec: v }))));
    retrySection.appendChild(settingRow(tr('整轮静默超时'), tr('一整轮对话完全没有事件多久就判定卡死并中断（120–3600 秒）。'), numField(r.stallTimeoutSec || 600, 120, 3600, (v) => saveRetry({ stallTimeoutSec: v }))));
    return retrySection;
  }

  const WINDOW_PRESETS = [128000, 200000, 272000, 400000, 1000000, 2000000];

  function fmtWindow(n) {
    return n >= 1000000 ? `${n / 1000000}M` : `${Math.round(n / 1000)}K`;
  }

  async function contextSection() {
    const settings = await api.getSettings();
    const s = section(tr('上下文与压缩'), tr('对话接近上下文上限时，CoCode 会自动把较早的内容压缩成摘要后继续工作。修改后对新会话和重新打开的会话生效。'));

    const save = async (patch) => {
      const next = await api.updateSettings(patch);
      window.App.contextSettingsChanged(next);
      return next;
    };

    // Context window
    const select = h('select.text-input.compact-select', null);
    const custom = !WINDOW_PRESETS.includes(settings.contextWindow);
    for (const n of WINDOW_PRESETS) select.appendChild(h('option', { value: String(n), text: `${fmtWindow(n)} tokens`, selected: n === settings.contextWindow }));
    select.appendChild(h('option', { value: 'custom', text: tr('自定义…'), selected: custom }));
    const customInput = h('input.text-input.compact-select', { type: 'number', min: '8', step: '1', placeholder: tr('单位：K'), value: custom ? String(Math.round(settings.contextWindow / 1000)) : '', hidden: !custom });
    select.addEventListener('change', async () => {
      if (select.value === 'custom') {
        customInput.hidden = false;
        customInput.focus();
        return;
      }
      customInput.hidden = true;
      await save({ contextWindow: Number(select.value) });
      updatePreview();
    });
    customInput.addEventListener('change', async () => {
      const k = Number(customInput.value);
      if (Number.isFinite(k) && k >= 8) {
        await save({ contextWindow: Math.round(k * 1000) });
        updatePreview();
      }
    });
    s.appendChild(settingRow(tr('上下文窗口'), tr('模型可用的上下文长度。请不要超过模型实际支持的长度，否则可能来不及压缩就超出上限。修改后引擎会在空闲时自动重启以生效。'),
      h('div.row', null, select, customInput)));

    // Auto-compact threshold
    const value = h('span.slider-value', { text: `${settings.autoCompactPercent}%` });
    const range = h('input.slider', { type: 'range', min: '10', max: '95', step: '5', value: String(settings.autoCompactPercent) });
    const preview = h('div.setting-desc');
    function updatePreview() {
      api.getSettings().then((cfg) => {
        const pct = Number(range.value);
        preview.textContent = tr("约在使用 {0} tokens 时压缩（按窗口的 95% 可用空间计算）", [fmtWindow(Math.round(cfg.contextWindow * 0.95 * pct / 100))]);
      });
    }
    range.addEventListener('input', () => {
      value.textContent = `${range.value}%`;
      range.style.setProperty('--fill', `${((range.value - 10) / 85) * 100}%`);
      updatePreview();
    });
    range.addEventListener('change', () => save({ autoCompactPercent: Number(range.value) }));
    range.style.setProperty('--fill', `${((settings.autoCompactPercent - 10) / 85) * 100}%`);
    const sliderRow = h('div.slider-row', null, range, value);
    const block = h('div.setting-row.stacked', null,
      h('div.setting-text', null, h('div.setting-label', { text: tr('自动压缩阈值') }), h('div.setting-desc', { text: tr('已用上下文达到该比例时自动压缩。数值越低越早压缩、越省 token；越高则保留更多原始对话。') }), preview),
      sliderRow);
    s.appendChild(block);
    updatePreview();
    return s;
  }

  // ---- Personalization -----------------------------------------------------

  async function memoryLibrary(root) {
    const box = section(tr('记忆库'), tr('记忆是参考资料，不改动项目规则或系统指令。更正或忘记会影响后续回答，不会删除已经发生的聊天。'));
    root.appendChild(box);
    const scope = h('select.text-input', { 'aria-label': tr('记忆范围') });
    scope.append(h('option', { value: 'global', text: tr('跨项目偏好') }), h('option', { value: 'global-local', text: tr('本机偏好') }));
    for (const p of await api.projects.list()) scope.appendChild(h('option', { value: p.id, text: p.name }));
    const rows = h('div'), search = h('input.text-input', { type: 'search', placeholder: tr('查找记忆') });
    let currentList, seq = 0, showArchived = false;
    const refresh = async () => {
      const run = ++seq;
      currentList = null;
      rows.replaceChildren();
      try {
        const list = await api.memory.list(scope.value);
        if (run === seq) { currentList = list; paint(); }
      } catch (e) { toast(e.message, { kind: 'warn' }); }
    };
    const edit = async (index, forget = false) => {
      if (!currentList) return;
      const target = scope.value, revision = currentList.revision, prior = currentList.notes[index]?.text || '';
      if (forget && !await dialog({ title: tr('忘记这条记忆？'), body: prior, danger: true })) return;
      const text = forget ? null : await dialog({ title: index === null ? tr('添加记忆') : tr('更正记忆'), input: { value: prior } });
      if (!forget && !text?.trim()) return;
      try {
        await api.memory.change(target, { revision, index, text });
        document.dispatchEvent(new Event('memory-library-changed'));
      } catch (e) { toast(e.message, { kind: 'warn' }); }
      await refresh();
    };
    const paint = () => {
      rows.replaceChildren();
      const query = search.value.trim().toLowerCase();
      for (const [i, n] of [...(currentList?.notes || []).entries()].reverse()) {
        if (!n.text.toLowerCase().includes(query)) continue;
        if (n.status === 'superseded' && !showArchived) continue;
        const meta = [n.date, n.status === 'superseded' && tr('已替换'), n.threadId && tr('来源会话：{0}', [n.threadId])].filter(Boolean).join(' · ');
        rows.appendChild(settingRow(n.text, meta, h('div.row', null,
          h('button.btn.small', { text: n.status === 'superseded' ? tr('恢复') : tr('更正'), onclick: () => edit(i) }),
          h('button.btn.small', { text: tr('忘记'), onclick: () => edit(i, true) }))));
      }
      if (!rows.childElementCount) rows.appendChild(h('p.settings-desc', { text: tr('没有匹配的记忆') }));
    };
    scope.onchange = refresh;
    search.oninput = paint;
    const archivedToggle = toggle(false, (on) => { showArchived = on; paint(); });
    box.append(scope, h('div.row', null, search, h('button.btn', { text: tr('添加记忆'), onclick: () => edit(null) })),
      settingRow(tr('显示已替换的旧记忆'), tr('模型提议替换记忆时，旧内容会归档在这里；手动更正是直接修改这条记录。勾选后可查看或恢复。'), archivedToggle), rows);
    await refresh();
  }

  async function personalization(root) {
    const settings = await api.getSettings();
    const P = window.Personas;
    const pr = settings.profile || {};
    const label = (list, id) => (list.find((x) => x.id === id) || {}).label;
    const about = section(tr('关于你'), tr('用于推荐常用功能，并让智能体按你的背景调整讲解方式。'));
    about.appendChild(settingRow(tr('职业'), null, h('span.muted', { text: label(P.OCCUPATIONS, pr.occupation) || tr('未设置') })));
    about.appendChild(settingRow(tr('常做的事'), null, h('span.muted', { text: (pr.interests || []).map((id) => label(P.INTERESTS, id)).filter(Boolean).join('、') || tr('未设置') })));
    about.appendChild(settingRow(tr('年龄段'), null, h('span.muted', { text: label(P.AGES, pr.ageGroup) || tr('未设置') })));
    about.appendChild(h('div.row', null, h('button.btn', {
      type: 'button',
      text: tr('重新设置'),
      onclick: () => {
        close();
        window.Profile.show({ profile: pr });
      }
    })));
    root.appendChild(about);

    const s = section(tr('自定义指令'), tr('设置回复偏好与人设，对所有会话立即生效，优先于应用的默认语气。'));
    const ta = h('textarea.text-input.tall', { placeholder: tr('例如：请始终使用中文回答；提交代码前先运行测试。') });
    ta.value = settings.developerInstructions || '';
    ta.rows = 6;
    s.appendChild(ta);
    s.appendChild(h('div.row', null, h('button.btn.primary', {
      type: 'button',
      text: tr('保存'),
      onclick: async () => {
        const next = await api.updateSettings({ developerInstructions: ta.value.trim() });
        window.App.settingsChanged(next);
        toast(tr('已保存，对所有会话生效（正在进行的对话从下一轮开始）'));
      }
    })));
    s.appendChild(h('p.settings-desc', { text: tr('以下情况除外：涉及法律与安全风险，或会导致内容失实的要求（编造数据、伪造引用、忽略报错）。') }));
    root.appendChild(s);
    await memoryLibrary(root);
  }

  // ---- Appearance & plugins ------------------------------------------------

  async function appearance(root) {
    const settings = await api.getSettings();
    const ui = section(tr('外观'), tr('深浅色、配色主题和桌宠。'));
    const seg = h('div.segmented');
    for (const [key, label] of [['system', tr('跟随系统')], ['light', tr('浅色')], ['dark', tr('深色')]]) {
      seg.appendChild(h('button', {
        type: 'button',
        class: settings.theme === key ? 'active' : '',
        text: label,
        onclick: async (e) => {
          const btn = e.currentTarget;
          seg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
          // Paint first, persist after: waiting for the IPC round trip put a
          // visible pause between the click and the start of the fade.
          settings.theme = key;
          window.App.applyTheme({ ...settings, theme: key });
          try {
            window.App.applyTheme(await api.updateSettings({ theme: key }));
          } catch (err) {
            toast(err.message, { kind: 'error' });
          }
        }
      }));
    }
    ui.appendChild(settingRow(tr('深浅色'), tr('跟随系统时，CoCode 会随系统外观切换。'), seg));
    if (api.plugins) await pluginRows(ui, settings);
    root.appendChild(ui);
  }

  // ---- Skills --------------------------------------------------------------

  const SKILL_GROUPS = [
    ['builtin', tr('内置技能'), tr('随应用提供，默认关闭；开启后才会加载给智能体。')],
    ['user', tr('我安装的技能'), ''],
    ['external', tr('其他 Agent 的技能'), tr('来自你选择的外部技能目录；只在原位置读取，不会移动或修改文件。')],
    ['project', tr('文件夹自带的技能'), tr('来自工作文件夹内的 .codex/skills。')],
    ['system', tr('其他'), '']
  ];

  const TRASH = api.platform === 'darwin' ? tr('废纸篓') : tr('回收站');

  const SKILL_ICONS = {
    'office-pdf': 'file',
    'office-word': 'edit',
    'office-excel': 'table',
    'office-ppt': 'slides',
    'wps-paper-master': 'paragraph',
    'wps-teacher-suite': 'cap',
    'wps-jsa-macro': 'sheetRun',
    'office-govdoc': 'stamp',
    'invoice-extractor': 'receipt',
    'mindmap-xmind': 'mindMap',
    'file-organizer': 'folder',
    'memory-writer': 'bookmark',
    'skill-creator': 'plus',
    'decompile-toolkit': 'terminal'
  };

  function tryPrompt(prompt) {
    close();
    window.App.startWithPrompt(prompt);
  }

  async function installFrom(kind, rerender) {
    let source;
    if (kind === 'github') {
      source = await dialog({
        title: tr('从 GitHub 安装技能'),
        body: tr('粘贴技能文件夹的链接（里面有 SKILL.md），例如 https://github.com/anthropics/skills/tree/main/skills/pdf。只会下载这一个文件夹，里面的脚本不会自动运行。'),
        input: { placeholder: 'https://github.com/owner/repo/tree/main/skills/name' },
        confirmText: tr('安装')
      });
      source = typeof source === 'string' ? source.trim() : '';
    } else {
      source = await api.skills.pickSource(kind);
    }
    if (!source) return;
    await runSkillInstall((opts) => (kind === 'github' ? api.skills.installRemote(source, opts) : api.skills.install(source, opts)), rerender);
  }

  /** Install, ask before replacing what is there, and say what happened. */
  async function runSkillInstall(go, rerender) {
    try {
      const opts = {};
      let res = await go(opts);
      if (res.tooLarge) {
        const size = (Number(res.sizeBytes) / (1024 * 1024)).toFixed(1);
        const limit = Math.round(Number(res.limitBytes || 30 * 1024 * 1024) / (1024 * 1024));
        const ok = await dialog({
          title: tr('技能文件较大'),
          body: tr('这个技能解压后有 {0} MB，超过默认的 {1} MB 上限。仍然安装吗？', [size, limit]),
          confirmText: tr('仍然安装')
        });
        if (!ok) return false;
        opts.allowOversize = true;
        res = await go(opts);
      }
      if (res.exists) {
        const ok = await dialog({ title: tr('替换已有技能？'), body: tr("已经安装过名为「{0}」的技能。替换后旧版本会移到{1}，可以从{2}恢复。", [res.name, TRASH, TRASH]), confirmText: tr('替换') });
        if (!ok) return false;
        opts.overwrite = true;
        res = await go(opts);
      }
      const many = res.count > 1 ? tr('{0} 个技能：', [res.count]) : '';
      toast(res.replaced ? tr("技能「{0}」已更新", [`${many}${res.name}`]) : tr("已安装技能「{0}」", [`${many}${res.name}`]));
      if (res.scripts && res.scripts.length) toast(tr('这个技能带有脚本（{0}），只有智能体按技能说明执行时才会运行。', [res.scripts.slice(0, 3).join('、')]), { kind: 'info', timeout: 6000 });
      skillsCache = null;
      rerender();
      return true;
    } catch (err) {
      toast(err.message, { kind: 'error', timeout: 6000 });
      return false;
    }
  }

  function skillRow(sk, rerender) {
    const row = h('div.skill-row', { class: sk.enabled ? '' : 'off' });
    row.appendChild(h('div.skill-icon', { html: icon(SKILL_ICONS[sk.name] || (sk.category === 'user' ? 'user' : 'tool')) }));
    row.appendChild(h('div.skill-text', null,
      h('div.setting-label', { text: sk.displayName }),
      h('div.setting-desc', { text: sk.shortDescription || '' })));
    const actions = h('div.skill-actions');
    if (sk.defaultPrompt) {
      actions.appendChild(h('button.btn.small', { type: 'button', text: tr('试一试'), disabled: !sk.enabled, title: sk.defaultPrompt, onclick: () => tryPrompt(sk.defaultPrompt) }));
    }
    if (sk.removable) {
      actions.appendChild(h('button.mini-btn', {
        type: 'button',
        title: tr('删除'),
        html: icon('trash'),
        onclick: async () => {
          const ok = await dialog({ title: tr("删除技能「{0}」？", [sk.displayName]), body: tr("技能文件夹会移到{0}，需要时可以从{1}恢复。", [TRASH, TRASH]), confirmText: tr('删除'), danger: true });
          if (!ok) return;
          try {
            await api.skills.remove(sk.path);
            toast(tr('已删除'));
            rerender();
          } catch (err) {
            toast(err.message, { kind: 'error' });
          }
        }
      }));
    }
    actions.appendChild(toggle(sk.enabled, async (on) => {
      row.classList.toggle('off', !on);
      sk.enabled = on; // keeps the cached list in sync for the next visit
      try {
        await api.skills.setEnabled(sk.name, on);
      } catch (err) {
        toast(err.message, { kind: 'error' });
      }
    }));
    row.appendChild(actions);
    return row;
  }

  function skillDirRow(current, rerender) {
    const box = h('div.skill-dir');
    box.appendChild(h('div.setting-label', { text: tr('其他 Agent 的技能目录') }));
    box.appendChild(h('div.setting-desc', {
      text: tr('额外读取其他 Agent 的 skills 文件夹（如 Claude Code 的 ~/.claude/skills、Codex 的 ~/.codex/skills）。仅在原位置只读，不会移动或修改文件；同名技能以 CoCode 的开关为准。点击「恢复默认」停止读取。')
    }));
    box.appendChild(h('div.skill-dir-path', { text: current || tr('未设置（只使用 CoCode 自己的技能）'), title: current || '' }));
    const actions = h('div.skill-dir-actions');
    actions.appendChild(h('button.btn.small', {
      type: 'button',
      html: tr("{0}<span>选择文件夹...</span>", [icon('folder')]),
      onclick: async () => {
        const next = await api.skills.pickDirectory();
        if (!next) return;
        try {
          await api.skills.setDirectory(next);
          window.App.settingsChanged(await api.getSettings());
          toast(tr('已切换外部技能目录'));
          rerender();
        } catch (err) {
          toast(err.message, { kind: 'error' });
        }
      }
    }));
    if (current) {
      actions.appendChild(h('button.btn.small', { type: 'button', text: tr('打开目录'), onclick: () => api.skills.openExternal().catch((err) => toast(err.message, { kind: 'error' })) }));
      actions.appendChild(h('button.btn.small', {
        type: 'button',
        text: tr('恢复默认'),
        onclick: async () => {
          try {
            await api.skills.setDirectory('');
            window.App.settingsChanged(await api.getSettings());
            toast(tr('已恢复默认技能目录'));
            rerender();
          } catch (err) {
            toast(err.message, { kind: 'error' });
          }
        }
      }));
    }
    box.appendChild(actions);
    return box;
  }

  async function skills(root) {
    const rerender = () => {
      root.innerHTML = '';
      skills(root);
    };
    const s = section(tr('技能'), tr('技能为智能体提供特定任务的操作说明。开启的技能会占用对话上下文，因此内置技能默认关闭；开启后会在相关任务中自动使用。'));
    const installBtn = h('button.btn.primary', {
      type: 'button',
      html: tr("{0}<span>安装技能</span>", [icon('plus')]),
      onclick: (e) => window.UI.popover(e.currentTarget, {
        items: [
          { label: tr('从文件夹安装'), sub: tr('选择包含 SKILL.md 的文件夹'), icon: 'folder', onClick: () => installFrom('folder', rerender) },
          { label: tr('从压缩包安装'), sub: tr('选择别人分享给你的 .zip 技能包'), icon: 'archive', onClick: () => installFrom('zip', rerender) },
          { label: tr('从 GitHub 链接安装'), sub: tr('粘贴技能文件夹的链接'), icon: 'branch', onClick: () => installFrom('github', rerender) }
        ]
      })
    });
    s.appendChild(h('div.row.skill-toolbar', null,
      installBtn,
      h('button.btn', { type: 'button', html: tr("{0}<span>发现技能</span>", [icon('globe')]), onclick: () => skillDiscover(rerender) }),
      h('button.btn', { type: 'button', html: tr("{0}<span>用智能体创建</span>", [icon('edit')]), onclick: () => tryPrompt(tr('帮我创建一个新技能：')) }),
      h('button.btn', { type: 'button', html: tr("{0}<span>打开技能文件夹</span>", [icon('folder')]), onclick: () => api.skills.openFolder() })));
    s.appendChild(skillDirRow(await api.skills.getDirectory().catch(() => ''), rerender));
    const box = h('div');
    s.appendChild(box);
    root.appendChild(s);

    // Draw the last known list right away, then swap in fresh data only if it changed.
    let shown = null;
    const draw = (list) => {
      const key = JSON.stringify(list);
      if (key === shown) return;
      shown = key;
      drawSkills(box, list, rerender);
    };
    if (skillsCache) draw(skillsCache);
    else box.innerHTML = tr('<div class="muted">加载中…</div>');
    try {
      draw(await fetchSkills());
    } catch (err) {
      if (!skillsCache) box.innerHTML = tr("<div class=\"form-error\">无法加载技能：{0}</div>", [esc(err.message)]);
    }
  }

  // ---- Skills › Discover: a panel opened from the toolbar -------------------
  //
  // The catalog used to sit at the bottom of the skills page, below every
  // installed skill, and it only started reading GitHub when the reader
  // scrolled to it. It is now a button beside "安装技能": the panel opens on the
  // last catalog written to disk (the main process refreshes it in the
  // background), and the search box asks GitHub for more while it is open.

  let skillCatalogData = null;
  let skillDiscoverOpen = null;

  function skillDiscover(rerender) {
    if (skillDiscoverOpen) {
      skillDiscoverOpen.remove();
      skillDiscoverOpen = null;
    }
    const screen = h('div.skill-discover-screen');
    const close = () => {
      screen.remove();
      if (skillDiscoverOpen === screen) skillDiscoverOpen = null;
      document.removeEventListener('keydown', onKey, true);
    };
    // Capture phase: Escape closes the panel only, not the whole settings page
    // behind it (the previous bubble listener closed both and left this panel
    // covering a hidden window).
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    document.addEventListener('keydown', onKey, true);

    const stateLine = h('p.settings-desc.skill-discover-state');
    const search = h('input.skill-discover-search', {
      type: 'search',
      placeholder: tr('搜索技能合集，例如：写作、前端、数据分析'),
      autocomplete: 'off'
    });
    const refresh = h('button.btn.small', { type: 'button', text: tr('刷新'), onclick: () => load(true) });
    const listBox = h('div.plugin-list');
    const head = h('div.skill-discover-head', null,
      h('div.skill-discover-heading', null,
        h('div.skill-discover-navrow', null,
          h('button.btn.small.skill-discover-back', { type: 'button', html: tr("{0}<span>返回技能</span>", [icon('chevronRight', 'flip')]), onclick: close }),
          h('button.icon-btn', { type: 'button', title: tr('关闭'), html: icon('x'), onclick: close })
        ),
        h('div.skill-discover-title', { text: tr('发现技能') }),
        h('div.setting-desc', { text: tr('收录 GitHub 上的官方技能（Anthropic、OpenAI）及高星社区技能合集。CoCode 不审核第三方技能，安装前请确认来源。') })
      )
    );
    screen.appendChild(head);
    screen.appendChild(h('div.skill-discover-searchrow', null, search, refresh));
    screen.appendChild(stateLine);
    screen.appendChild(listBox);
    document.body.appendChild(screen);
    skillDiscoverOpen = screen;

    let installed = new Set((skillsCache || []).map((sk) => sk.name));

    function sourceRow(src) {
      const body = h('div.skill-source-body');
      const item = h('details.plugin-item.skill-source', null,
        h('summary', null,
          h('span.plugin-name', null, `${src.repo} `, h('span.plugin-meta', { text: `${src.official ? tr('官方 · {0}', [src.official]) : `★ ${Number(src.stars || 0).toLocaleString()}`} · ${tr('{0} 个技能', [src.skills.length])}` })),
          src.description ? h('div.setting-desc', { text: src.description }) : null),
        body);
      let loaded = false;
      item.addEventListener('toggle', async () => {
        if (!item.open || loaded) return;
        loaded = true;
        body.innerHTML = tr('<div class="muted">正在读取技能说明…</div>');
        let details = {};
        try { details = await api.skills.catalogDetails(src.repo); } catch (err) { body.innerHTML = ''; body.appendChild(h('div.form-error', { text: err.message })); loaded = false; return; }
        body.innerHTML = '';
        for (const sk of src.skills) {
          const d = details[sk.dir] || {};
          const name = d.name || sk.name;
          const has = installed.has(name);
          const btn = h('button.btn.small', {
            type: 'button', text: has ? tr('已安装') : tr('安装'), disabled: has,
            onclick: async () => {
              btn.disabled = true;
              btn.textContent = tr('下载中…');
              const ok = await runSkillInstall((opts) => api.skills.installRemote(`${src.url}/tree/${src.branch}/${sk.dir}`, opts), rerender);
              if (ok) {
                installed.add(name);
                btn.textContent = tr('已安装');
              } else {
                btn.disabled = false;
                btn.textContent = tr('安装');
              }
            }
          });
          body.appendChild(h('div.skill-row', null,
            h('div.skill-text', null,
              h('div.setting-label', { text: `${name}${d.license ? ` · ${d.license}` : ''}` }),
              d.description ? h('div.setting-desc', { text: d.description }) : null),
            h('div.skill-actions', null, btn)));
        }
      });
      return item;
    }

    function draw(data, query) {
      listBox.innerHTML = '';
      const when = data.fetchedAt ? new Date(data.fetchedAt).toLocaleString() : '';
      if (query) stateLine.textContent = tr('「{0}」找到 {1} 个合集', [query, data.sources.length]);
      else if (data.error) stateLine.textContent = tr('暂时无法刷新（{0}），显示的是 {1} 的结果', [data.error, when]);
      else if (data.sources.length) stateLine.textContent = tr('共 {0} 个合集，更新于 {1}', [data.sources.length, when]);
      else stateLine.textContent = tr('点「刷新」从 GitHub 读取技能目录。');
      if (!data.sources.length) {
        listBox.appendChild(h('div.skill-empty', { text: query ? tr('未找到相关技能合集。') : tr('还没有读到技能目录。检查网络后点「刷新」。') }));
        return;
      }
      for (const src of data.sources) listBox.appendChild(sourceRow(src));
    }

    async function load(force) {
      refresh.disabled = true;
      stateLine.textContent = tr('正在从 GitHub 读取…');
      try {
        skillCatalogData = await api.skills.catalog({ refresh: Boolean(force) });
        draw(skillCatalogData, '');
      } catch (err) {
        stateLine.textContent = tr('读取失败：{0}', [err.message]);
      } finally {
        refresh.disabled = false;
      }
    }

    async function searchNow(query) {
      refresh.disabled = true;
      stateLine.textContent = tr('正在搜索「{0}」…', [query]);
      try {
        const data = await api.skills.catalogSearch(query);
        draw(data, query);
      } catch (err) {
        stateLine.textContent = tr('搜索失败：{0}', [err.message]);
      } finally {
        refresh.disabled = false;
      }
    }

    let timer = 0;
    search.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const q = search.value.trim();
        if (!q) {
          if (skillCatalogData) draw(skillCatalogData, '');
          else load(false);
          return;
        }
        searchNow(q);
      }, 380);
    });

    // The panel opens on what is already on disk, then quietly asks for a fresh
    // copy (a 6-hour cache makes that one cheap).
    if (skillCatalogData) draw(skillCatalogData, '');
    else stateLine.textContent = tr('正在从 GitHub 读取…');
    api.skills.catalog({ cacheOnly: true }).then((d) => {
      if (d && d.sources && d.sources.length) {
        skillCatalogData = d;
        if (!search.value.trim()) draw(d, '');
      }
    }).catch(() => {});
    load(false);
  }

  let skillsCache = null;
  async function fetchSkills() {
    const cwds = window.App.projects().filter((p) => p.exists).map((p) => p.path);
    skillsCache = await api.skills.list(cwds);
    return skillsCache;
  }

  function drawSkills(box, list, rerender) {
    box.innerHTML = '';
    for (const [cat, title, desc] of SKILL_GROUPS) {
      const items = list.filter((sk) => sk.category === cat);
      if (!items.length && cat !== 'user') continue;
      const group = h('div.skill-group');
      group.appendChild(h('div.skill-group-title', null, h('span', { text: title }), desc ? h('span.setting-desc', { text: desc }) : null));
      const rows = h('div.list');
      if (!items.length) {
        rows.appendChild(h('div.skill-empty', { html: tr('尚未安装其他技能。可通过「安装技能」导入技能包，或用智能体创建。') }));
      }
      for (const sk of items) rows.appendChild(skillRow(sk, rerender));
      group.appendChild(rows);
      box.appendChild(group);
    }
  }

  // ---- Archived threads ----------------------------------------------------

  async function archived(root) {
    const s = section(tr('已归档会话'), tr('归档只是收起来，随时可以恢复；删除才会从磁盘移除。'));
    const bar = h('div.row');
    const list = h('div.list', { html: tr('<div class="muted">加载中…</div>') });
    s.appendChild(bar);
    s.appendChild(list);
    root.appendChild(s);

    let threads = [];
    const selected = new Set();

    const run = async (method) => {
      const ids = [...selected];
      if (!ids.length) return;
      if (method === 'thread/delete') {
        const ok = await dialog({
          title: tr("删除 {0} 个会话？", [ids.length]),
          body: tr('会话记录会从磁盘移除，无法恢复。'),
          confirmText: tr('删除'),
          danger: true
        });
        if (!ok) return;
      }
      for (const id of ids) {
        try {
          await api.rpc(method, { threadId: id });
        } catch (err) {
          toast(err.message, { kind: 'error' });
        }
      }
      selected.clear();
      window.App.refreshAllThreadLists?.();
      await load();
    };

    const renderBar = () => {
      bar.textContent = '';
      const all = threads.length > 0 && selected.size === threads.length;
      bar.appendChild(h('button.btn.small', {
        type: 'button',
        text: all ? tr('取消全选') : tr('全选'),
        onclick: () => {
          if (all) selected.clear();
          else threads.forEach((t) => selected.add(t.id));
          renderBar();
          renderList();
        }
      }));
      bar.appendChild(h('button.btn.small', {
        type: 'button',
        text: selected.size ? tr("恢复选中（{0}）", [selected.size]) : tr('恢复选中'),
        disabled: !selected.size,
        onclick: () => run('thread/unarchive')
      }));
      bar.appendChild(h('button.btn.small', {
        type: 'button',
        class: 'danger',
        text: selected.size ? tr("删除选中（{0}）", [selected.size]) : tr('删除选中'),
        disabled: !selected.size,
        onclick: () => run('thread/delete')
      }));
    };

    const renderList = () => {
      list.textContent = '';
      if (!threads.length) {
        list.appendChild(h('div.muted', { text: tr('没有已归档的会话') }));
        return;
      }
      for (const t of threads) {
        const row = h('div.list-row');
        row.appendChild(h('input', {
          type: 'checkbox',
          checked: selected.has(t.id),
          onchange: (e) => {
            if (e.target.checked) selected.add(t.id);
            else selected.delete(t.id);
            renderBar();
          }
        }));
        row.appendChild(h('div', {
          html: `<div class="setting-label">${esc(t.name || t.preview || tr('会话'))}</div><div class="setting-desc">${esc(t.cwd || '')} · ${esc(relativeTime(t.updatedAt))}</div>`
        }));
        row.appendChild(h('button.btn.small', {
          type: 'button',
          text: tr('恢复'),
          onclick: async () => {
            try {
              await api.rpc('thread/unarchive', { threadId: t.id });
              window.App.refreshAllThreadLists?.();
              await load();
            } catch (err) {
              toast(err.message, { kind: 'error' });
            }
          }
        }));
        row.appendChild(h('button.btn.small', {
          type: 'button',
          class: 'danger',
          text: tr('删除'),
          onclick: async () => {
            const ok = await dialog({ title: tr('删除这个会话？'), body: tr('会话记录会从磁盘移除，无法恢复。'), confirmText: tr('删除'), danger: true });
            if (!ok) return;
            try {
              await api.rpc('thread/delete', { threadId: t.id });
              window.App.refreshAllThreadLists?.();
              await load();
            } catch (err) {
              toast(err.message, { kind: 'error' });
            }
          }
        }));
        list.appendChild(row);
      }
    };

    const load = async () => {
      try {
        const res = await api.rpc('thread/list', { archived: true, limit: 200, sortKey: 'updated_at', modelProviders: [] });
        threads = res.data || [];
        selected.clear();
        renderBar();
        renderList();
      } catch (err) {
        list.innerHTML = `<div class="form-error">${esc(err.message)}</div>`;
      }
    };

    await load();
  }

  // ---- Capabilities --------------------------------------------------------

  /*
   * One place that answers "what can this agent actually do right now". Every
   * surface is declared in main/capabilities.cjs, so this page never needs to know
   * how a surface works — only how to show it.
   */
  async function capabilities(root) {
    const data = await api.capabilities.list();
    const settings = await api.getSettings();
    const s = section(tr('能力'), tr("共 {0} 项，分布在 {1} 个能力面，其中 {2} 个有内容。修改后可直接重新加载，无需重启应用。", [data.summary.total, data.summary.surfaces, data.summary.active]));
    if (data.summary.broken) s.appendChild(h('p.settings-desc', { text: tr("{0} 个能力面读取失败，见下方说明。", [data.summary.broken]) }));

    const list = h('div.cap-list');
    for (const surface of data.surfaces) {
      const card = h('div.cap-card');
      const head = h('div.cap-head');
      head.appendChild(h('span.cap-dot', { class: surface.status }));
      head.appendChild(h('span.cap-name', { text: surface.label }));
      head.appendChild(h('span.cap-count', { text: String(surface.count) }));
      head.appendChild(h('span.cap-where', { text: surface.where }));

      const btn = h('button.cap-reload', { type: 'button', text: surface.reload === 'hot' ? tr('重载') : tr('需重启') });
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const res = await api.capabilities.reload(surface.id);
          toast(res.message || tr('完成'));
        } catch (err) {
          toast(err.message);
        } finally {
          btn.disabled = false;
          render(false);
        }
      });
      head.appendChild(btn);
      card.appendChild(head);

      if (surface.detail) card.appendChild(h('div.cap-detail', { text: surface.detail }));
      if (surface.hint) card.appendChild(h('div.cap-detail', { text: surface.hint }));

      if (surface.id === 'hooks') {
        const hk = settings.hooks || {};
        const sw = window.Settings.toggle(hk.enabled, async (on) => {
          try {
            await api.updateSettings({ hooks: { ...hk, enabled: on } });
            toast(on ? tr('钩子已启用，引擎重启后生效') : tr('钩子已关闭'));
          } catch (err) {
            toast(err.message, { kind: 'error' });
          }
          render(false);
        });
        card.appendChild(h('div.setting-row', null,
          h('div.setting-text', null,
            h('div.setting-label', { text: tr('启用钩子') }),
            h('div.setting-desc', { text: tr('大段输出自动保存为文件，并拦截危险命令。启用后需重启引擎。') })),
          sw));

        // codex will not run a hook it does not trust, and says nothing about it.
        // Showing the exact commands here is the whole point of the approval step.
        if (surface.pending && surface.pending.length) {
          const box = h('div.cap-pending');
          box.appendChild(h('div.cap-detail', { text: tr('以下钩子还没被信任，codex 会静默跳过它们：') }));
          for (const p of surface.pending) {
            box.appendChild(h('div.cap-cmd', { text: `${p.event} · ${p.command}` }));
          }
          const grant = h('button.btn.small.primary', { type: 'button', text: tr('授权这些钩子') });
          grant.addEventListener('click', async () => {
            const lines = surface.pending.map((p) => `${p.event}: ${p.command}`).join('\n');
            const ok = await dialog({
              title: tr('授权这些钩子？'),
              body: tr("授权后，下面这些命令会在每次工具调用前后执行。只在你认识它们时继续。\n\n{0}", [lines]),
              confirmText: tr('授权'),
              danger: true
            });
            if (!ok) return;
            grant.disabled = true;
            try {
              const res = await api.capabilities.trustHooks();
              toast(res.message || tr('已授权'));
            } catch (err) {
              toast(err.message, { kind: 'error' });
            } finally {
              grant.disabled = false;
              render(false);
            }
          });
          box.appendChild(grant);
          card.appendChild(box);
        }

        // Allowlist: the mainstream escape hatch (Claude Code permissions.allow,
        // codex prefix_rule). Offered from what was actually blocked, so the user
        // never has to type a command from memory.
        if (surface.recent && surface.recent.length) {
          const box = h('div.cap-pending');
          box.appendChild(h('div.cap-detail', { text: tr('最近被拦下的命令（放行后按前缀匹配）：') }));
          for (const r of surface.recent.slice(0, 5)) {
            const row = h('div.cap-allow-row');
            row.appendChild(h('div.cap-cmd', { text: r.command }));
            const allowBtn = h('button.cap-mini', { type: 'button', text: tr('以后允许') });
            allowBtn.addEventListener('click', async () => {
              allowBtn.disabled = true;
              try {
                await api.capabilities.allowCommand(r.command);
                toast(tr('已加入放行列表'));
              } catch (err) {
                toast(err.message, { kind: 'error' });
              } finally {
                render(false);
              }
            });
            row.appendChild(allowBtn);
            box.appendChild(row);
          }
          card.appendChild(box);
        }

        if (surface.allow && surface.allow.length) {
          const box = h('div.cap-allow');
          box.appendChild(h('div.cap-detail', { text: tr('已放行的命令前缀：') }));
          const chips = h('div.cap-chips');
          for (const entry of surface.allow) {
            const chip = h('span.cap-chip.ok', { text: entry });
            const remove = h('button.cap-x', { type: 'button', text: '×' });
            remove.addEventListener('click', async () => {
              try {
                await api.capabilities.disallowCommand(entry);
              } catch (err) {
                toast(err.message, { kind: 'error' });
              }
              render(false);
            });
            chip.appendChild(remove);
            chips.appendChild(chip);
          }
          box.appendChild(chips);
          card.appendChild(box);
        }
      }
      if (surface.items.length) {
        const chips = h('div.cap-chips');
        for (const item of surface.items.slice(0, 24)) {
          chips.appendChild(h('span.cap-chip', { class: item.status || 'ok', text: item.name }));
        }
        if (surface.items.length > 24) chips.appendChild(h('span.cap-chip', { text: `+${surface.items.length - 24}` }));
        card.appendChild(chips);
      }
      // Per-hook complaints from codex (bad command, timeout, unreadable source).
      for (const item of surface.items.filter((i) => i.note).slice(0, 3)) {
        card.appendChild(h('div.cap-note', { text: `${item.name}：${item.note}` }));
      }
      list.appendChild(card);
    }
    s.appendChild(list);
    root.appendChild(s);
  }

  // ---- About ---------------------------------------------------------------

  // ---- 手机端：移动 App 远程查看项目、继续对话 ----------------

  function pairingQr(payload, title) {
    if (typeof payload !== 'string' || !payload) throw new Error(tr('未收到二维码数据'));
    const qr = qrcode(0, 'M');
    qr.addData(payload);
    qr.make();
    return h('div', { html: qr.createSvgTag({ cellSize: 5, margin: 20, scalable: true, title }) });
  }

  /**
   * Local device pairing and account sign-in are separate actions.
   */
  function mobileAppSection() {
    const box = section(tr('CoCode App（手机端控制）'), tr('连接电脑后，可在手机上查看项目和会话、继续任务并处理审批。'));
    box.classList.add('mobile-app-card');
    const stateLine = h('div.mobile-state', { role: 'status', text: tr('正在读取连接状态…') });
    const detail = h('div.settings-desc', { role: 'status' });
    const qrBox = h('div.mobile-qr');
    const note = h('div.mobile-app-note.mobile-addr');
    const address = h('div.mobile-app-note.mobile-addr');
    const manualPairing = h('details', { hidden: true },
      h('summary', { text: tr('手动配对') }), address, note);
    const qrFeedback = h('div.mobile-app-note', { role: 'status' });
    const actions = h('div.mobile-actions');
    const deviceListWrap = h('div.mobile-devices-list');
    const relayStatus = h('div.settings-desc', { id: 'mobile-relay-status', role: 'status', text: tr('正在读取连接状态…') });
    let relayBusy = false;
    const relayToggle = h('button.btn.small', { type: 'button', disabled: true, 'aria-describedby': 'mobile-relay-status', text: tr('开启账号中继'), onclick: async () => {
      if (relayBusy || !current?.remote?.available) return;
      relayBusy = true;
      paintRelay();
      let failure;
      try { applyStatus(await (current?.remote?.enabled ? api.mobile.relayDisable() : api.mobile.relayEnable())); }
      catch (err) { failure = err.message; }
      finally {
        relayBusy = false;
        if (!disposed) {
          paintRelay();
          if (failure) relayStatus.textContent = failure;
        }
      }
    } });
    let disposed = false;

    box.appendChild(h('div.setting-row', null, h('div.setting-text', null, stateLine, detail), actions));
    const pairingSection = h('div.mobile-pair-group', { hidden: true },
      h('h4', { text: tr('局域网扫码配对') }),
      h('div.settings-desc', { text: tr('只连接电脑时，在手机「任务」里扫码并在此确认。需要同时登录账号，请用下方的手机账号登录码。') }),
      qrBox, qrFeedback, manualPairing);
    box.appendChild(pairingSection);
    box.appendChild(h('div.mobile-pair-group.mobile-relay-group', null, h('h4', { text: tr('账号中继 · 跨网连接') }),
      h('div.settings-desc', { text: tr('开启后，手机登录同一账号即可在「任务」里选择这台电脑。已配对的手机会在直连和跨网间自动切换。') }),
      relayStatus, relayToggle));
    const loginQrBox = h('div.mobile-qr');
    const loginNote = h('div.mobile-app-note', { text: tr('账号登录码有效期 3 分钟，只能使用一次。请勿分享。') });
    const loginSection = h('div.mobile-qr-login.mobile-pair-group', null,
      h('h4', { text: tr('手机账号登录') }),
      h('div.settings-desc', { text: tr('手机扫码后登录账号。已开启手机控制且在同一 Wi-Fi 时，还会授权这台手机连接电脑、查看项目和处理审批。') }));
    let loginTimer = null;
    const loginButton = h('button.btn.small', {
      type: 'button',
      text: tr('生成手机账号登录码'),
      onclick: async () => {
        loginButton.disabled = true;
        clearTimeout(loginTimer);
        loginQrBox.replaceChildren();
        try {
          const pair = await api.mobile.accountQr();
          if (disposed) return;
          loginQrBox.appendChild(pairingQr(pair.qr, { id: 'mobile-login-qr-title', text: tr('CoCode 手机账号登录码') }));
          loginNote.textContent = tr('用手机 CoCode 扫码登录。新设备需要验证邮箱。');
          loginTimer = setTimeout(() => {
            loginQrBox.replaceChildren();
            loginNote.textContent = tr('登录码已过期，可重新生成。');
          }, Math.max(0, pair.expiresAt - Date.now()));
        } catch (err) {
          loginNote.textContent = err.message;
        } finally {
          loginButton.disabled = false;
        }
      }
    });
    loginSection.append(loginButton, loginQrBox, loginNote);
    if (api.auth?.status) {
      loginButton.disabled = true;
      void api.auth.status().then((auth) => {
        if (disposed) return;
        // The LAN pairing code stays available in account mode: the phone's
        // 「任务」 page pairs with it directly, without signing in.
        if (auth.mode === 'account' && auth.account?.loggedIn) {
          loginButton.disabled = false;
        } else {
          loginNote.textContent = tr('桌面端未登录 CoCode 账号。可以扫描设备配对码，并在电脑确认。');
        }
      }).catch(() => {
        loginNote.textContent = tr('无法读取桌面端登录状态，请重新打开此页。');
      });
    }
    pairingSection.appendChild(deviceListWrap);
    box.appendChild(loginSection);

    let current = null;
    let qrRevision = 0;

    const paintRelay = () => {
      const remote = current?.remote;
      relayToggle.disabled = relayBusy || !remote?.available;
      relayToggle.textContent = remote?.enabled ? tr('关闭账号中继') : tr('开启账号中继');
      relayStatus.textContent = relayBusy ? tr('正在更新中继状态…')
        : !remote ? tr('暂时无法读取账号中继状态')
          : !remote.available ? tr(remote.unavailableReason === 'server' ? '当前账号服务器不支持账号中继。' : '请先在电脑端登录 CoCode 账号。')
            : remote.online ? tr('已上线，手机可跨网连接')
              : remote.enabled ? tr('尚未接通中继，正在尝试连接…') : tr('尚未开启');
    };

    const paint = () => {
      if (!current) { stateLine.textContent = tr('状态未知'); return; }
      const deviceCount = (current.devices || []).length;
      pairingSection.hidden = !current.running;
      if (!current.enabled) {
        stateLine.textContent = tr('手机控制已关闭');
        stateLine.className = 'mobile-state off';
      } else if (!current.running) {
        stateLine.textContent = tr('未启动');
        stateLine.className = 'mobile-state off';
      } else if (deviceCount > 0) {
        stateLine.textContent = tr('手机控制已开启 · 已配对 {0} 台设备', [deviceCount]);
        stateLine.className = 'mobile-state on';
      } else {
        stateLine.textContent = tr('手机控制运行中 · 等待添加设备');
        stateLine.className = 'mobile-state wait';
      }
      detail.textContent = current.lastError ? tr('暂时无法启动手机控制，请重试。') : '';
      manualPairing.hidden = !current.running || (!current.primary && !current.pairing?.code);
      address.textContent = current.running && current.primary
        ? tr('手动配对地址：{0}', [`http://${current.primary}:${current.port}`]) : '';
      note.textContent = current.running && current.pairing?.code
        ? `${tr('手动配对码')} · ${current.pairing.code}` : '';
    };

    const button = (label, onclick, kind) => h(`button.btn.small${kind ? '.' + kind : ''}`, {
      type: 'button', text: label, onclick
    });

    const renderDevices = () => {
      deviceListWrap.replaceChildren();
      const list = current && Array.isArray(current.devices) ? current.devices : [];
      if (!list.length) return;

      const header = h('h5.mobile-devices-title', { text: tr('已配对的手机') });
      deviceListWrap.appendChild(header);

      const table = h('ul.mobile-device-table');
      for (const d of list) {
        const row = h('li.mobile-device-row');
        const info = h('div.mobile-device-info');
        const platform = d.platform === 'ios' ? 'iOS' : d.platform === 'android' ? 'Android' : d.platform || tr('移动端');
        const title = h('div.mobile-device-name', { text: `${d.name || tr('手机')} (${platform})` });
        const lastSeen = d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString() : tr('刚刚');
        const sub = h('div.mobile-device-meta', { text: `${tr('最后活跃：')}${lastSeen}` });
        info.appendChild(title);
        info.appendChild(sub);

        const removeBtn = button(tr('解除配对'), async () => {
          const ok = await dialog({
            title: tr('断开并解除此手机？'),
            body: tr('解除后，该手机将无法继续控制此电脑，需重新扫码。'),
            confirmText: tr('解除'),
            danger: true
          });
          if (!ok) return;
          try {
            applyStatus(await api.mobile.bridgeRemoveDevice(d.id));
            toast(tr('已解除手机连接'));
          } catch (err) { toast(err.message, { kind: 'error' }); }
        }, 'danger');

        row.appendChild(info);
        row.appendChild(removeBtn);
        table.appendChild(row);
      }
      deviceListWrap.appendChild(table);
    };

    const renderActions = () => {
      actions.innerHTML = '';
      if (!current) return;
      if (!current.enabled) {
        actions.appendChild(button(tr('开启手机控制'), async () => {
          try { applyStatus(await api.mobile.bridgeEnable()); }
          catch (err) { toast(err.message, { kind: 'error' }); }
        }));
        return;
      }
      if (!current.running) {
        actions.appendChild(button(tr('启动服务'), async () => {
          try { applyStatus(await api.mobile.bridgeEnable()); }
          catch (err) { toast(err.message, { kind: 'error' }); }
        }));
      } else {
        actions.appendChild(button(tr('重置二维码密钥'), async () => {
          const ok = await dialog({
            title: tr('重置设备二维码？'),
            body: tr('重置后旧二维码将失效，但已配对的设备仍保持连接，新设备需扫描新二维码。'),
            confirmText: tr('重置'),
            danger: false
          });
          if (!ok) return;
          try {
            await api.mobile.bridgeResetQr();
            applyStatus(await api.mobile.bridgeStatus());
            toast(tr('二维码已重置'));
          } catch (err) { toast(err.message, { kind: 'error' }); }
        }));

        if ((current.devices || []).length > 0) {
          actions.appendChild(button(tr('解绑全部手机'), async () => {
            const ok = await dialog({
              title: tr('解绑全部移动端设备？'),
              body: tr('所有手机均需要重新扫码才能连接这台电脑。'),
              confirmText: tr('全部解绑'),
              danger: true
            });
            if (!ok) return;
            try {
              applyStatus(await api.mobile.bridgeUnpair());
              toast(tr('已解绑全部移动端设备'));
            } catch (err) { toast(err.message, { kind: 'error' }); }
          }, 'danger'));
        }
      }

      actions.appendChild(button(tr('关闭手机控制'), async () => {
        try {
          applyStatus(await api.mobile.bridgeDisable());
        } catch (err) { toast(err.message, { kind: 'error' }); }
      }));
    };

    const renderQr = async () => {
      const revision = ++qrRevision;
      qrBox.replaceChildren();
      qrFeedback.textContent = tr('正在生成配对二维码…');
      try {
        const pair = await api.mobile.bridgePairing();
        if (disposed || revision !== qrRevision) return;
        qrBox.appendChild(pairingQr(pair?.qr, { id: 'mobile-pair-qr-title', text: tr('CoCode 设备唯一二维码') }));
        qrFeedback.textContent = '';
      } catch (err) {
        if (disposed || revision !== qrRevision) return;
        qrFeedback.replaceChildren(
          h('span', { text: tr('无法显示配对二维码：{0}', [err.message]) }),
          button(tr('重试'), renderQr)
        );
      }
    };

    const applyStatus = (status) => {
      if (disposed || !status) return;
      const previous = current;
      current = status;
      paintRelay();
      paint();
      renderActions();
      renderDevices();
      if (!status.running) {
        qrRevision++;
        qrBox.replaceChildren();
        qrFeedback.textContent = '';
      } else if (!previous?.running || status.primary !== previous.primary || status.port !== previous.port ||
                 status.pairing?.key !== previous.pairing?.key) {
        void renderQr();
      }
    };

    const load = async () => {
      try {
        const status = await api.mobile.bridgeStatus();
        if (!current) applyStatus(status);
      } catch (err) {
        if (!disposed && !current) stateLine.textContent = err.message;
      }
    };
    const unsubscribe = api.mobile.onBridgeStatus(applyStatus);
    disposeMobile = () => {
      disposed = true;
      unsubscribe();
      clearTimeout(loginTimer);
      loginQrBox.replaceChildren();
      qrBox.replaceChildren();
      note.textContent = '';
    };
    load();

    return box;
  }

  async function mobile(root) {
    root.appendChild(mobileAppSection());
  }

  async function about(root) {
    // Reading About is what makes a new version "seen": both dots go, and stay
    // gone until the server publishes something newer.
    if (window.App && window.App.markUpdateSeen) window.App.markUpdateSeen();
    const info = await api.appInfo();
    // 这个页面自己取设置：save/settings 是各 section 的局部变量，别处拿不到。
    const settings = await api.getSettings();
    const save = async (patch) => { await api.updateSettings(patch); };
    const s = section(tr('关于 CoCode'));
    const engine = info.engine || {};
    const statusText = { ready: tr('运行中'), starting: tr('启动中'), error: tr('异常'), stopped: tr('已停止'), stopping: tr('停止中') }[engine.status] || engine.status;
    s.appendChild(settingRow(tr('版本'), null, h('span', { text: `${info.version}（${info.platform}-${info.arch}）` })));
    const repoUrl = 'https://github.com/Ir2O5/cocode-desktop';
    s.appendChild(settingRow(tr('开源仓库'), tr('客户端源代码、版本发布记录与问题反馈'), h('button.btn.link', {
      type: 'button',
      text: 'github.com/Ir2O5/cocode-desktop',
      onclick: () => api.openExternal(repoUrl).catch((err) => toast(err.message, { kind: 'error' }))
    })));

    // 更新属于「关于」，不属于上下文设置：这里是用户找版本号的地方。
    if (!root.isConnected || current !== 'about') return;
    const updaterView = window.UpdateStatus({
      h, tr, api, restart: () => window.App.restartForUpdate()
    });
    const paintUpdate = (st, { checked = false } = {}) => {
      if (!root.isConnected) return;
      updaterView.paint(st, { checked });
      checkBtn.disabled = Boolean(st.installing || st.ready || st.phase === 'restarting');
    };
    const checkBtn = h('button.btn.small', {
      type: 'button',
      text: tr('检查更新'),
      onclick: async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        updaterView.root.textContent = tr('正在检查…');
        try {
          const st = await window.agent.updates.check();
          updateStateChanged(st);
          paintUpdate(updateSnapshot || st, { checked: true });
        } catch (err) {
          updaterView.root.textContent = tr('检查失败：{0}', [err.message]);
        } finally {
          btn.disabled = Boolean(updateSnapshot && (updateSnapshot.installing || updateSnapshot.ready || updateSnapshot.phase === 'restarting'));
        }
      }
    });
    s.appendChild(settingRow(tr('软件更新'), tr('后台每 24 小时检查一次；有新版本时设置入口和这里的「关于」会显示红点，打开本页就清除。'), h('div.setting-inline', null, checkBtn)));
    s.appendChild(settingRow(tr('自动更新'), tr('开启后每天凌晨 5 点检查更新并在后台下载；连续 10 分钟没有活跃请求且没有运行中的任务时自动安装并重启；关闭后仅提醒。'), toggle(settings.autoUpdate, (on) => save({ autoUpdate: on }))));
    updatePaint = paintUpdate;
    paintUpdate(updateSnapshot || { current: info.version });
    try {
      const st = await window.agent.updates.state();
      if (!root.isConnected) return;
      updateStateChanged(st);
    } catch (_) { /* The cached state remains visible while offline. */ }
    s.appendChild(updaterView.root);
    s.appendChild(settingRow(tr('Codex 引擎'), engine.userAgent || '', h('span.badge', { text: statusText })));
    if (engine.error) s.appendChild(h('pre.cmd-output', { text: engine.error }));
    s.appendChild(settingRow(tr('数据目录'), engine.codexHome || '', h('button.btn', { type: 'button', text: tr('打开'), onclick: () => api.openPath(engine.codexHome) })));
    s.appendChild(settingRow(tr('重启引擎'), tr('会中断正在运行的任务'), h('button.btn', {
      type: 'button',
      text: tr('重启'),
      onclick: async () => {
        try {
          await api.restartEngine();
          render();
        } catch (err) {
          toast(err.message, { kind: 'error' });
        }
      }
    })));
    root.appendChild(s);

    const link = (url) => h('button.btn.link', { type: 'button', text: url.replace('https://', ''), onclick: () => api.openExternal(url) });
    const os = section(tr('开源与致谢'), tr('CoCode 基于 Codex 开源内核构建，智能体的任务执行、沙箱与上下文管理由该内核提供。'));
    os.appendChild(settingRow(tr('Codex 开源项目'), 'Apache License 2.0', link('https://github.com/openai/codex')));
    os.appendChild(settingRow('opencode', tr('Claude 原生通道的内核：让 Claude 以接近原生的方式调用工具，命令仍经 Codex 沙箱执行 · MIT'), link('https://github.com/anomalyco/opencode')));
    os.appendChild(settingRow('Cua Driver', tr('屏幕操作组件 Cocode-cua 的上游开源项目：让智能体在后台识别并操作桌面应用，不占用鼠标和窗口焦点 · MIT'), link('https://github.com/trycua/cua')));
    os.appendChild(settingRow('sherpa-onnx', tr('本地离线语音识别运行时（WebAssembly）· Apache-2.0'), link('https://github.com/k2-fsa/sherpa-onnx')));
    os.appendChild(settingRow('SenseVoice-Small', tr('本地离线语音识别模型：支持中文、英文、日文、韩文、粤语 · FunASR 模型开源协议 v1.1'), link('https://github.com/FunAudioLLM/SenseVoice')));
    os.appendChild(settingRow(tr('企业微信 CLI'), tr('企业微信官方开源命令行：扫码连接，打通日程、会议、文档、表格和待办 · MIT'), link('https://github.com/WecomTeam/wecom-cli')));
    os.appendChild(settingRow('new-api', tr('CoCode 服务器的 AI 网关：负责模型路由、渠道管理与用量计费 · AGPL-3.0'), link('https://github.com/QuantumNous/new-api')));
    os.appendChild(settingRow('Noto Sans SC', tr('Windows 与 Linux 的内置界面字体，可商用；macOS 保留系统原生苹方 · SIL OFL 1.1'), link('https://github.com/notofonts/noto-cjk')));
    os.appendChild(settingRow('Cherry Studio', tr('部分交互设计参考了它的思路'), link('https://github.com/CherryHQ/cherry-studio')));
    os.appendChild(settingRow(tr('开源许可与第三方组件'), tr('许可证全文与第三方组件清单'), h('button.btn', { type: 'button', text: tr('查看'), onclick: () => api.openPath(info.licensesDir).catch((e) => toast(e.message, { kind: 'error' })) })));
    root.appendChild(os);
  }

  window.Settings = { open, close, toggle, fetchSkills, syncUpdateDot, aboutOpen, updateStateChanged, pluginsChanged, section, settingRow };
})();
