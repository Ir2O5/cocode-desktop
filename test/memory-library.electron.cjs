'use strict';

// Real settings DOM and preload; IPC terminates in an isolated memory store.
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-memory-ui-'));
const project = 'p_aaaaaaaaaaaa';
process.env.CODEX_AGENT_HOME = root;
const mem = require('../src/main/memory.cjs');
const src = path.join(__dirname, '../src');
app.setPath('userData', path.join(root, 'profile'));
ipcMain.on('app:boot-language', (e) => { e.returnValue = 'zh'; });
const api = (channel, handler) => ipcMain.handle(channel, (_, ...args) => ({ ok: true, value: handler(...args) }));
api('settings:get', () => ({}));
api('projects:list', () => [{ id: project, name: 'Fixture Project' }]);
api('memory:list', (scope) => mem.listNotes(root, scope));
api('memory:change', (scope, edit) => mem.changeNote(root, scope, edit));
const files = ['i18n-en.js', 'i18n.js', 'markdown.js', 'ui.js', 'settings.js'];
fs.writeFileSync(path.join(root, 'view.html'), `<!doctype html><meta charset="utf-8"><div id="settings"></div><div id="toast-layer"></div>` +
  files.map((f) => `<script src="${pathToFileURL(path.join(src, 'renderer', f))}"></script>`).join(''));
app.whenReady().then(async () => {
  app.dock?.hide();
  const win = new BrowserWindow({ show: false, webPreferences: { preload: path.join(src, 'preload.cjs'), contextIsolation: true } });
  await win.loadFile(path.join(root, 'view.html'));
  const js = (code) => win.webContents.executeJavaScript(code);
  await js(`window.Connectors={reset(){}};window.Personas={OCCUPATIONS:[],INTERESTS:[],AGES:[]};Settings.open('personalization')`);
  async function wait(expr) {
    await js(`new Promise((ok,fail)=>{const start=Date.now();function check(){if (${expr}) ok(true);else if(Date.now()-start>3000) fail(Error('memory UI timeout'));else setTimeout(check,16)}check()})`);
  }
  const btn = (s) => `[...document.querySelectorAll('button')].find(b=>b.textContent===${JSON.stringify(s)})`;
  const select = "document.querySelector('[aria-label=\"记忆范围\"]')";
  await wait(select);
  await js(`${select}.value='${project}';${select}.dispatchEvent(new Event('change'))`);
  await wait('document.body.innerText.includes("没有匹配的记忆")');
  async function edit(button, text) {
    await js(`${btn(button)}.click()`);
    await wait("document.querySelector('.dialog-overlay:not(.leaving) .dialog')");
    await js(`{const d=document.querySelector('.dialog-overlay:not(.leaving)');${text ? `d.querySelector('input').value=${JSON.stringify(text)};` : ''}d.querySelector('button:last-child').click()}`);
  }
  await edit('添加记忆', 'Fixture alpha');
  await wait('document.body.innerText.includes("Fixture alpha")');
  await edit('更正', 'Fixture beta');
  await wait('document.body.innerText.includes("Fixture beta")');
  await edit('忘记');
  await wait('document.body.innerText.includes("没有匹配的记忆")');
  assert.deepEqual(mem.listNotes(root, project).notes, []);
  assert.deepEqual(mem.listNotes(root, 'global').notes, []);
  win.destroy();
  console.log('PASS: project selection, create, correct and forget through the settings DOM');
}).then(() => app.exit(0), (e) => { console.error(e.message); app.exit(1); });
app.on('quit', () => fs.rmSync(root, { recursive: true, force: true }));
