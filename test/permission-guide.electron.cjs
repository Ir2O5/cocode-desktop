'use strict';

// Isolated Chromium check of the permission guide, driven by the real state
// machine with fake system calls. Never touches TCC or the user's CoCode.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, ipcMain } = require('electron');
const { createPassiveWindow } = require('./passive-window.cjs');
const { createPermissionHealth } = require('../src/main/permission-health.cjs');

const root = path.join(__dirname, '..');
const temp = path.join(root, '.tmp/permission-guide');
fs.rmSync(temp, { recursive: true, force: true });
fs.mkdirSync(temp, { recursive: true });
app.setPath('userData', path.join(temp, 'profile'));
const renderer = path.join(root, 'src/renderer');
const src = (file) => pathToFileURL(path.join(renderer, file)).href;
const fixture = path.join(temp, 'fixture.html');
fs.writeFileSync(fixture, `<!DOCTYPE html><meta charset="utf-8"><link rel="stylesheet" href="${src('style.css')}">
<body><div id="toast-layer"></div><div id="popover-layer"></div>
<script>window.__COCODE_LANG__ = new URLSearchParams(location.search).get('lang') || 'zh';</script>
${['i18n-en.js', 'i18n.js', 'markdown.js', 'ui.js', 'features/permission-guide.js'].map((f) => `<script src="${src(f)}"></script>`).join('\n')}
<script>
const { ipcRenderer } = require('electron');
const call = (name) => (key) => ipcRenderer.invoke('perm', name, key);
window.S = { runningThreads: new Set() };
window.agent = { platform: 'darwin',
  permissions: Object.fromEntries(['authorize', 'openSettings', 'confirm', 'skip', 'dismiss', 'restart'].map((n) => [n, call(n)]).concat([['state', call('guideState')]])),
  on: { permissionGuide: (fn) => ipcRenderer.on('guide', (_e, s) => fn(s)) } };
const { h, icon, morph, toast, dialog, motionReduced } = window.UI;
window.started = 0; window.acknowledged = 0;
const takeover = { start: async () => { window.started += 1; }, acknowledge: () => { window.acknowledged += 1; } };
window.Features.permissionGuide({ S, api: window.agent, h, icon, morph, toast, dialog, motionReduced, tr: window.I18N.t, takeover }).ready();
</script></body>`);

// Reopening the window stands in for a relaunch; it must not end the test.
app.on('window-all-closed', () => {});
const timeout = setTimeout(() => { console.error('permission guide test timed out'); app.exit(1); }, 40000);

app.whenReady().then(async () => {
  const tcc = { screen: 'granted', accessibility: true, microphone: 'granted' };
  const calls = [];
  let win = null;
  const make = (version, buildId) => createPermissionHealth({
    app: { getVersion: () => version },
    systemPreferences: { getMediaAccessStatus: (k) => tcc[k], isTrustedAccessibilityClient: () => tcc.accessibility },
    shell: { openExternal: async (url) => { calls.push(url.split('?')[1]); } },
    configDir: temp, platform: 'darwin', buildId, signature: 'adhoc', pollMs: 30,
    probeExtras: async () => ({}),
    probeLive: async () => ({ screen: tcc.screen === 'granted', accessibility: tcc.accessibility }),
    resetTcc: async (k) => { calls.push(`reset ${k}`); tcc[k] = k === 'accessibility' ? false : 'denied'; return true; },
    requestPermission: (k) => { calls.push(`request ${k}`); },
    restart: () => { calls.push('restart'); },
    onChange: (s) => { if (win && !win.isDestroyed()) win.webContents.send('guide', s); }
  });
  await make('2.3.6', 'old').inspect();
  let health = make('2.3.7', 'new');
  ipcMain.handle('perm', (_e, name, key) => health[name](key));

  const open = async (lang = 'zh') => {
    win?.destroy();
    win = createPassiveWindow({ width: 900, height: 700, webPreferences: { offscreen: true, nodeIntegration: true, contextIsolation: false, backgroundThrottling: false } });
    win.webContents.on('console-message', (_e, level, message) => { if (level >= 3) console.error(message.slice(0, 300)); });
    await win.loadFile(fixture, { query: { lang } });
  };
  const js = (code) => win.webContents.executeJavaScript(code);
  const waitFor = async (code, label) => {
    const until = Date.now() + 5000;
    while (Date.now() < until) { if (await js(code)) return; await new Promise((r) => setTimeout(r, 20)); }
    throw new Error(`timed out waiting for ${label}: ${await js('document.body.innerText')}`);
  };
  const has = (text) => `document.body.innerText.includes(${JSON.stringify(text)})`;
  const click = (key) => js(`document.querySelector('.perm-guide button[data-key="${key}"]').click()`);
  const shot = async (name) => {
    await new Promise((r) => setTimeout(r, 350));
    fs.writeFileSync(path.join(temp, `${name}.png`), (await win.webContents.capturePage()).toPNG());
    const box = await js(`(() => { const c = document.querySelector('.perm-guide'); const r = c.getBoundingClientRect(); return { top: r.top, bottom: innerHeight - r.bottom, overflow: c.scrollWidth - c.clientWidth }; })()`);
    assert.ok(box.top >= 0 && box.bottom >= 0 && box.overflow <= 0, `${name} fits the window: ${JSON.stringify(box)}`);
  };

  await health.promptIfNeeded();
  await open();
  await waitFor(has('更新后需要重新授权'), 'the guide');
  assert.deepEqual(calls, [], 'showing the guide opens nothing');
  await shot('1-start');

  await click('authorize');
  await waitFor(has('我已经打开了'), 'the waiting step');
  assert.deepEqual(calls, ['reset screen', 'request screen']);
  await shot('2-waiting');
  await click('open');
  await waitFor('!document.querySelector(\'.perm-guide button[data-key="open"]\').disabled', 'settings opened');
  assert.equal(calls.at(-1), 'Privacy_ScreenCapture');

  tcc.screen = 'granted';
  await waitFor('document.querySelector(\'[data-key="accessibility"]\').classList.contains("open")', 'the next step');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(calls.length, 3, 'the next permission waits for a click');
  await shot('3-next');

  await click('authorize');
  await waitFor(has('我已经打开了'), 'accessibility waiting');
  tcc.accessibility = true;
  await waitFor('document.querySelector(\'[data-key="microphone"]\').classList.contains("open")', 'the microphone step');
  await click('skip');
  await waitFor('Boolean(document.querySelector(\'.perm-guide button[data-key="restart"]\'))', 'the restart step');
  await shot('4-restart');

  // A running task asks first.
  await js('S.runningThreads.add("t"); 0');
  await click('restart');
  await waitFor(has('还有任务正在运行'), 'the running-task warning');
  assert.ok(!calls.includes('restart'));
  await js('document.querySelector(".dialog:not(.perm-guide) .btn.danger").click()');
  await waitFor('document.querySelectorAll(".dialog:not(.perm-guide)").length === 0', 'the warning to close');
  assert.equal(calls.at(-1), 'restart');

  // Next launch, verified: a short confirmation instead of the guide.
  health = make('2.3.7', 'new');
  assert.equal(await health.promptIfNeeded(), false);
  await open();
  await waitFor(has('系统权限已核实，全部生效'), 'the confirmation');
  assert.equal(await js('document.querySelectorAll(".perm-guide").length'), 0);

  // Repair from the menu, in English; Escape closes it.
  await health.start();
  await open('en');
  await waitFor(has('Screen Recording'), 'the English guide');
  assert.equal(await js('/[\\u4e00-\\u9fff]/.test(document.querySelector(".perm-guide").innerText)'), false, 'fully translated');
  await shot('5-repair-en');
  await js('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); 0');
  await waitFor('document.querySelectorAll(".perm-guide").length === 0', 'Escape to close');

  // Takeover's first start: the same steps, then 开始接管 instead of 完成.
  const keys = ['screen', 'accessibility', 'microphone'];
  const footer = () => js('[...document.querySelectorAll(".perm-guide-footer button")].map((b) => b.dataset.key).join()');
  tcc.screen = 'granted'; tcc.accessibility = false; tcc.microphone = 'not-determined';
  await health.start({ mode: 'takeover', keys });
  await open();
  await waitFor(has('开启接管模式'), 'the takeover guide');
  assert.equal(await js('/屏幕操作/.test(document.querySelector(".perm-guide").innerText)'), false, 'takeover copy does not mention the screen-operation mode');
  await shot('6-takeover');
  assert.equal(await footer(), 'later', 'accessibility is still missing');
  await click('skip');
  await waitFor(has('屏幕录制和辅助功能都授权后才能接管'), 'the reason it cannot start');
  assert.equal(await footer(), 'later');
  await click('later');
  await waitFor('document.querySelectorAll(".perm-guide").length === 0', 'the guide to close');
  assert.equal(await js('window.started'), 0);

  tcc.accessibility = true;
  await health.start({ mode: 'takeover', keys });
  await waitFor('Boolean(document.querySelector(\'.perm-guide button[data-key="takeover"]\'))', 'the start button');
  assert.equal(await footer(), 'later,takeover', 'the microphone is optional');
  await shot('7-takeover-ready');
  await click('takeover');
  await waitFor('window.started === 1', 'takeover to start');
  assert.equal(await js('document.querySelectorAll(".perm-guide:not(.leaving)").length <= 1'), true);

  await health.start({ mode: 'takeover', keys });
  await open('en');
  await waitFor(has('Start takeover'), 'the English takeover guide');
  assert.equal(await js('/[\\u4e00-\\u9fff]/.test(document.querySelector(".perm-guide").innerText)'), false, 'fully translated');
  assert.equal(await js('/screen control/i.test(document.querySelector(".perm-guide").innerText)'), false, 'takeover copy does not mention screen control');
  await shot('8-takeover-en');

  clearTimeout(timeout);
  console.log('permission guide: ok');
  app.exit(0);
}).catch((err) => { console.error(err); app.exit(1); });
