'use strict';

// Run with Electron, using a temporary settings profile and the real preload.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, ipcMain } = require('electron');
const { createPassiveWindow } = require('./passive-window.cjs');
const { fnBody } = require('./renderer-source.cjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-refresh-'));
process.env.CODEX_AGENT_HOME = path.join(dir, 'settings');
app.setPath('userData', dir);
const settings = require('../src/main/settings.cjs');
const src = path.join(__dirname, '../src');
const read = (file) => fs.readFileSync(path.join(src, file), 'utf8');
const main = fnBody(read('main.cjs'), 'throttleHiddenWindow');
const controller = read('renderer/app.js');
const queue = controller.slice(controller.indexOf('  const pendingRender ='), controller.indexOf('  function onEngineNotice('));
const labels = controller.slice(controller.indexOf('    let elapsedTimer ='), controller.indexOf('\n  }\n\n  /** Per-row menu'));
const page = path.join(dir, 'index.html');
fs.writeFileSync(page, '<meta charset="utf-8"><div id="settings"></div><main id="transcript"><section id="transcript-inner"></section></main>');
ipcMain.on('app:boot-language', (event) => { event.returnValue = 'zh'; });
ipcMain.handle('settings:get', () => ({ ok: true, value: settings.publicSettings() }));
ipcMain.handle('settings:update', (_event, patch) => {
  settings.updateSettings(patch);
  return { ok: true, value: settings.publicSettings() };
});
ipcMain.handle('notifications:permission', () => ({ ok: true, value: { status: 'unknown' } }));
const timeout = setTimeout(() => { console.error('Refresh test timed out'); app.exit(1); }, 20000);
app.whenReady().then(async () => {
  const win = createPassiveWindow({
    webPreferences: { sandbox: true, backgroundThrottling: false, preload: path.join(src, 'preload.cjs') } });
  const wc = win.webContents;
  const run = (js) => wc.executeJavaScript(js);
  new Function('win', 'send', 'screenIndicator', `${main}\n}\nthrottleHiddenWindow(win);`)(win, (channel, value) => wc.send(channel, value), null);
  await win.loadFile(page);
  await wc.insertCSS(read('renderer/style.css'));
  await run(`window.I18N = { t: (s) => s }; window.Connectors = { reset() {} }; true`);
  for (const file of ['markdown', 'ui', 'settings', 'thread']) await run(read(`renderer/${file}.js`));
  await run('window.agent.getSettings().then(UI.applyMotion)');
  await run(`window.App = { applyTheme: UI.applyMotion };
    window.state = () => [limit.checked, saving.checked, UI.frames.fps];
    window.changed = (input) => new Promise(resolve => {
      const obs = new MutationObserver(() => {
        if (!input.disabled) { obs.disconnect(); resolve(state()); }
      });
      obs.observe(input, { attributes: true, attributeFilter: ['disabled'] });
      input.click();
    });
    new Promise(resolve => {
      const obs = new MutationObserver(() => {
        window.limit = document.querySelector('[aria-label="限制刷新率"]');
        window.saving = document.querySelector('[aria-label="节省电量"]');
        if (limit && saving) { obs.disconnect(); resolve(); }
      });
      obs.observe(document.body, { childList: true, subtree: true });
      Settings.open('general');
    })`);
  assert.deepEqual(await run('state()'), [false, false, 120]);
  assert.deepEqual(await run('changed(saving)'), [true, true, 60]);
  assert.deepEqual(await run('changed(limit)'), [false, true, 120]);
  assert.deepEqual(await run('changed(saving)'), [false, false, 120]);
  assert.deepEqual(await run('changed(limit)'), [true, false, 60]);
  assert.deepEqual(await run('changed(saving)'), [true, true, 60]);
  assert.deepEqual(await run('changed(saving)'), [true, false, 60]);
  assert.equal(settings.publicSettings().limitRefreshRate, true);
  console.log('ok: General switches, power-saving override and restore');

  const shown = once(win, 'show');
  win.showInactive();
  await shown;
  await run(`const api = window.agent, renderHooks = { rerenderTurn() {} };
    const msg = { type: 'agentMessage', id: 'a', text: 'begin' };
    const v = { id: 'chat', approvals: new Map(), turns: [{ id: 't', status: 'inProgress', items: [msg] }] };
    const S = { views: new Map([['chat', v]]), activeThreadId: 'chat' };
    ${queue}
    ThreadRender.renderAll(v, renderHooks);
    const output = () => document.querySelector('#transcript-inner .agent-msg .md').textContent;
    const waitHidden = (want) => new Promise(resolve => {
      const off = api.on.windowHidden(hidden => { if (hidden === want) { off(); resolve(); } });
    });
    document.body.insertAdjacentHTML('beforeend', '<span id="busy" class="spinner"></span>');
    const spinState = () => getComputedStyle(document.getElementById('busy')).animationPlayState;
    window.hiding = waitHidden(true); true`);
  assert.equal(await run('spinState()'), 'running');
  await run(`(async () => {
    // Some tray configurations keep reporting a visible page. The native
    // window event must disarm visual timers independently of that flag.
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.body.insertAdjacentHTML('beforeend', '<button id="balance-label"></button><button id="bg-chip"></button><div id="popover-layer"></div><span data-elapsed-start="1"></span>');
    const { $, h, icon, popover, relativeTime } = UI;
    const timers = new Map();
    let serial = 0;
    const setTimeout = (fn, ms) => { timers.set(++serial, { fn, ms }); return serial; };
    const setInterval = setTimeout, clearTimeout = id => timers.delete(id), clearInterval = clearTimeout;
    const refreshBalance = () => {};
    ${fnBody(controller, 'bindBalance')}
    }
    bindBalance();
    ${labels}
    ${read('renderer/features/background-tasks.js')}
    const tasks = Features.backgroundTasks({ S, $, h, icon, popover, tr: s => s,
      api: { bg: { list: async () => [{ id: 'job', status: 'running', started: Date.now() }] } } });
    const fire = ms => {
      for (const [id, timer] of [...timers]) {
        if (timer.ms !== ms) continue;
        timers.delete(id);
        timer.fn();
      }
    };
    fire(800);
    await tasks.refresh(true);
    window.activeTimers = () => {
      fire(0);
      return [...timers.values()].map(t => t.ms).sort((a,b) => a - b);
    };
    window.openTasks = tasks.open;
  })()`);
  assert.deepEqual(await run('activeTimers()'), [1000, 30000, 60000], 'no ticking for a closed process panel');
  assert.deepEqual(await run('openTasks(); activeTimers()'), [1000, 1000, 30000, 60000]);
  win.hide();
  await run('window.hiding');
  assert.equal(wc.backgroundThrottling, true);
  assert.equal(await run('spinState()'), 'paused');
  assert.deepEqual(await run('activeTimers()'), [], 'no visual maintenance timers in the tray');
  assert.deepEqual(await run(`(() => {
    msg.text += 'more'.repeat(500);
    ThreadRender.pace(msg, 5, () => true);
    for (let i = 0; i < 100; i++) scheduleTurnRender('chat', 't');
    window.showing = waitHidden(false);
    return [UI.frames.hidden, ThreadRender.paceBusy(), pendingRender.size, output()];
  })()`), [true, false, 1, 'begin']);
  win.showInactive();
  assert.equal(await run('window.showing.then(() => new Promise(resolve => requestAnimationFrame(() => resolve(output() === msg.text))))'), true);
  assert.equal(wc.backgroundThrottling, false);
  assert.equal(await run('spinState()'), 'running');
  assert.deepEqual(await run('activeTimers()'), [1000, 1000, 30000, 60000], 'restore each timer exactly once');
  await run('delete document.hidden; UI.closePopover(); true');
  console.log('ok: hidden updates coalesce, full text on the first restored frame');

  assert.deepEqual(await run(`(() => {
    const other = { type: 'agentMessage', id: 'other' };
    for (const [id, events] of Object.entries({
      t: [msg, msg], mixed: [msg, null, msg], status: [null, msg], multiple: [msg, other]
    })) {
      for (const item of events) scheduleTurnRender('chat', id, item);
    }
    scheduleTurnRender('background', 't', other);
    return [...pendingRender].map(([id, item]) => [id, item?.id ?? null]);
  })()`), [['t', 'a'], ['mixed', null], ['status', null], ['multiple', null]]);
  console.log('ok: only a single streaming reply can skip repainting the full turn');

  // Use synthetic streams only. A late capture from before a hide/show must
  // never take over the preview, even if both requests target the same ID.
  await run(`const requests = [], stopped = [];
    Object.defineProperty(navigator, 'mediaDevices', { value: {
      getUserMedia: () => new Promise(resolve => requests.push(resolve))
    } });
    const deliver = (index) => {
      const stream = new MediaStream();
      stream.getTracks = () => [{ stop: () => stopped.push(index) }];
      requests[index](stream);
    };
    HTMLMediaElement.prototype.play = async () => {};
    true`);
  for (const name of ['pip-layout', 'screen-pip']) await run(read(`renderer/${name}.js`));
  wc.send('screen:indicator', { active: true, pip: true, threads: [] });
  wc.send('screen:source', { id: 'synthetic' });
  assert.equal(await run('requests.length'), 1);
  await run('window.hiding = waitHidden(true); true');
  win.hide();
  await run('window.hiding');
  assert.equal(await run(`document.querySelector('.screen-pip') === null`), true);
  await run('window.showing = waitHidden(false); true');
  win.showInactive();
  await run('window.showing');
  assert.equal(await run('requests.length'), 2);
  await run('deliver(1); deliver(0)');
  assert.deepEqual(await run('stopped'), [0]);
  await run('window.hiding = waitHidden(true); true');
  win.hide();
  await run('window.hiding');
  assert.deepEqual(await run('stopped'), [0, 1]);
  console.log('ok: the hidden preview releases current and late streams');
  win.destroy();
}).catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => {
  clearTimeout(timeout);
  app.exit(process.exitCode || 0);
});
app.once('quit', () => fs.rmSync(dir, { recursive: true, force: true }));
