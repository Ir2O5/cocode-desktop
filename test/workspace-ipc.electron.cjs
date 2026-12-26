'use strict';

// Exercise the real sandboxed preload against the workspace handlers. Both
// windows have the preload, only the current main window may use these methods.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, ipcMain } = require('electron');
const { createPassiveWindow } = require('./passive-window.cjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-workspace-bridge-'));
process.env.CODEX_AGENT_HOME = root;
app.setPath('userData', path.join(root, 'profile'));
const { createIpcHandler } = require('../src/main/ipc/handler.cjs');
const { registerWorkspaceIpc } = require('../src/main/ipc/workspace.cjs');
const preload = path.join(__dirname, '../src/preload.cjs');
const timeout = setTimeout(() => app.exit(1), 30000);
ipcMain.on('app:boot-language', (event) => { event.returnValue = 'zh'; });
app.on('quit', () => fs.rmSync(root, { recursive: true, force: true }));

app.whenReady().then(async () => {
  let main;
  let writes = 0;
  const copied = [];
  const getMainWindow = () => main;
  registerWorkspaceIpc({
    handle: createIpcHandler({ ipcMain, getMainWindow }), getMainWindow,
    app: { getPath: (key) => path.join(root, key) },
    clipboard: { writeText: (value) => copied.push(value) },
    windowDialogs: { open: async () => ({ canceled: true, filePaths: [] }) },
    writeConfig: () => { writes++; }
  });
  const create = () => createPassiveWindow({ webPreferences: { preload, contextIsolation: true, sandbox: true } });
  main = create();
  const other = create();
  await Promise.all([main.loadURL('about:blank'), other.loadURL('about:blank')]);
  const js = (source) => main.webContents.executeJavaScript(source);
  const denied = await other.webContents.executeJavaScript(`Promise.all([
    window.agent.projects.list(), window.agent.memory.dismiss('note'),
    window.agent.copy('blocked'), window.agent.outputs.load('other')
  ].map(p => p.then(() => false, e => /Invalid (workspace|preview) sender/.test(e.message))))`);
  assert.deepEqual(denied, [true, true, true, true]);
  assert.equal(writes, 0);
  assert.deepEqual(copied, []);
  const [project] = await js('window.agent.projects.list()');
  assert.equal(writes, 1);
  assert.equal(path.dirname(project.path), root);
  const file = path.join(project.path, 'report.txt');
  fs.writeFileSync(file, 'fixture');
  const result = await js(`(async () => {
    const api = window.agent;
    const [project] = await api.projects.list();
    const { items } = await api.projects.files({ projectId: project.id });
    const [row] = await api.statPaths([items[0].path]);
    const scan = await api.outputs.scan(project.path, 0, { include: [row.path], threadId: 'demo' });
    const preview = await api.outputs.preview(scan.items[0].path);
    await api.copy(preview.text);
    const initial = await api.memory.status(['note'], project.id);
    const saved = await api.memory.add('note', project.id, 'demo');
    const notes = await api.memory.list(project.id);
    return [initial[0], saved, notes.notes[0].text, await api.pickFolder(), scan.complete];
  })()`);
  assert.deepEqual(result, ['new', 'written', 'note', null, true]);
  assert.deepEqual(copied, ['fixture']);
  assert.equal(writes, 1);
  const old = main;
  main = other;
  await assert.rejects(old.webContents.executeJavaScript("window.agent.copy('old')"), /Invalid workspace sender/);
  await js("window.agent.copy('current')");
  assert.deepEqual(copied, ['fixture', 'current']);
  old.destroy();
  main.destroy();
  clearTimeout(timeout);
  console.log('ok: sandboxed workspace APIs, file preview, memory, attachments and window identity');
  app.exit(0);
}).catch((err) => { console.error(err); app.exit(1); });
