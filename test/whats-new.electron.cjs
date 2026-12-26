'use strict';

// Real renderer DOM check for the one-time What's New text board.
// Run with Electron (without ELECTRON_RUN_AS_NODE), in an isolated profile.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { app, BrowserWindow } = require('electron');

const root = path.join(__dirname, '..');
const temp = path.join(root, '.tmp/whats-new-electron');
fs.mkdirSync(temp, { recursive: true });
app.setPath('userData', path.join(temp, 'profile'));
const renderer = path.join(root, 'src/renderer');
const fileUrl = (file) => pathToFileURL(file).href;
const fixture = path.join(temp, 'fixture.html');
fs.writeFileSync(fixture, `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light" data-motion="reduced">
<meta charset="utf-8">
<link rel="stylesheet" href="${fileUrl(path.join(renderer, 'style.css'))}">
<div id="app"></div>
<div class="screen whats-new-screen" id="whats-new" hidden role="dialog" aria-modal="true" aria-labelledby="whats-new-title"></div>
<script>
  window.__COCODE_LANG__ = new URLSearchParams(location.search).get('lang') === 'en' ? 'en' : 'zh';
  window.__saved = [];
  window.__updateState = { current: '2.3.7', latest: '2.3.7', notes: '' };
  window.agent = {
    updates: { state: async () => window.__updateState },
    updateSettings: async (patch) => {
      window.__saved.push(patch);
      return { lastSeenReleaseVersion: patch.lastSeenReleaseVersion };
    }
  };
</script>
<script src="${fileUrl(path.join(renderer, 'markdown.js'))}"></script>
<script src="${fileUrl(path.join(renderer, 'ui.js'))}"></script>
<script src="${fileUrl(path.join(renderer, 'i18n-en.js'))}"></script>
<script src="${fileUrl(path.join(renderer, 'i18n.js'))}"></script>
<script src="${fileUrl(path.join(root, 'src/shared/release-notes.js'))}"></script>
<script src="${fileUrl(path.join(renderer, 'whats-new.js'))}"></script>`);

const timeout = setTimeout(() => { console.error('whats-new Electron test timed out'); app.exit(1); }, 20000);

app.whenReady().then(async () => {
  app.dock?.hide();
  const win = new BrowserWindow({ show: false, width: 1100, height: 860, webPreferences: { sandbox: true, backgroundThrottling: false } });
  const js = (source) => win.webContents.executeJavaScript(source, true);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  await win.loadFile(fixture);
  const opened = await js(`(() => {
    window.AppState = {
      booted: true, auth: { mode: 'account', ready: true }, info: { version: '2.3.7' }, freshInstall: true,
      settings: { lastSeenReleaseVersion: '', profile: { completed: true } }
    };
    return window.WhatsNew.maybeShow();
  })()`);
  assert.strictEqual(opened, true, 'fresh install opens the notice');
  const first = await js(`(() => {
    const screen = document.getElementById('whats-new');
    const panel = document.querySelector('.whats-new-panel');
    const rect = panel.getBoundingClientRect();
    const screenRect = screen.getBoundingClientRect();
    return {
      open: !screen.hidden,
      kicker: document.querySelector('.whats-new-kicker')?.textContent,
      version: document.querySelector('.whats-new-version')?.textContent,
      headline: document.querySelector('.whats-new-headline')?.textContent,
      summary: document.querySelector('.whats-new-summary')?.textContent,
      section: document.querySelector('.whats-new-section-title')?.textContent,
      titles: [...document.querySelectorAll('.whats-new-entry-title')].map((el) => el.textContent),
      texts: [...document.querySelectorAll('.whats-new-entry-text')].map((el) => el.textContent),
      entries: document.querySelectorAll('.whats-new-entry').length,
      icons: screen.querySelectorAll('svg, img').length,
      cta: document.querySelector('.whats-new-cta')?.textContent,
      inert: document.getElementById('app').inert,
      focused: document.activeElement?.className || '',
      panel: { width: Math.round(rect.width), height: Math.round(rect.height), left: Math.round(rect.left), top: Math.round(rect.top) },
      screen: { width: Math.round(screenRect.width), height: Math.round(screenRect.height) },
      seen: window.AppState.settings.lastSeenReleaseVersion,
      saved: window.__saved.slice()
    };
  })()`);
  assert.strictEqual(first.open, true);
  assert.strictEqual(first.kicker, 'CoCode · 首次安装');
  assert.strictEqual(first.version, 'v2.3.7');
  assert.strictEqual(first.headline, '欢迎使用 CoCode');
  assert.ok(first.summary.includes('安装完成'));
  assert.strictEqual(first.section, '本次更新');
  assert.strictEqual(first.entries, 7);
  assert.deepStrictEqual(first.titles.slice(0, 3), ['新配色', '侧边提问', '模型菜单焕新']);
  assert.ok(first.texts[0].includes('赤陶'));
  assert.ok(first.texts[2].includes('最近使用'));
  assert.strictEqual(first.icons, 0, 'the notice contains text only');
  assert.strictEqual(first.cta, '开始使用');
  assert.strictEqual(await js(`document.querySelector('.whats-new-hint')`), null, 'the notice has no meta explanation');
  assert.strictEqual(first.inert, true);
  assert.ok(first.focused.includes('whats-new-cta'), `focus lands on the action: ${first.focused}`);
  assert.ok(first.panel.width <= 560, 'the notice keeps a compact width');
  assert.ok(first.panel.width < first.screen.width - 100, 'the notice does not span the window');
  assert.ok(first.panel.height < first.screen.height - 100, 'the notice does not span the window height');
  assert.ok(first.panel.left > 0 && first.panel.top > 0);
  assert.strictEqual(first.seen, '2.3.7');
  assert.deepStrictEqual(first.saved, [{ lastSeenReleaseVersion: '2.3.7' }]);
  console.log('ok: fresh install renders a compact, text-only floating notice and records the seen version');

  await js(`document.querySelector('.whats-new-cta').click()`);
  await wait(30);
  const afterClose = await js(`({
    hidden: document.getElementById('whats-new').hidden,
    inert: document.getElementById('app').inert,
    children: document.getElementById('whats-new').childElementCount
  })`);
  assert.deepStrictEqual(afterClose, { hidden: true, inert: false, children: 0 });
  assert.strictEqual(await js(`window.WhatsNew.maybeShow()`), false, 'same version never opens twice');
  console.log('ok: the primary action closes the notice, restores the app and does not reopen');

  const updated = await js(`(() => {
    window.__saved = [];
    window.__updateState = { current: '2.3.8', latest: '2.3.8', notes: '新增：一个测试功能\\n修复：已知问题' };
    window.AppState = {
      booted: true, auth: { mode: 'account', ready: true }, info: { version: '2.3.8' }, freshInstall: false,
      settings: { lastSeenReleaseVersion: '2.3.7', profile: { completed: true } }
    };
    return window.WhatsNew.maybeShow();
  })()`);
  assert.strictEqual(updated, true, 'an update opens the notice');
  const second = await js(`({
    kicker: document.querySelector('.whats-new-kicker')?.textContent,
    headline: document.querySelector('.whats-new-headline')?.textContent,
    titles: [...document.querySelectorAll('.whats-new-entry-title')].map((el) => el.textContent),
    texts: [...document.querySelectorAll('.whats-new-entry-text')].map((el) => el.textContent),
    cta: document.querySelector('.whats-new-cta')?.textContent,
    seen: window.AppState.settings.lastSeenReleaseVersion,
    saved: window.__saved.slice()
  })`);
  assert.strictEqual(second.kicker, 'CoCode · 版本更新');
  assert.strictEqual(second.headline, 'CoCode 2.3.8 已就绪');
  assert.deepStrictEqual(second.titles, ['新增', '修复']);
  assert.deepStrictEqual(second.texts, ['一个测试功能', '已知问题']);
  assert.strictEqual(second.cta, '继续使用');
  assert.strictEqual(second.seen, '2.3.8');
  assert.deepStrictEqual(second.saved, [{ lastSeenReleaseVersion: '2.3.8' }]);
  console.log('ok: an update shows the updater notes fallback and update wording');

  await js(`document.querySelector('.whats-new-cta').click()`);
  await wait(30);
  assert.strictEqual(await js(`(() => {
    window.__updateState = { current: '2.3.9', latest: '2.3.9', notes: '改进：测试键盘关闭' };
    window.AppState = {
      booted: true, auth: { mode: 'account', ready: true }, info: { version: '2.3.9' }, freshInstall: false,
      settings: { lastSeenReleaseVersion: '2.3.8', profile: { completed: true } }
    };
    return window.WhatsNew.maybeShow();
  })()`), true);
  const prevented = await js(`(() => {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.activeElement.dispatchEvent(event);
    return event.defaultPrevented;
  })()`);
  await wait(20);
  assert.strictEqual(prevented, true, 'Escape is consumed by the notice');
  assert.strictEqual(await js(`document.getElementById('whats-new').hidden`), true, 'Escape closes the notice');
  console.log('ok: Escape closes the notice and a seen version stays closed');

  assert.strictEqual(await js(`(() => {
    window.__updateState = { current: '2.3.10', latest: '2.3.10', notes: '改进：测试遮罩关闭' };
    window.AppState = {
      booted: true, auth: { mode: 'account', ready: true }, info: { version: '2.3.10' }, freshInstall: false,
      settings: { lastSeenReleaseVersion: '2.3.9', profile: { completed: true } }
    };
    return window.WhatsNew.maybeShow();
  })()`), true);
  await js(`document.getElementById('whats-new').click()`);
  await wait(20);
  assert.strictEqual(await js(`document.getElementById('whats-new').hidden`), true, 'backdrop click closes the notice');
  console.log('ok: clicking the dimmed backdrop closes the floating notice');

  await win.loadFile(fixture, { query: { lang: 'en' } });
  assert.strictEqual(await js(`(() => {
    window.AppState = {
      booted: true, auth: { mode: 'account', ready: true }, info: { version: '2.3.7' }, freshInstall: false,
      settings: { lastSeenReleaseVersion: '', profile: { completed: true } }
    };
    return window.WhatsNew.maybeShow();
  })()`), true);
  const english = await js(`({
    kicker: document.querySelector('.whats-new-kicker')?.textContent,
    headline: document.querySelector('.whats-new-headline')?.textContent,
    section: document.querySelector('.whats-new-section-title')?.textContent,
    title: document.querySelector('.whats-new-entry-title')?.textContent,
    cta: document.querySelector('.whats-new-cta')?.textContent
  })`);
  assert.strictEqual(english.kicker, 'CoCode · New version');
  assert.strictEqual(english.headline, 'CoCode 2.3.7 is ready');
  assert.strictEqual(english.section, 'What’s new');
  assert.strictEqual(english.title, 'New colour themes');
  assert.strictEqual(english.cta, 'Continue');
  console.log('ok: English UI strings and release content render');

  clearTimeout(timeout);
  app.exit(0);
}).catch((err) => {
  clearTimeout(timeout);
  console.error(err);
  app.exit(1);
});
