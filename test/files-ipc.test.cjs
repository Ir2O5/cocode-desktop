'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-files-ipc-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.CODEX_AGENT_HOME = path.join(tmp, 'config');
const { registerFileIpc } = require('../src/main/ipc/files.cjs');
const outputs = require('../src/main/outputs.cjs');
const projects = require('../src/main/projects.cjs');
const { PROJECTS_FILE } = require('../src/main/paths.cjs');
assert.ok(PROJECTS_FILE.startsWith(tmp + path.sep));
fs.mkdirSync(process.env.CODEX_AGENT_HOME);

function setup() {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const project = path.join(home, 'workspace');
  const nested = path.join(project, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  const index = [{ id: 'one', path: project, folders: [nested] }];
  fs.writeFileSync(PROJECTS_FILE, JSON.stringify(index));
  const opened = [], revealed = [], handlers = {};
  let win = null;
  const services = registerFileIpc({
    handle(channel, fn) {
      assert.equal(handlers[channel], undefined);
      handlers[channel] = fn;
    },
    app: { getPath: (key) => { assert.equal(key, 'home'); return home; } },
    dialog: {},
    shell: {
      openPath(file) { opened.push(file); return ''; },
      showItemInFolder(file) { revealed.push(file); }
    },
    getMainWindow: () => win,
    projects,
    outputs,
    localPreviewServer: { open: (file, root) => ({ file, root }) }
  });
  return { home, project, nested, handlers, services, opened, revealed, setWindow(value) { win = value; } };
}

test('preview and shell actions recover the same unique local file without opening ambiguous or remote paths', async () => {
  const { home, nested, project, handlers, opened, revealed } = setup();
  const name = '报告.md';
  const actual = path.join(nested, name);
  const link = '~/workspace/' + name;
  fs.writeFileSync(actual, '# content');
  const data = await handlers['outputs:preview'](link);
  assert.equal(data.path, actual);
  assert.equal(data.kind, 'markdown');
  assert.equal(await handlers['shell:open-path'](link), '');
  await handlers['shell:show-in-folder'](link);
  assert.deepEqual(opened, [actual]);
  assert.deepEqual(revealed, [actual]);

  const remote = path.join(tmp, 'elsewhere', name);
  await assert.rejects(handlers['shell:open-path'](remote), /文件不存在|does not exist/);
  await assert.rejects(handlers['outputs:preview'](remote), { code: 'ENOENT' });
  fs.writeFileSync(path.join(home, name), 'duplicate');
  await assert.rejects(handlers['outputs:preview'](link), { code: 'ENOENT' });
  await assert.rejects(handlers['shell:open-path'](link), /文件不存在|does not exist/);
  await assert.rejects(handlers['shell:show-in-folder'](link), /本地未找到|not found/);
  assert.equal(await handlers['shell:open-path'](name), '');
  assert.deepEqual(opened, [actual]);
  assert.deepEqual(revealed, [actual]);
  fs.writeFileSync(path.join(project, name), 'exact');
  assert.equal((await handlers['outputs:preview'](link)).text, 'exact');
});

test('scripts and executable files are revealed instead of being launched, including recovered paths', async () => {
  const { project, nested, handlers, opened, revealed } = setup();
  const script = path.join(nested, 'run.sh');
  fs.writeFileSync(script, '');
  await handlers['shell:open-path'](path.join(project, 'run.sh'));
  assert.deepEqual(revealed, [script]);
  if (process.platform !== 'win32') {
    const binary = path.join(project, 'run');
    fs.writeFileSync(binary, '', { mode: 0o755 });
    await handlers['shell:open-path'](binary);
    assert.equal(revealed[1], binary);
  }
  assert.deepEqual(opened, []);
});

test('browser preview selects the closest registered folder and refreshes scope once per call without probing mounts', async (t) => {
  const { handlers, services, home, project, nested } = setup();
  const browser = handlers['outputs:browser-preview'];
  assert.equal(browser, services.browserPreview);
  const file = path.join(nested, 'sub', 'report.html');
  const read = t.mock.method(fs, 'readFileSync');
  const exists = t.mock.method(fs, 'existsSync');
  assert.deepEqual(await browser(file), { file, root: nested });
  assert.equal(read.mock.calls.filter((call) => call.arguments[0] === PROJECTS_FILE).length, 1);
  assert.equal(exists.mock.callCount(), 0);
  fs.writeFileSync(PROJECTS_FILE, JSON.stringify([{ id: 'one', path: project }]));
  assert.deepEqual(await browser(file), { file, root: project });
  await assert.rejects(browser(path.join(home, 'test.svg')), /独立项目目录/);
  await assert.rejects(browser(path.join(project, 'script.js')), /无效的预览文件|Invalid preview file/);
});

test('project listings, editing and PDF bytes use the registered file services', async () => {
  const { handlers, nested } = setup();
  const file = path.join(nested, 'note.txt');
  fs.writeFileSync(file, 'draft');
  const { items } = await handlers['projects:files']({ projectId: 'one', parts: ['nested'] });
  assert.deepEqual(items.map((item) => item.path), [file]);
  await assert.rejects(handlers['projects:files']({ projectId: 'one', parts: ['..'] }));
  const draft = await handlers['preview:text'](file);
  assert.equal(draft.text, 'draft');
  await handlers['preview:save-text'](file, { ...draft, text: 'edited' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited');
  const pdf = path.join(nested, 'sample.pdf');
  fs.writeFileSync(pdf, '%PDF-test');
  assert.deepEqual(await handlers['outputs:pdf-data'](pdf), Buffer.from('%PDF-test'));
  await assert.rejects(handlers['outputs:pdf-data']('sample.pdf'), /无效的 PDF 路径/);
});

test('a delayed preview capture cannot read a replacement window', async () => {
  const { handlers, setWindow } = setup();
  const capture = handlers['preview:capture'];
  await assert.rejects(capture({}), /窗口不可用/);
  const win = {
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 500, height: 500 }),
    webContents: { invalidate() {}, capturePage: () => assert.fail('wrong window') }
  };
  setWindow(win);
  const pending = capture({ x: 0, y: 0, width: 100, height: 100 });
  setWindow({ ...win });
  await assert.rejects(pending, /窗口不可用/);
});
