'use strict';

/*
 * Side chat renderer smoke test (no engines, no real window).
 * Run with Electron: node_modules/.bin/electron test/side-chat-render.electron.cjs
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const source = (file) => fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
const deadline = setTimeout(() => { console.error('timed out'); app.exit(1); }, 20000);

app.whenReady().then(async () => {
  app.dock?.hide();
  const win = new BrowserWindow({ show: false, width: 900, height: 700, webPreferences: { sandbox: true } });
  win.webContents.on('console-message', (_event, level, message) => { if (level >= 3) console.error(message); });
  await win.loadURL('data:text/html,<main id="host"></main>');
  const exec = (code) => win.webContents.executeJavaScript(code);
  const tick = () => exec('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');

  await exec(`
    window.I18N = { t: (s) => s };
    window.agent = {
      sideChat: {
        ask: async (input) => { (window.__asked ||= []).push(input); return { threadId: 'th_side', turnId: 'turn_1' }; },
        interrupt: async () => { window.__interrupted = true; },
        dispose: async () => { window.__disposed = true; }
      },
      on: { sideChatEvent: (cb) => { window.__emit = cb; } }
    };
    window.App = { sideChatTarget: () => ({ threadId: 'th_main', cwd: '/work', model: 'gpt-5', effort: 'high', title: '主对话' }) };
    window.Panel = {
      openSideChat: ({ sideChatId, title }) => {
        const pane = document.createElement('div');
        document.getElementById('host').appendChild(pane);
        const tab = { sideChatId, title, pane };
        window.__tab = tab;
        window.SideChat.render(tab, pane);
        return tab;
      }
    };
    ${source('renderer/markdown.js')}
    ${source('renderer/ui.js')}
    ${source('renderer/quote-text.js')}
    ${source('renderer/features/side-chat.js')}
    window.SideChat = window.Features.sideChat({
      tr: window.I18N.t, h: window.UI.h, icon: window.UI.icon, toast: () => {}, api: window.agent,
      panel: () => window.Panel, app: () => window.App, markdown: window.Markdown
    });
    window.SideChat.open({ text: '选中的文字', messageText: '这是完整的回复内容，供侧聊参考。' });
  `);

  assert.equal(await exec("window.__tab.title"), '侧边聊天');
  assert.equal(await exec("document.querySelector('.sidechat-quote-text').textContent.includes('选中的文字')"), true);
  assert.equal(await exec("document.querySelector('.sidechat-empty-desc').textContent"), '这里继续提问，不会打断主聊天');

  await exec(`
    const input = document.querySelector('.sidechat-input');
    input.value = '这段是什么意思？';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.sidechat-send').click();
  `);
  await tick();
  const asked = await exec('window.__asked && window.__asked[0]');
  assert.equal(asked.text.includes('用户引用（第 1 段）'), true);
  assert.equal(asked.text.includes('完整的回复内容'), true);
  assert.equal(asked.text.includes('说明：这段是什么意思？'), true);
  assert.equal(asked.cwd, '/work');
  assert.equal(await exec("document.querySelector('.sidechat-msg.user .sidechat-msg-quote').textContent.includes('选中的文字')"), true);
  assert.equal(await exec("document.querySelector('.sidechat-quote-bar').hidden"), true);

  await exec("window.__emit({ id: window.__tab.sideChatId, method: 'turn/started', params: {} })");
  await exec("window.__emit({ id: window.__tab.sideChatId, method: 'item/agentMessage/delta', params: { delta: '**回答**\\n\\n第二段' } })");
  await tick();
  assert.equal(await exec("document.querySelector('.sidechat-msg.assistant strong').textContent"), '回答');
  assert.equal(await exec("document.querySelectorAll('.sidechat-typing').length"), 1);

  await exec("window.__emit({ id: window.__tab.sideChatId, method: 'item/completed', params: { item: { type: 'agentMessage', text: '**回答**\\n\\n完整内容' } } })");
  await exec("window.__emit({ id: window.__tab.sideChatId, method: 'turn/completed', params: { turn: { status: 'completed' } } })");
  await tick();
  assert.equal(await exec("document.querySelector('.sidechat-typing') === null"), true);
  assert.equal(await exec("document.querySelector('.sidechat-msg.assistant').textContent.includes('完整内容')"), true);

  await exec("window.SideChat.dispose(window.__tab)");
  assert.equal(await exec("window.__disposed"), true);

  clearTimeout(deadline);
  win.destroy();
  app.exit(0);
}).catch((err) => {
  console.error(err);
  app.exit(1);
});
