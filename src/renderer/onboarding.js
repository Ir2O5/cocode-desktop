'use strict';

/* First-run / signed-out screen: sign in with a provider account, or use an API key. */
(function () {
  const tr = window.I18N.t;
  const { $, h, esc, icon, toast } = window.UI;
  const api = window.agent;

  let tab = 'account';
  let lastStatus = null;

  api.on.deviceLoginFailed((err) => {
    toast(tr("登录失败：{0}", [err.message]), { kind: 'error' });
    if (!$('onboarding').hidden) render();
  });

  function show(status) {
    lastStatus = status;
    if (status && status.mode && ['apiKey', 'account'].includes(status.mode) && $('onboarding').hidden) {
      tab = status.mode;
    }
    window.UI.showView($('onboarding'));
    render();
  }

  function hide() {
    window.UI.hideAnimated($('onboarding'));
    shell = null;
  }

  // The frame (logo, title, tabs) is built once per show; tab switches and status
  // updates only replace the form below, so nothing flashes.
  let shell = null;

  function render() {
    const root = $('onboarding');
    if (!shell || !root.contains(shell.card)) buildShell(root);
    shell.tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    renderBody(false);
  }

  function buildShell(root) {
    root.innerHTML = '';
    const wrap = h('div.onboarding drag');
    const card = h('div.onboarding-card.intro no-drag');
    // Settings is unreachable before signing in, so the first screen carries its
    // own language switch for people who cannot read the Chinese UI.
    card.appendChild(h('button.onboarding-lang', {
      type: 'button',
      text: window.I18N.lang === 'en' ? '中文' : 'EN',
      title: window.I18N.lang === 'en' ? '切换到中文' : 'Switch to English',
      onclick: () => window.I18N.setLang(window.I18N.lang === 'en' ? 'zh' : 'en')
        .catch((err) => toast(tr('切换语言失败：{0}', [err.message]), { kind: 'error' }))
    }));
    card.appendChild(h('div.welcome-logo', { html: icon('logo') }));
    card.appendChild(h('h1', { text: tr('欢迎使用 CoCode') }));
    card.appendChild(h('p.onboarding-sub', { text: tr('登录后，智能体就能在你选择的文件夹里帮你处理文档、表格、演示文稿和代码。') }));
    const tabs = h('div.segmented.wide');
    for (const [key, label] of [['account', tr('账号登录')], ['apiKey', 'API Key']]) {
      tabs.appendChild(h('button', {
        type: 'button',
        'data-tab': key,
        text: label,
        onclick: () => {
          if (tab === key) return;
          tab = key;
          tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
          renderBody(true);
        }
      }));
    }
    card.appendChild(tabs);
    const body = h('div.onboarding-body');
    card.appendChild(body);
    const error = h('div.form-error', { hidden: true });
    card.appendChild(error);
    wrap.appendChild(card);
    root.appendChild(wrap);
    shell = { card, tabs, body, error };
  }

  function renderBody(animate) {
    const body = h('div.onboarding-body', { class: animate ? 'switching' : '' });
    if (tab === 'account') renderAccount(body);
    else renderApiKey(body);
    shell.body.replaceWith(body);
    shell.body = body;
    const err = lastStatus && lastStatus.error;
    shell.error.hidden = !err;
    shell.error.textContent = err || '';
  }

  function field(label, input, hint) {
    return h('label.field', null, h('span.field-label', { text: label }), input, hint ? h('span.field-hint', { text: hint }) : null);
  }

  function busy(btn, on, text) {
    btn.disabled = on;
    if (text) btn.textContent = text;
  }

  // ---- Account server ------------------------------------------------------

  function renderAccount(body) {
    const st = (lastStatus && lastStatus.account) || {};
    if (st.deviceLogin) {
      const d = st.deviceLogin;
      body.appendChild(h('p.muted', { text: tr('请在浏览器中打开下面的地址，登录后确认这个代码：') }));
      body.appendChild(h('div.device-code', { text: d.userCode }));
      body.appendChild(h('button.btn.link', { type: 'button', text: d.verificationUrl, onclick: () => api.openExternal(d.verificationUrl).catch(() => {}) }));
      body.appendChild(h('div.inline-status', { html: tr("{0}<span>等待在浏览器中确认…</span>", [window.UI.spinnerHtml()]) }));
      body.appendChild(h('button.btn', { type: 'button', text: tr('取消'), onclick: async () => { await api.auth.accountDeviceCancel(); await window.App.refreshAuth(); } }));
      return;
    }

    const serverUrl = () => (form.server || st.serverUrl || st.defaultServerUrl || '').trim();
    const info = serverInfoFor(serverUrl());
    const methods = (info && info.loginMethods) || ['email_code', 'password'];
    if (!methods.includes(form.method)) form.method = methods.includes('email_code') ? 'email_code' : 'password';

    // 浏览器登录：像 Claude Code 那样，在网页里输账号密码，登录完自动跳回客户端，
    // 不用对着浏览器里的码一个一个敲。
    const error = h('div.form-error', { hidden: true });
    const browserBtn = h('button.btn.primary.block', {
      type: 'button',
      text: tr('用浏览器登录'),
      onclick: async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        error.hidden = false;
        error.textContent = tr('正在打开浏览器，请在那里完成登录…');
        try {
          await api.auth.browserLogin(serverUrl());
          error.hidden = true;
          await window.App.refreshAuth();
        } catch (err) {
          error.textContent = err.message || tr('浏览器登录失败');
          btn.disabled = false;
        }
      }
    });
    const fail = (err) => {
      error.hidden = false;
      error.textContent = err.message || String(err);
    };

    // One click opens the browser; signing in there sends the user straight back.
    if (methods.includes('browser')) {
      body.appendChild(browserBtn);
      body.appendChild(h('div.login-or', { text: tr('或使用其他方式') }));
    }

    // Method switch (only the methods the server offers)
    const choices = [['email_code', tr('验证码登录')], ['password', tr('密码登录')]].filter(([k]) => methods.includes(k));
    if (choices.length > 1) {
      const seg = h('div.segmented.login-method');
      for (const [k, label] of choices) {
        seg.appendChild(h('button', {
          type: 'button',
          text: label,
          class: form.method === k ? 'active' : '',
          onclick: () => {
            if (form.method === k) return;
            form.method = k;
            renderBody(true);
          }
        }));
      }
      body.appendChild(seg);
    }

    const submit = h('button.btn.primary.block', { type: 'submit', text: tr('登录') });
    const fields = [];
    if (form.method === 'email_code') {
      const email = h('input.text-input', { type: 'email', placeholder: 'name@example.com', autocomplete: 'email', value: form.email });
      email.addEventListener('input', () => { form.email = email.value; });
      const code = h('input.text-input.code-input', { type: 'text', inputmode: 'numeric', maxlength: '8', placeholder: tr('6 位验证码'), autocomplete: 'one-time-code', value: form.code });
      code.addEventListener('input', () => { form.code = code.value.replace(/\D/g, ''); code.value = form.code; });
      const sendBtn = h('button.btn.send-code', { type: 'button' });
      const hint = h('span.field-hint', { text: form.codeHint || '' });
      const tickSend = () => {
        const left = Math.ceil((form.cooldownUntil - Date.now()) / 1000);
        sendBtn.disabled = left > 0 || form.sending;
        sendBtn.textContent = form.sending ? tr('发送中…') : left > 0 ? tr("{0} 秒后重发", [left]) : (form.sentOnce ? tr('重新发送') : tr('获取验证码'));
        if (left > 0 && sendBtn.isConnected) setTimeout(tickSend, 500);
      };
      sendBtn.addEventListener('click', async () => {
        error.hidden = true;
        form.sending = true;
        tickSend();
        try {
          const res = await api.auth.accountSendCode({ serverUrl: serverUrl(), email: email.value.trim() });
          form.sentOnce = true;
          form.cooldownUntil = Date.now() + (res.cooldownSec || 60) * 1000;
          form.codeHint = tr("验证码已发送到 {0}，5 分钟内有效", [email.value.trim()]);
          if (res.devDebugCode) {
            form.code = res.devDebugCode;
            code.value = res.devDebugCode;
            form.codeHint += tr('（开发环境已自动填入）');
          }
          hint.textContent = form.codeHint;
          code.focus();
        } catch (err) {
          fail(err);
        } finally {
          form.sending = false;
          tickSend();
        }
      });
      tickSend();
      fields.push(field(tr('邮箱'), email));
      fields.push(h('div.field', null, h('span.field-label', { text: tr('验证码') }), h('div.code-row', null, code, sendBtn), hint));
      requestAnimationFrame(() => (form.email ? code : email).focus());
    } else {
      const account = h('input.text-input', { type: 'text', placeholder: tr('邮箱或用户名'), autocomplete: 'username', value: form.account });
      account.addEventListener('input', () => { form.account = account.value; });
      const password = h('input.text-input', { type: 'password', placeholder: tr('密码'), autocomplete: 'current-password' });
      fields.push(field(tr('邮箱或用户名'), account));
      fields.push(field(tr('密码'), password));
      form.passwordInput = password;
      requestAnimationFrame(() => (form.account ? password : account).focus());
    }

    // Server address: preset in release builds, so it is tucked away unless empty.
    const server = h('input.text-input', { type: 'text', placeholder: 'https://account.example.com', value: serverUrl() });
    server.addEventListener('change', () => {
      form.server = server.value.trim();
      renderBody(false);
    });
    const advanced = h('details.login-advanced', { open: !serverUrl() || form.showServer ? true : null },
      h('summary', { text: tr('服务器设置') }),
      field(tr('账号服务器'), server));
    advanced.addEventListener('toggle', () => { form.showServer = advanced.open; });

    const formEl = h('form.form', null, ...fields, error, submit);
    formEl.addEventListener('submit', async (e) => {
      e.preventDefault();
      error.hidden = true;
      busy(submit, true, tr('登录中…'));
      try {
        if (form.method === 'email_code') {
          await api.auth.accountCodeLogin({ serverUrl: serverUrl(), email: form.email.trim(), code: form.code });
        } else {
          await api.auth.accountLogin({ serverUrl: serverUrl(), account: form.account.trim(), password: form.passwordInput.value });
        }
        form.code = '';
        await window.App.refreshAuth();
      } catch (err) {
        fail(err);
        busy(submit, false, tr('登录'));
      }
    });
    body.appendChild(formEl);

    const links = h('div.login-links');
    if (info && info.signupUrl) links.appendChild(h('button.btn.link', { type: 'button', text: tr('没有账号？去注册'), onclick: () => api.openExternal(info.signupUrl).catch(() => {}) }));
    if (form.method === 'password' && info && info.websiteUrl) {
      links.appendChild(h('button.btn.link', { type: 'button', text: tr('忘记密码'), onclick: () => api.openExternal(`${info.websiteUrl.replace(/\/+$/, '')}/#/reset`).catch(() => {}) }));
    }
    // Older servers only offer the device code. Still open the browser for the
    // user instead of asking them to click the address themselves.
    if (methods.includes('device') && !methods.includes('browser')) {
      links.appendChild(h('button.btn.link', {
        type: 'button',
        text: tr('用浏览器登录'),
        onclick: async () => {
          error.hidden = true;
          try {
            const login = await api.auth.accountDeviceStart({ serverUrl: serverUrl() });
            if (login && login.verificationUrl) api.openExternal(login.verificationUrl).catch(() => {});
            await window.App.refreshAuth();
          } catch (err) {
            fail(err);
          }
        }
      }));
    }
    if (links.childElementCount) body.appendChild(links);
    body.appendChild(advanced);
  }

  // Login form state survives re-renders (status updates, tab switches).
  const form = { method: 'email_code', email: '', code: '', account: '', server: '', cooldownUntil: 0, sentOnce: false, sending: false, codeHint: '', showServer: false, passwordInput: null };

  // What each account server offers (login methods, sign-up link), fetched once per address.
  const serverInfos = new Map();
  function serverInfoFor(url) {
    if (!url) return null;
    if (serverInfos.has(url)) return serverInfos.get(url);
    serverInfos.set(url, null);
    api.auth.accountServerInfo(url).then((info) => {
      serverInfos.set(url, info);
      if (!$('onboarding').hidden && tab === 'account') renderBody(false);
    }).catch(() => {});
    return null;
  }

  // ---- API key -------------------------------------------------------------

  function renderApiKey(body) {
    const st = (lastStatus && lastStatus.api) || {};
    const baseUrl = h('input.text-input', { type: 'text', value: st.baseUrl || '', placeholder: 'https://api.example.com/v1' });
    const key = h('input.text-input', { type: 'password', placeholder: st.hasApiKey ? tr('已保存（留空则不修改）') : 'sk-…', autocomplete: 'off' });
    const model = h('input.text-input', { type: 'text', placeholder: tr('可在对话中随时切换'), list: 'onboarding-models' });
    const datalist = h('datalist', { id: 'onboarding-models' });
    const status = h('div.field-hint');
    const error = h('div.form-error', { hidden: true });
    const save = h('button.btn.primary.block', { type: 'submit', text: tr('保存并开始') });

    const test = h('button.btn', {
      type: 'button',
      text: tr('测试连接'),
      onclick: async () => {
        status.textContent = tr('正在连接…');
        const res = await api.auth.testApi({ baseUrl: baseUrl.value.trim(), apiKey: key.value.trim() || null });
        if (res.ok) {
          status.textContent = tr("连接成功，发现 {0} 个模型", [res.models.length]);
          datalist.innerHTML = res.models.map((m) => `<option value="${esc(m.id)}"></option>`).join('');
          if (res.baseUrl) baseUrl.value = res.baseUrl;
          if (!model.value && res.models.length) model.value = window.App.defaultModel(res.models).id;
        } else {
          status.textContent = tr("连接失败：{0}", [res.error]);
        }
      }
    });

    const presets = h('div.presets');
    for (const [label, url] of [[tr('Ollama（本地）'), 'http://127.0.0.1:11434/v1'], [tr('LM Studio（本地）'), 'http://127.0.0.1:1234/v1']]) {
      presets.appendChild(h('button.chip', { type: 'button', text: label, onclick: () => { baseUrl.value = url; } }));
    }

    const form = h('form.form', null,
      field(tr('API 地址'), baseUrl, tr('服务需支持 Responses API 协议（/v1/responses）')),
      presets,
      field('API Key', key),
      field(tr('默认模型'), model),
      datalist,
      h('div.row', null, test, status),
      error,
      save
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      error.hidden = true;
      busy(save, true, tr('保存中…'));
      try {
        await api.auth.saveApi({ baseUrl: baseUrl.value.trim(), apiKey: key.value.trim() || (st.hasApiKey ? null : ''), model: model.value.trim() });
        await window.App.refreshAuth();
      } catch (err) {
        error.hidden = false;
        error.textContent = err.message;
        busy(save, false, tr('保存并开始'));
      }
    });
    body.appendChild(form);
  }

  window.Onboarding = { show, hide };
})();
