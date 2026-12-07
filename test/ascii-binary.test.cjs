'use strict';

/*
 * codex 0.162 panics when it starts from a non-ASCII path (measured 2026-11-19
 * on macOS: every exec_command aborted). findCodexBinary must therefore hand
 * back an ASCII path. The runtime is 233 MB, so the fallback links instead of
 * copying where the volume allows, and never keeps more than one copy per
 * source location.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.CODEX_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-ascii-home-'));
const { ensureAsciiBinary } = require('../src/main/paths.cjs');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-nonascii-'));
const srcDir = path.join(work, '智能体', 'bin');
fs.mkdirSync(srcDir, { recursive: true });
const src = path.join(srcDir, 'codex');
fs.writeFileSync(src, '#!/bin/sh\necho v1\n');
fs.chmodSync(src, 0o755);
const runner = path.join(srcDir, 'codex-command-runner');
fs.writeFileSync(runner, 'runner');

const first = ensureAsciiBinary(src);
assert.ok(first && first !== src, 'non-ASCII source is mirrored');
assert.ok(/^[\x00-\x7f]+$/.test(first), 'the mirror lives on an ASCII path');
assert.strictEqual(fs.readFileSync(first, 'utf8'), '#!/bin/sh\necho v1\n');
assert.ok(fs.statSync(first).mode & 0o100, 'the mirror stays executable');
assert.strictEqual(fs.statSync(first).ino, fs.statSync(src).ino, 'same volume: hard link, no second 233 MB copy');

const targetRoot = path.dirname(path.dirname(first));
assert.strictEqual(fs.readFileSync(path.join(targetRoot, 'bin', 'codex-command-runner'), 'utf8'), 'runner',
  'the sandbox runner next to codex comes along');

const mtime = fs.statSync(first).mtimeMs;
assert.strictEqual(ensureAsciiBinary(src), first, 'same source reuses the mirror');
assert.strictEqual(fs.statSync(first).mtimeMs, mtime, 'reuse does not relink');
assert.deepStrictEqual(fs.readdirSync(targetRoot).sort(), ['.source', 'bin'], 'one mirror per source, nothing piles up');

// A reinstall replaces the file (new inode); the old link must not be reused.
fs.rmSync(src);
fs.writeFileSync(src, '#!/bin/sh\necho v2\n');
fs.chmodSync(src, 0o755);
const third = ensureAsciiBinary(src);
assert.strictEqual(fs.readFileSync(third, 'utf8'), '#!/bin/sh\necho v2\n', 'a replaced source is refreshed');

const plain = path.join(path.dirname(first), 'codex-already-ascii');
fs.writeFileSync(plain, 'x');
assert.strictEqual(ensureAsciiBinary(plain), plain, 'an ASCII path is left alone');

console.log('  ok   non-ASCII codex is hard-linked to ASCII once per source and refreshed on replace');
