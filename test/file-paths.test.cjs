'use strict';

/*
 * A path written in a conversation must become the file the user meant.
 *
 * The failure this guards (2026-11-06): `~/.codex-agent/…` was treated as a
 * workspace-relative path, so the viewer showed
 * `/Users/…/Example project/~/.codex-agent/…` and reported 本地未找到该文件
 * for a file that exists.
 */

const assert = require('assert');
const path = require('path');
const filePaths = require('../src/shared/file-paths.js');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const HOME = '/Users/tester';
const CWD = '/Users/tester/Desktop/project';

test('~ paths resolve to the home directory, not the workspace', () => {
  assert.strictEqual(
    filePaths.resolve('~/.codex-agent/engines/opencode/home/.local/share/opencode/auth.json', CWD, HOME),
    '/Users/tester/.codex-agent/engines/opencode/home/.local/share/opencode/auth.json'
  );
});

test('a bare ~ is the home directory', () => {
  assert.strictEqual(filePaths.resolve('~', CWD, HOME), HOME);
});

test('absolute paths are kept as written', () => {
  assert.strictEqual(filePaths.resolve('/etc/hosts', CWD, HOME), '/etc/hosts');
});

test('relative paths still get the workspace prefix', () => {
  assert.strictEqual(filePaths.resolve('src/app.js', CWD, HOME), '/Users/tester/Desktop/project/src/app.js');
  assert.strictEqual(filePaths.resolve('./src/app.js', CWD, HOME), '/Users/tester/Desktop/project/src/app.js');
});

test('a trailing line and column is not part of the file name', () => {
  assert.strictEqual(filePaths.resolve('src/app.js:42', CWD, HOME), '/Users/tester/Desktop/project/src/app.js');
  assert.strictEqual(filePaths.resolve('src/app.js:42:7', CWD, HOME), '/Users/tester/Desktop/project/src/app.js');
  assert.strictEqual(filePaths.resolve('~/.zshrc:12', CWD, HOME), '/Users/tester/.zshrc');
});

test('a drive letter is an absolute path, not a line number', () => {
  assert.strictEqual(filePaths.resolve('C:\\Users\\me\\notes.md', CWD, HOME), 'C:\\Users\\me\\notes.md');
});

test('UNC paths are absolute too', () => {
  assert.strictEqual(filePaths.resolve('\\\\server\\share\\report.md', CWD, HOME), '\\\\server\\share\\report.md');
});

test('a quoted Windows path loses the quotation marks', () => {
  assert.strictEqual(filePaths.resolve('"C:\\Users\\me\\报告.docx"', CWD, HOME), 'C:\\Users\\me\\报告.docx');
});

test('%20 in markdown links becomes a space', () => {
  assert.strictEqual(
    filePaths.resolve('/Users/tester/Application%20Support/note.md', CWD, HOME),
    '/Users/tester/Application Support/note.md'
  );
});

test('a literal percent that is not an escape stays intact', () => {
  assert.strictEqual(filePaths.resolve('/tmp/100%done.txt', CWD, HOME), '/tmp/100%done.txt');
});

test('an empty target stays empty', () => {
  assert.strictEqual(filePaths.resolve('', CWD, HOME), '');
});

test('a thread without a workspace keeps relative paths relative', () => {
  assert.strictEqual(filePaths.resolve('notes.md', '', HOME), 'notes.md');
});

test('Git Bash, Cygwin and WSL drive paths map to the Windows drive', () => {
  const winHome = 'C:\\Users\\tester';
  const winCwd = 'C:\\Users\\tester\\Desktop\\project';
  assert.strictEqual(filePaths.resolve('/c/Users/tester/Desktop/报告.docx', winCwd, winHome), 'C:/Users/tester/Desktop/报告.docx');
  assert.strictEqual(filePaths.resolve('/mnt/c/Users/tester/Desktop/报告.docx', winCwd, winHome), 'C:/Users/tester/Desktop/报告.docx');
  assert.strictEqual(filePaths.resolve('/cygdrive/c/Users/tester/Desktop/报告.docx', winCwd, winHome), 'C:/Users/tester/Desktop/报告.docx');
  assert.strictEqual(filePaths.resolve('/C:/Users/tester/Desktop/报告.docx', winCwd, winHome), 'C:/Users/tester/Desktop/报告.docx');
});

test('POSIX drive paths are not rewritten on a POSIX filesystem', () => {
  assert.strictEqual(filePaths.resolve('/c/Users/tester/a.md', CWD, HOME), '/c/Users/tester/a.md');
  assert.strictEqual(filePaths.resolve('/mnt/c/Users/tester/a.md', CWD, HOME), '/mnt/c/Users/tester/a.md');
});

test('a shell-written Windows path resolves to the file the turn actually touched', () => {
  const win = {
    cwd: 'C:\\work',
    turns: [{ items: [{ type: 'commandExecution', command: 'office create /c/Users/me/Desktop/说明.docx', commandActions: [] },
      { type: 'fileChange', changes: [{ path: '/c/Users/me/Desktop/说明.docx' }] }] }]
  };
  assert.strictEqual(filePaths.resolveIn('说明.docx', win, 'C:\\Users\\me'), 'C:/Users/me/Desktop/说明.docx');
});

test('file names compare across NFC/NFD and Windows case', () => {
  const nfc = 'café.docx';
  const nfd = 'cafe\u0301.docx';
  assert.ok(filePaths.sameName(nfc, nfd, 'darwin'), 'macOS may hand back NFD');
  assert.ok(!filePaths.sameName('Notes.md', 'notes.md', 'linux'), 'Linux is case-sensitive');
  assert.ok(filePaths.sameName('Notes.md', 'notes.md', 'win32'), 'Windows is not');
});

test('expandHome leaves non-home paths alone', () => {
  assert.strictEqual(filePaths.expandHome('/tmp/x', HOME), '/tmp/x');
  assert.strictEqual(filePaths.expandHome('~', HOME), HOME);
});

test('a bare name the conversation wrote outside the workspace opens that file', () => {
  const view = {
    cwd: CWD,
    turns: [{ items: [
      { type: 'fileChange', changes: [{ path: '/Users/me/Desktop/说明.md' }] },
      { type: 'dynamicToolCall', arguments: { file_path: '/Users/me/Downloads/report.pdf' } }
    ] }]
  };
  assert.strictEqual(filePaths.resolveIn('说明.md', view, HOME), '/Users/me/Desktop/说明.md');
  assert.strictEqual(filePaths.resolveIn('report.pdf', view, HOME), '/Users/me/Downloads/report.pdf');
  assert.strictEqual(filePaths.resolveIn('other.md', view, HOME), `${CWD}/other.md`, 'unknown names keep the workspace answer');
  assert.strictEqual(filePaths.resolveIn('/abs/说明.md', view, HOME), '/abs/说明.md', 'absolute paths are never redirected');
});

test('a touched file inside the workspace wins over a same-named file elsewhere', () => {
  const view = { cwd: CWD, turns: [{ items: [
    { type: 'fileChange', changes: [{ path: `${CWD}/README.md` }] },
    { type: 'fileChange', changes: [{ path: '/Users/me/Desktop/README.md' }] }
  ] }] };
  assert.strictEqual(filePaths.resolveIn('README.md', view, HOME), `${CWD}/README.md`);
  assert.strictEqual(filePaths.resolveIn('src/app.js:42', { cwd: CWD, turns: [] }, HOME), `${CWD}/src/app.js`);
});

test('suffix matching respects path boundaries and Windows case', () => {
  const view = { cwd: CWD, outputs: [{ path: '/Users/me/Desktop/my说明.md' }], turns: [] };
  assert.strictEqual(filePaths.resolveIn('说明.md', view, HOME), `${CWD}/说明.md`);
  const win = { cwd: 'C:\\work', turns: [{ items: [{ changes: [{ path: 'C:\\Users\\me\\Desktop\\Notes.MD' }] }] }] };
  assert.strictEqual(filePaths.resolveIn('notes.md', win, 'C:\\Users\\me'), 'C:\\Users\\me\\Desktop\\Notes.MD');
});

let failed = 0;
for (const t of tests) {
  try {
    t.fn();
    console.log(`  ok   ${t.name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${t.name}\n       ${err.message}`);
  }
}
console.log(`\n${tests.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
