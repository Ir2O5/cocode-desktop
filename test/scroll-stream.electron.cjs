'use strict';

// Run with Electron. Compare renderer frame intervals under identical input,
// without relying on a particular monitor refresh rate or driving the desktop.
const { app } = require('electron');
const { createPassiveWindow } = require('./passive-window.cjs');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { fnBody } = require('./renderer-source.cjs');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-scroll-'));
app.setPath('userData', home);
const root = path.resolve(__dirname, '../src');

async function exercise(rich) {
  const { $, h } = UI;
  const tree = $('project-tree'), t = $('transcript');
  const msg = { type: 'agentMessage', id: 'answer', text: '**回复** ' + '正在检查。'.repeat(50) };
  const table = '|项目|说明|\n|---|---|\n' + '|耗时|测量结果|\n'.repeat(5);
  const code = '\n\n```js\n' + 'const value = items.map(item => item.name);\n'.repeat(10) + '```';
  const view = { id: 'chat', approvals: new Map(), turns: Array.from({ length: 500 }, (_, i) => ({
    id: 't' + i, status: 'completed', items: [
      { type: 'userMessage', id: 'u' + i, content: [{ type: 'text', text: '问题 ' + i }] },
      ...(rich ? [{ type: 'commandExecution', id: 'c' + i, status: 'completed',
        command: 'npm test', aggregatedOutput: 'passed\n'.repeat(20), exitCode: 0 }] : []),
      { type: 'agentMessage', id: 'a' + i, text: '**回答** ' + '正文。'.repeat(40) +
        (rich ? '\n\n' + (i % 2 ? table : '') + (i % 3 ? code : '') : '') }
    ]
  })) };
  view.turns.push({ id: 'live', status: 'inProgress', items: [msg] });
  const hooks = { rerenderTurn() {}, thinkingDisplayMode: () => 'detailed' };
  let reads = 0;
  const rect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function () {
    if (this.classList.contains('turn')) reads++;
    return rect.call(this);
  };
  Features.navigation({ $, tr: s => s }).bindScrubber();
  ThreadRender.renderAll(view, hooks);
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  for (let i = 0; i < 6; i++) await frame();
  const initialReads = reads;
  const stats = { initialReads, railAnimations: $('scrub-pop').getAnimations({ subtree: true }).length };
  for (const el of rich ? [t] : [tree, t]) {
    const start = paints, intervals = [];
    let last = await frame();
    for (let i = 0; i < 90; i++) {
      const deltaY = el === tree ? 31 : rich ? (i < 65 ? -365 : 250) : -55;
      el.dispatchEvent(new WheelEvent('wheel', { deltaY }));
      el.scrollTop += deltaY;
      if (i % 3 === 0) {
        msg.text += '字';
        ThreadRender.rerenderTurn(view, 'live', hooks, msg);
      }
      if (i % 12 === 0) {
        S.runningThreads.add('p0-' + (i / 12));
        renderSidebar();
      }
      const now = await frame();
      intervals.push(now - last);
      last = now;
    }
    const during = paints - start;
    const position = tree.scrollTop;
    const deadline = performance.now() + 1000;
    while (paints === start && performance.now() < deadline) await frame();
    await new Promise(resolve => setTimeout(resolve, 220));
    await frame();
    intervals.sort((a, b) => a - b);
    stats[el.id] = { during, total: paints - start, p95: +intervals[85].toFixed(2),
      max: +intervals.at(-1).toFixed(2), over25: intervals.filter(n => n > 25).length };
    if (position !== tree.scrollTop || (!rich && !position)) throw Error('sidebar lost its position');
    if (!$('scrub-pop').querySelector('.active')) throw Error('missing reading position');
    if (!document.querySelector('[data-turn="live"] .md').textContent.endsWith(msg.text.slice(-25))) throw Error('lost reply');
  }
  const active = +$('scrub-pop').querySelector('.active').dataset.index;
  const line = t.getBoundingClientRect().top + 80;
  const expected = [...$('transcript-inner').querySelectorAll('.turn')].findLastIndex(el => rect.call(el).top <= line);
  if (active !== expected) throw Error('wrong reading position: ' + active + ' vs ' + expected);
  if (!tree.querySelector('[data-drag-id="p0-5"] .spinner')) throw Error('stale status');
  if (rich && !$('transcript-inner').querySelector('.turn:not([data-turn-spacer]) .md pre')) throw Error('missing code');
  $('scrub-zone').dispatchEvent(new MouseEvent('mouseenter'));
  await frame();
  const pop = $('scrub-pop');
  stats.openAnimations = pop.getAnimations({ subtree: true }).length;
  const current = pop.querySelector('.active');
  stats.visible = current.offsetTop >= pop.scrollTop && current.offsetTop + current.offsetHeight <= pop.scrollTop + pop.clientHeight;
  t.scrollTop = t.scrollHeight;
  await frame();
  t.dispatchEvent(new WheelEvent('wheel', { deltaY: -20 }));
  t.scrollTop -= 20;
  const reading = t.scrollTop;
  msg.text += '字';
  ThreadRender.rerenderTurn(view, 'live', hooks, msg);
  await frame();
  await frame();
  stats.pulledBack = t.scrollTop > reading + 1;
  // A slow stream can pause for longer than the first wheel gesture.
  await new Promise(resolve => setTimeout(resolve, 250));
  msg.text += '字';
  ThreadRender.rerenderTurn(view, 'live', hooks, msg);
  for (let i = 0; i < 12; i++) await frame();
  stats.afterPause = t.scrollTop - reading;
  t.dispatchEvent(new WheelEvent('wheel', { deltaY: 4 }));
  t.scrollTop += 4;
  await frame();
  const partial = t.scrollTop;
  msg.text += '字';
  ThreadRender.rerenderTurn(view, 'live', hooks, msg);
  for (let i = 0; i < 6; i++) await frame();
  stats.afterNudge = t.scrollTop - partial;
  t.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }));
  t.scrollTop = t.scrollHeight;
  await frame();
  const bottom = t.scrollTop;
  msg.text += '\n\n' + '继续输出。'.repeat(30);
  ThreadRender.rerenderTurn(view, 'live', hooks, msg);
  for (let i = 0; i < 12; i++) await frame();
  stats.resumed = t.scrollTop > bottom + 1;
  return stats;
}

// Move only the isolated page's virtual pointer. A stationary cursor must not
// make every passing title change width, and menus must return after settling.
async function checkSidebarHover(wc) {
  const run = code => wc.executeJavaScript(code);
  const input = params => wc.debugger.sendCommand('Input.dispatchMouseEvent', params);
  wc.debugger.attach('1.3');
  try {
    const point = await run(`(() => {
      const tree = document.getElementById('project-tree');
      const row = [...tree.querySelectorAll('.project-row + .thread-row')].find(el =>
        el.querySelector('.thread-time') && el.getBoundingClientRect().top > 120);
      const { x, y } = row.getBoundingClientRect();
      return { x: x + 60, y: y + 15 };
    })()`);
    await input({ type: 'mouseMoved', ...point });
    const menuVisible = () => run(`(() => {
      const row = document.querySelector('#project-tree .thread-row:hover');
      if (!row) return 'pointer missed the sidebar row';
      return getComputedStyle(row.querySelector('.hover-only')).display !== 'none';
    })()`);
    assert.equal(await menuVisible(), true);
    for (let i = 0; i < 3; i++) {
      await input({ type: 'mouseWheel', ...point, deltaX: 0, deltaY: 30 });
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await menuVisible(), false, 'no hover menu while scrolling');
    }
    await run('new Promise(resolve => setTimeout(resolve, 220))');
    assert.equal(await menuVisible(), true, 'restore hover after scrolling');
  } finally { wc.debugger.detach(); }
}

app.whenReady().then(async () => {
  const page = path.join(home, 'index.html');
  fs.writeFileSync(page, `<meta charset="utf-8"><body style="display:flex">
    <aside class="sidebar-scroll" id="project-tree" style="flex:none;width:270px"></aside>
    <main class="transcript" id="transcript"><div class="transcript-inner" id="transcript-inner"></div></main>
    <div id="scrubber" class="scrubber"><div id="scrub-zone"></div><div id="scrub-pop" class="scrub-pop"></div></div>`);
  const win = createPassiveWindow({ width: 1100, height: 760,
    webPreferences: { backgroundThrottling: false, sandbox: true } });
  const run = code => win.webContents.executeJavaScript(code);
  const dirs = [root];
  if (process.env.COCODE_BENCH_BASE_SRC) dirs.unshift(process.env.COCODE_BENCH_BASE_SRC);
  for (const rich of [false, true]) for (const dir of dirs) {
    const read = name => fs.readFileSync(path.join(dir, 'renderer', name), 'utf8');
    await win.loadFile(page);
    await win.webContents.insertCSS(read('style.css'));
    win.showInactive();
    await run("window.I18N = { t: s => s, locale: () => 'zh-CN' }; window.agent = {platform:'test'}; document.documentElement.dataset.motion = 'full'");
    for (const file of ['markdown.js', 'ui.js', 'features/navigation.js', 'thread.js']) await run(read(file));
    await run("document.dispatchEvent(new Event('DOMContentLoaded'))");
    const source = read('app.js');
    const code = ['threadRow', 'renderSidebar', 'scheduleSidebarRefresh', 'bindSidebarRefresh'].map(name => fnBody(source, name))
      .filter(Boolean).map(body => body + '\n}').join('\n');
    const result = await run(`
      const { $, h, relativeTime, icon } = UI, tr = I18N.t;
      const S = { runningThreads: new Set(), doneThreads: new Set(), search: '' };
      const pluginLeadingNodes = () => [], isAutomationThread = () => false, awaitingApproval = () => false;
      const threadActivity = t => t.updatedAt, threadTitle = t => t.name, seenThreadRows = new Set();
      let sidebarRefreshFrame = null, paints = 0, sidebarPrimed = false;
      ${code}
      function renderSidebarInner() {
        paints++;
        const tree = $('project-tree');
        tree.innerHTML = '';
        for (let i = 0; i < 40; i++) {
          const group = h('div.project-group', null, h('div.project-row', { text: 'Project ' + i }));
          for (let j = 0; j < 6; j++) group.appendChild(threadRow(null, { id: 'p'+i+'-'+j, name: '会话 '+j, updatedAt: 1000 }));
          tree.appendChild(group);
        }
      }
      if (typeof bindSidebarRefresh === 'function') bindSidebarRefresh();
      renderSidebar();
      (${exercise.toString()})(${rich})`);
    console.log(rich ? 'rich' : 'plain', dir === root ? 'current' : 'baseline', JSON.stringify(result));
    if (dir === root) {
      assert.ok(result.initialReads < 50);
      assert.ok(result.railAnimations < 50, 'building the rail must not animate every hidden row');
      assert.ok(result.openAnimations < 50 && result.visible, 'open the rail at the current chapter');
      assert.equal(result.pulledBack, false, 'streaming must not undo the first wheel delta');
      assert.ok(Math.abs(result.afterPause) <= 1, 'a late token must respect the reading position');
      assert.ok(Math.abs(result.afterNudge) <= 1, 'a partial downward scroll must not resume tracking');
      assert.ok(result.resumed, 'returning to the bottom should resume tracking');
      if (!rich) await checkSidebarHover(win.webContents);
      for (const id of rich ? ['transcript'] : ['project-tree', 'transcript']) {
        assert.equal(result[id].during, 0);
        assert.equal(result[id].total, 1);
      }
    }
  }
  win.destroy();
}).then(() => app.quit(), err => { console.error(err); app.exit(1); });
app.once('quit', () => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
