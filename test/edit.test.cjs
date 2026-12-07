'use strict';

/*
 * `edit` command.
 *
 * The feature exists because codex's only precise-edit tool is `apply_patch`, a
 * free-form tool the account gateway cannot carry: it serialises the arguments as
 * JSON and codex rejects the call. Families on that channel (Gemini today) were
 * left with "rewrite the whole file to change one line".
 *
 * The rules below are the ones that matter in practice — refusing ambiguity is
 * the whole point, because "replace the first match" silently corrupts the wrong
 * line and the model has no way to notice.
 *
 * Run: node test/edit.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(ROOT, 'tools');
const EDIT = path.join(TOOLS, 'lib/edit.cjs');
let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  FAIL ${name}\n         ${err.message}\n`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-edit-'));

/** Run the implementation directly on node — the wrapper only picks the binary. */
function run(args, input) {
  return spawnSync(process.execPath, [EDIT, ...args], {
    cwd: tmp,
    input: input === undefined ? '' : input,
    encoding: 'utf8',
  });
}

function write(name, text) {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, text);
  return p;
}

function read(name) {
  return fs.readFileSync(path.join(tmp, name), 'utf8');
}

process.stdout.write('\nedit: files in place\n');

test('implementation and both wrappers exist', () => {
  for (const rel of ['lib/edit.cjs', 'bin/edit', 'bin/edit.cmd']) {
    assert.ok(fs.existsSync(path.join(TOOLS, rel)), `${rel} missing`);
  }
  const mode = fs.statSync(path.join(TOOLS, 'bin/edit')).mode;
  assert.ok(mode & 0o100, 'bin/edit must be executable');
});

test('the wrapper refuses to run outside CoCode', () => {
  const r = spawnSync(path.join(TOOLS, 'bin/edit'), ['x'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
  assert.strictEqual(r.status, 1);
  assert.ok(/请在 CoCode 中使用/.test(r.stderr), r.stderr);
});

process.stdout.write('\nedit: replacing\n');

test('a unique anchor is replaced in place', () => {
  write('a.txt', 'one\ntwo\nthree\n');
  const r = run(['a.txt', '--old', 'two', '--new', 'TWO']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(read('a.txt'), 'one\nTWO\nthree\n');
  assert.ok(/第 2 行/.test(r.stdout), r.stdout);
});

test('a multi-line block arrives on stdin', () => {
  write('b.py', 'def f():\n    return 1\n');
  const patch = '<<<<<<< OLD\ndef f():\n    return 1\n=======\ndef f():\n    return 42\n>>>>>>> NEW\n';
  const r = run(['b.py'], patch);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(read('b.py'), 'def f():\n    return 42\n');
});

test('a block that matches twice is refused, file untouched', () => {
  write('c.txt', 'x=1\nx=1\n');
  const r = run(['c.txt', '--old', 'x=1', '--new', 'x=2']);
  assert.strictEqual(r.status, 4);
  assert.ok(/匹配到 2 处/.test(r.stderr), r.stderr);
  assert.strictEqual(read('c.txt'), 'x=1\nx=1\n');
});

test('--all replaces every occurrence', () => {
  write('d.txt', 'x=1\nx=1\n');
  const r = run(['d.txt', '--old', 'x=1', '--new', 'x=2', '--all']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(read('d.txt'), 'x=2\nx=2\n');
});

test('a missing anchor is an error, not a silent no-op', () => {
  write('e.txt', 'abc\n');
  const r = run(['e.txt', '--old', 'zzz', '--new', 'q']);
  assert.strictEqual(r.status, 3);
  assert.ok(/没匹配到/.test(r.stderr), r.stderr);
  assert.strictEqual(read('e.txt'), 'abc\n');
});

test('--dry-run reports without writing', () => {
  write('f.txt', 'keep\n');
  const r = run(['f.txt', '--old', 'keep', '--new', 'gone', '--dry-run']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(read('f.txt'), 'keep\n');
});

test('an unchanged old/new pair is rejected', () => {
  write('g.txt', 'same\n');
  const r = run(['g.txt', '--old', 'same', '--new', 'same']);
  assert.strictEqual(r.status, 2);
});

process.stdout.write('\nedit: safety\n');

test('CRLF files keep their line endings', () => {
  write('h.txt', 'a\r\nb\r\nc\r\n');
  const r = run(['h.txt'], '<<<<<<< OLD\nb\n=======\nB2\n>>>>>>> NEW\n');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(read('h.txt'), 'a\r\nB2\r\nc\r\n');
});

test('binary files are refused', () => {
  fs.writeFileSync(path.join(tmp, 'i.bin'), Buffer.from([0x61, 0x00, 0x62]));
  const r = run(['i.bin', '--old', 'a', '--new', 'z']);
  assert.strictEqual(r.status, 5);
  assert.ok(/二进制/.test(r.stderr), r.stderr);
});

test('file mode survives the write', () => {
  write('j.sh', '#!/bin/sh\n');
  fs.chmodSync(path.join(tmp, 'j.sh'), 0o755);
  const r = run(['j.sh', '--old', '#!/bin/sh', '--new', '#!/bin/bash']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.statSync(path.join(tmp, 'j.sh')).mode & 0o777, 0o755);
});

test('no temp file is left behind', () => {
  const leftovers = fs.readdirSync(tmp).filter((f) => f.includes('.edit-'));
  assert.deepStrictEqual(leftovers, []);
});

process.stdout.write('\nedit: prompts point at it\n');

test('gemini.md sends file edits to `edit`, not to apply_patch', () => {
  const text = fs.readFileSync(path.join(ROOT, 'src/main/prompts/models/gemini.md'), 'utf-8');
  assert.ok(/edit path\/to\/file\.py <<'PATCH'/.test(text), 'the patch example is missing');
  assert.ok(/apply_patch` is not offered/.test(text), 'the no-patch-tool note is missing');
});

test('the shared base no longer forbids the heredoc it used to require', () => {
  const text = fs.readFileSync(path.join(ROOT, 'src/main/prompts/agent-instructions.md'), 'utf-8');
  assert.ok(/use the `edit` command/.test(text), 'the fallback is not documented');
  assert.ok(!/Do not write files with shell tricks such as `cat > file`/.test(text),
    'the contradiction with gemini.md is back');
});

fs.rmSync(tmp, { recursive: true, force: true });

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}
