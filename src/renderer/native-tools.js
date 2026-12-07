'use strict';

/*
 * Settings › 原生智能体: optional vendor CLIs (Qwen Code, Kimi CLI…) downloaded
 * from the CoCode server on request. Gemini CLI is built in and never listed:
 * Gemini models switch to it automatically (main/native-tools.cjs BUILT_IN).
 */
(function () {
  const tr = window.I18N.t;
  const { h, esc, icon, toast, dialog } = window.UI;
  const api = window.agent;

  let rootEl = null;
  let uiRef = null;
  let focusId = null;
  const progress = new Map(); // id -> { received, total }

  const mb = (n) => `${(n / 1024 / 1024).toFixed(n > 100 * 1024 * 1024 ? 0 : 1)} MB`;

  async function render(root, ui, { force = false } = {}) {
    rootEl = root;
    uiRef = ui;
    const s = ui.section(tr('原生工具'), tr('各家模型厂商的原生工具与提示词。安装后，在会话中选择对应厂商的模型时自动调用。各自独立安装，可以随时卸载。'));
    s.appendChild(ui.settingRow(tr('Gemini CLI（内置）'), tr('Google 官方的 Gemini 原生工具集已随 CoCode 内置。新建对话选择 Gemini 模型时自动切换过去，其他模型不受影响，无需安装或设置。'), h('span.badge.ok', { text: tr('已内置') })));
    const box = h('div', { html: tr('<div class="muted">正在获取工具列表…</div>') });
    s.appendChild(box);
    root.innerHTML = '';
    root.appendChild(s);

    let list;
    try {
      list = await api.tools.list(force);
    } catch (err) {
      box.innerHTML = '';
      const msg = /not valid JSON|Unexpected token/i.test(err.message) ? tr('服务器上还没有可用的原生工具') : err.message;
      box.appendChild(h('div.skill-empty', { text: msg }));
      box.appendChild(h('button.btn.small', { type: 'button', text: tr('重试'), onclick: () => render(root, ui, { force: true }) }));
      return;
    }
    box.innerHTML = '';
    const sorted = [...list].sort((a, b) => (b.recommended - a.recommended) || (Boolean(b.installed) - Boolean(a.installed)));
    const rows = h('div.list');
    for (const t of sorted) rows.appendChild(toolRow(t));
    box.appendChild(rows);
    if (!list.length) box.appendChild(h('div.skill-empty', { text: tr('服务器上暂时没有可用的工具。') }));
    if (focusId) {
      const row = rows.querySelector(`.tool-row[data-key="${CSS.escape(focusId)}"]`);
      focusId = null;
      if (row) {
        row.scrollIntoView({ block: 'center', behavior: 'smooth' });
        row.classList.add('locate-highlight');
        setTimeout(() => row.classList.remove('locate-highlight'), 2600);
      }
    }
  }

  function toolRow(t) {
    const row = h('div.skill-row.tool-row', { 'data-key': t.id });
    row.appendChild(h('div.skill-icon', { html: icon('terminal') }));
    const badges = [t.recommended ? tr('<span class="badge ok">适合当前模型</span>') : '', t.installed ? tr("<span class=\"badge\">已安装 {0}</span>", [esc(t.installed)]) : ''].join('');
    row.appendChild(h('div.skill-text', null,
      h('div.setting-label', { html: `${esc(t.name)} <span class="muted">· ${esc(t.vendor || '')}</span> ${badges}` }),
      h('div.setting-desc', { text: t.description || '' }),
      h('div.setting-desc', { text: [t.version, t.size ? mb(t.size) : '', t.license].filter(Boolean).join(' · ') })));
    const actions = h('div.skill-actions');
    const p = progress.get(t.id) || t.progress;
    if (p) {
      const pct = p.total ? Math.min(100, Math.round((p.received / p.total) * 100)) : 0;
      actions.appendChild(h('div.tool-progress', null, h('div.tool-track', null, h('div.tool-progress-bar', { style: `width:${pct}%` })), h('span', { text: pct >= 100 ? tr('正在安装…') : `${pct}%` })));
    } else if (!t.supported) {
      actions.appendChild(h('span.muted', { text: tr('暂不支持你的系统') }));
    } else if (!t.installed) {
      actions.appendChild(h('button.btn.small.primary', { type: 'button', text: tr('下载安装'), onclick: () => install(t) }));
    } else {
      if (t.updateAvailable) actions.appendChild(h('button.btn.small', { type: 'button', text: tr("更新到 {0}", [t.version]), onclick: () => install(t) }));
      actions.appendChild(h('span.muted', { text: tr('选择对应模型时自动生效') }));
      actions.appendChild(h('button.mini-btn', { type: 'button', title: tr('卸载'), html: icon('trash'), onclick: () => uninstall(t) }));
    }
    row.appendChild(actions);
    return row;
  }

  async function install(t) {
    progress.set(t.id, { received: 0, total: t.size });
    refresh();
    try {
      await api.tools.install(t.id);
      toast(tr("{0} 已安装", [t.name]));
    } catch (err) {
      toast(tr("{0} 安装失败：{1}", [t.name, err.message]), { kind: 'error' });
    } finally {
      progress.delete(t.id);
      refresh();
    }
  }

  async function uninstall(t) {
    if (!(await dialog({ title: tr("卸载 {0}？", [t.name]), body: tr('程序文件会移到废纸篓，需要时可以重新下载。'), confirmText: tr('卸载'), danger: true }))) return;
    await api.tools.uninstall(t.id).catch((err) => toast(err.message, { kind: 'error' }));
    refresh();
  }

  async function launch(t) {
    const project = window.App.activeProject();
    const model = window.AppState && window.AppState.settings ? window.AppState.settings.model : '';
    try {
      await api.tools.launch(t.id, project ? project.path : '', model);
      toast(tr("已在终端中打开 {0}", [t.name]));
    } catch (err) {
      toast(err.message, { kind: 'error' });
    }
  }

  function refresh() {
    if (rootEl && rootEl.isConnected && uiRef) render(rootEl, uiRef);
  }

  // Download progress only touches the progress bar, not the whole page.
  api.on.toolsProgress((p) => {
    progress.set(p.id, p);
    const row = rootEl && rootEl.querySelector(`.tool-row[data-key="${CSS.escape(p.id)}"]`);
    if (!row) return;
    const pct = p.total ? Math.min(100, Math.round((p.received / p.total) * 100)) : 0;
    const bar = row.querySelector('.tool-progress-bar');
    const label = row.querySelector('.tool-progress span');
    if (bar) bar.style.width = `${pct}%`;
    if (label) label.textContent = pct >= 100 ? tr('正在安装…') : `${pct}%`;
  });

  window.NativeToolsPage = { render, focus: (id) => { focusId = String(id || ''); } };
})();
