'use strict';

/*
 * Streaming table DOM reuse (Electron harness).
 *
 * The parser keeps complete rows and the renderer ships only the changing tail
 * to the live node. Verify against full renders that DOM content, row nodes,
 * selection, horizontal scroll and fallback paths stay intact.
 *
 * Run: ./node_modules/.bin/electron test/markdown-table-dom.electron.cjs
 */

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-table-dom-'));
app.setPath('userData', path.join(dir, 'profile'));
const timeout = setTimeout(() => { console.error('FAIL table DOM test timed out'); app.exit(2); }, 30000);
app.on('quit', () => fs.rmSync(dir, { recursive: true, force: true }));

async function checks() {
  UI.applyMotion({ motionPreference: 'full', powerSaving: false, limitRefreshRate: false });
  const style = document.createElement('style');
  style.textContent = '.transcript table { min-width: 2000px; }';
  document.head.appendChild(style);

  const turn = (id, status) => ({
    id, status, startedAt: Date.now(), items: [
      { id: `${id}u`, type: 'userMessage', content: [{ type: 'text', text: '表格' }] },
      { id: `${id}a`, type: 'agentMessage', status, text: '准备' }
    ]
  });
  const live = turn('live', 'inProgress');
  const view = { id: 'sample', turns: [live], approvals: new Map() };
  const hooks = { thinkingDisplayMode: () => 'auto', rerenderTurn: id => ThreadRender.rerenderTurn(view, id, hooks) };
  ThreadRender.renderAll(view, hooks);
  const md = () => document.querySelector('[data-turn="live"] .agent-msg .md');
  const render = (src, done = false) => {
    live.status = done ? 'completed' : 'inProgress';
    live.items[1].status = done ? 'completed' : 'inProgress';
    live.items[1].text = src;
    hooks.rerenderTurn('live');
    return md();
  };
  const expectedHtml = src => {
    const holder = document.createElement('div');
    holder.innerHTML = Markdown.render(src);
    return holder.innerHTML;
  };
  const rows = n => Array.from({ length: n }, (_, i) => `| 第${i}行 | **值${i}** \\| 竖线 | \`c${i}\` |`).join('\n');
  const header = '| 名称 | 内容 | 代码 |\n|:---|---:|---:|\n';
  const results = [];

  // 1. A growing table: every frame equals a full render and completed rows keep identity.
  const full = header + rows(120) + '\n';
  render('预热');
  let firstRow, wrapper, anchorRow, anchorText;
  for (let i = 1; i <= 60; i++) {
    const src = full.slice(0, Math.ceil(i * full.length / 60));
    const root = render(src);
    if (root.innerHTML !== expectedHtml(src)) throw Error(`frame HTML mismatch at ${i}`);
    const tr = root.querySelectorAll('tbody tr');
    if (i === 5) { firstRow = tr[0]; wrapper = root.querySelector('.md-table-wrap'); }
    if (firstRow && tr[0] !== firstRow) throw Error(`first row node changed at ${i}`);
    if (i === 25) { anchorRow = tr[Math.min(30, tr.length - 1)]; anchorText = anchorRow.querySelector('td').firstChild; }
    if (i === 59) {
      const range = document.createRange();
      range.selectNodeContents(anchorText);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      wrapper.scrollLeft = 37;
    }
  }
  if (md().querySelectorAll('tbody tr').length !== 120) throw Error('row count');
  if (md().querySelector('.md-table-wrap') !== wrapper) throw Error('table wrapper replaced');
  if (anchorRow !== md().querySelectorAll('tbody tr')[30] || !anchorRow.isConnected) throw Error('middle row replaced');
  if (wrapper.scrollLeft !== 37) throw Error(`scrollLeft lost: ${wrapper.scrollLeft}`);
  if (getSelection().rangeCount !== 1 || !getSelection().getRangeAt(0).startContainer.isConnected) throw Error('selection lost');
  if (anchorText.parentElement.textContent !== '第30行') throw Error(`anchor text changed: ${anchorText.parentElement.textContent}`);
  if (md().__sig !== Markdown.render(full)) throw Error('full signature mismatch');
  if (md().querySelector('[data-md-light-table]')) throw Error('marker attribute leaked');
  for (const tbody of md().querySelectorAll('tbody')) {
    if (tbody.__mdStableCount !== undefined || tbody.__mdStableHtml !== undefined) throw Error('metadata leaked');
  }
  results.push('120-row streaming: exact DOM, stable rows, selection, scrollLeft');

  // 2. Column changes, shrinking rows, multiple tables and a completed final render.
  const wider = '| 名称 | 内容 | 代码 | 额外 |\n|:---|---:|---:|:---:|\n';
  let root = render(wider + rows(8) + '\n');
  if (root.querySelectorAll('tbody tr').length !== 8 || root.innerHTML !== expectedHtml(live.items[1].text)) throw Error('column change reset');
  root = render(wider + rows(3) + '\n');
  if (root.querySelectorAll('tbody tr').length !== 3 || root.innerHTML !== expectedHtml(live.items[1].text)) throw Error('shrink');
  const multi = 'intro\n\n| A | B |\n|---|---|\n' + Array.from({ length: 30 }, (_, i) => `| a${i} | b${i} |`).join('\n') +
    '\n\n中间段落\n\n| C | D |\n|---|---|\n' + Array.from({ length: 12 }, (_, i) => `| c${i} | d${i} |`).join('\n') + '\n\n结尾段落继续输出';
  for (let i = 1; i <= 25; i++) {
    const src = multi.slice(0, Math.ceil(i * multi.length / 25));
    root = render(src);
    const expected = document.createElement('div');
    expected.innerHTML = Markdown.render(src);
    const actualTables = root.querySelectorAll('table');
    const expectedTables = expected.querySelectorAll('table');
    if (actualTables.length !== expectedTables.length) throw Error(`table count at frame ${i}`);
    for (let t = 0; t < actualTables.length; t++) {
      if (actualTables[t].innerHTML !== expectedTables[t].innerHTML) throw Error(`table ${t} mismatch at frame ${i}`);
    }
    if (root.textContent !== expected.textContent) throw Error(`text mismatch at frame ${i}`);
  }
  if (root.querySelectorAll('table')[0].querySelectorAll('tbody tr').length !== 30) throw Error('first table rows');
  if (root.querySelectorAll('table')[1].querySelectorAll('tbody tr').length !== 12) throw Error('second table rows');
  results.push('column changes, shrinking, multi-table streaming and prose tail');

  // 3. A fresh node built from the cached tail still materializes every row.
  const many = header + rows(80) + '\n';
  render(many.slice(0, 600));
  document.getElementById('transcript-inner').innerHTML = '';
  render(many);
  const fresh = md();
  if (!fresh || fresh.querySelectorAll('tbody tr').length !== 80) throw Error('fresh light node missing stable rows');
  if (fresh.innerHTML !== expectedHtml(many)) throw Error('fresh light DOM mismatch');
  if (fresh.querySelector('[data-md-light-table]')) throw Error('fresh marker leaked');
  results.push('fresh node materializes cached rows');

  // 4. Final non-streaming turn matches a full render.
  root = render(full, true);
  if (root.querySelectorAll('tbody tr').length !== 120) throw Error('final rows');
  if (root.innerHTML !== expectedHtml(full)) throw Error('final DOM mismatch');
  results.push('completed turn final render');

  // A list at the typing edge shares the same DOM checkpoint machinery.
  // Compare to a full paint without wrappers, then check live fade identity.
  const compareList = (text) => {
    const actual = render(text).innerHTML;
    const fresh = document.createElement('div');
    fresh.innerHTML = Markdown.render(text);
    const copy = md().cloneNode(true);
    for (const span of copy.querySelectorAll('.tok')) span.replaceWith(span.textContent);
    if (copy.innerHTML !== fresh.innerHTML) throw Error('streaming list mismatch');
    return actual;
  };
  let list = Array.from({ length: 25 }, (_, i) => `- **测试${i}** 继续`).join('\n');
  compareList(list);
  const first = md().querySelector('li strong .tok');
  getSelection().selectAllChildren(first);
  const selected = getSelection().toString();
  const inner = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
  let parsedChars = 0;
  Object.defineProperty(Element.prototype, 'innerHTML', { ...inner, set(value) {
    if (this.classList.contains('md')) parsedChars += value.length;
    inner.set.call(this, value);
  } });
  try {
    for (let i = 0; i < 16; i++) {
      list += i % 4 === 0 ? '\n- 新' : '字';
      compareList(list);
      if (md().querySelector('li strong .tok') !== first || !selected || getSelection().toString() !== selected) {
        throw Error('list selection or fade restarted');
      }
    }
  } finally { Object.defineProperty(Element.prototype, 'innerHTML', inner); }
  if (parsedChars >= Markdown.render(list).length) throw Error('parsed completed list items again');
  if (!md().querySelector('li:last-child .tok')) throw Error('new list item lost its animation');
  ThreadRender.renderAll(view, hooks);
  const reloaded = md().querySelector('li:first-child .tok');
  compareList(list += '续');
  if (!reloaded || md().querySelector('li:first-child .tok') !== reloaded) throw Error('reloaded list lost its fade checkpoint');
  document.documentElement.dataset.motion = 'reduced';
  compareList(list += '减');
  if (md().querySelector('.tok')) throw Error('motion switch left animated items');
  document.documentElement.dataset.motion = 'full';
  compareList(list += '增');
  if (!md().querySelector('li:first-child .tok')) throw Error('motion did not resume');
  compareList(list += '字'.repeat(900));
  if (md().querySelector('.tok')) throw Error('fades exceeded the block budget');
  compareList(list += '\n- **末尾**');
  if (md().querySelector('.tok')) throw Error('the next frame lost the prefix token count');
  document.getElementById('transcript-inner').replaceChildren();
  compareList(list += '更新');
  list = list.replace('测试0', '编辑');
  compareList(list);
  if (render(list, true).innerHTML !== expectedHtml(list)) throw Error('finished list mismatch');
  results.push(`incremental list: stable selection, animations, motion and budget changes, ${parsedChars} parsed characters`);
  return results;
}

(async () => {
  await app.whenReady();
  app.dock?.hide();
  const win = new BrowserWindow({ show: false, width: 900, height: 760, webPreferences: { sandbox: true, backgroundThrottling: false } });
  const html = path.join(dir, 'replay.html');
  const css = pathToFileURL(path.resolve('src/renderer/style.css')).href;
  fs.writeFileSync(html, '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="' + css +
    '"><style>html,body,.transcript{height:100%;margin:0}.transcript{overflow:auto}</style>' +
    '<div id="transcript" class="transcript"><div id="transcript-inner" class="transcript-inner"></div></div>');
  await win.loadFile(html);
  const js = code => win.webContents.executeJavaScript(code);
  await js("window.I18N={t:s=>s,locale:()=>'zh-CN'};window.agent={platform:'darwin'};0");
  for (const name of ['renderer/markdown', 'renderer/ui', 'shared/agent-message', 'renderer/thread']) {
    await js(fs.readFileSync(`src/${name}.js`, 'utf8') + '\n;0');
  }
  const results = await js('(' + checks.toString() + ')()');
  for (const line of results) console.log('PASS ' + line);
  clearTimeout(timeout);
  win.destroy();
  app.quit();
})().catch(err => {
  console.error('FAIL ' + (err && err.stack || err));
  app.exit(1);
});
