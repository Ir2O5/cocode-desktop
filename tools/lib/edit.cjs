#!/usr/bin/env node
'use strict';

/*
 * `edit` — exact-string file edits from the agent's shell.
 *
 * Why this exists: codex's only precise-edit tool is `apply_patch`, and it is a
 * free-form tool. The account gateway serialises free-form arguments as JSON, so
 * codex rejects the call ("The first line of the patch must be '*** Begin
 * Patch'"). Families whose channel cannot carry the patch payload (Gemini today)
 * are left with "rewrite the whole file with a heredoc" — which is both more
 * expensive and more likely to lose an unrelated change. A shell command has no
 * such problem: every model on every channel already has `exec_command`.
 *
 * Design rules, all of them learned from watching models edit files badly:
 *  - Refuse when the search text matches zero times, and refuse when it matches
 *    more than once. "Replace the first one" silently corrupts the wrong place;
 *    the model must re-read and quote a longer anchor instead.
 *  - Write atomically (temp file + rename) so an interrupted run cannot truncate
 *    the file it was editing.
 *  - Multi-line text arrives on stdin as a patch block, not as shell arguments.
 *    Quoting newlines through `sh -c` is where heredoc edits usually break.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const OLD_MARK = '<<<<<<< OLD';
const MID_MARK = '=======';
const NEW_MARK = '>>>>>>> NEW';

function usage() {
  process.stderr.write(
    '用法:\n' +
      '  edit FILE --old "原文" --new "新文"    # 单行替换\n' +
      '  edit FILE                              # 从 stdin 读多行替换块\n' +
      '      <<<<<<< OLD\n' +
      '      原文（可多行）\n' +
      '      =======\n' +
      '      新文（可多行）\n' +
      '      >>>>>>> NEW\n' +
      '选项: --all 允许替换多处（默认要求唯一匹配） · --dry-run 只报告不写入\n' +
      '退出码: 0 成功 · 2 用法错 · 3 没匹配到 · 4 匹配到多处 · 5 读写失败\n'
  );
  process.exit(2);
}

function parseArgs(argv) {
  const out = { file: '', old: null, new: null, all: false, dry: false, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--old' || a === '-o') out.old = argv[++i];
    else if (a === '--new' || a === '-n') out.new = argv[++i];
    else if (a === '--all' || a === '-a') out.all = true;
    else if (a === '--dry-run') out.dry = true;
    else if (a === '--quiet' || a === '-q') out.quiet = true;
    else if (a === '-h' || a === '--help') usage();
    else if (!out.file) out.file = a;
    else usage();
  }
  return out;
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch (_) {
    return '';
  }
}

/** Split a `<<<<<<< OLD … ======= … >>>>>>> NEW` block into its two halves. */
function parsePatch(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let start = lines.findIndex((l) => l.trim() === OLD_MARK);
  if (start === -1) return null;
  const mid = lines.findIndex((l, i) => i > start && l.trim() === MID_MARK);
  const end = lines.findIndex((l, i) => i > (mid === -1 ? start : mid) && l.trim() === NEW_MARK);
  if (mid === -1 || end === -1) return null;
  return {
    old: lines.slice(start + 1, mid).join('\n'),
    new: lines.slice(mid + 1, end).join('\n'),
  };
}

function lineOf(text, index) {
  let n = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function allIndexes(haystack, needle) {
  const hits = [];
  if (!needle) return hits;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    hits.push(at);
    at = haystack.indexOf(needle, at + needle.length);
  }
  return hits;
}

function fail(code, msg) {
  process.stderr.write(msg + '\n');
  process.exit(code);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.file) usage();

  const target = path.resolve(args.file);
  let text;
  let mode;
  try {
    const st = fs.statSync(target);
    if (!st.isFile()) fail(5, 'edit: 不是普通文件: ' + args.file);
    mode = st.mode & 0o777;
    text = fs.readFileSync(target, 'utf8');
  } catch (e) {
    fail(5, 'edit: 读不到 ' + args.file + ' (' + e.code + ')');
  }
  if (text.indexOf('\u0000') !== -1) fail(5, 'edit: 看起来是二进制文件，拒绝修改');

  let oldText = args.old;
  let newText = args.new;
  if (oldText === null || newText === null) {
    const patch = parsePatch(readStdin());
    if (!patch) {
      fail(2, 'edit: 没给 --old/--new，stdin 也不是 ' + OLD_MARK + ' 块。跑 edit --help 看格式');
    }
    if (oldText === null) oldText = patch.old;
    if (newText === null) newText = patch.new;
  }
  if (!oldText) fail(2, 'edit: --old 是空的，没什么可替换');
  if (oldText === newText) fail(2, 'edit: 新旧文本一样，这不会改变任何东西');

  let hits = allIndexes(text, oldText);
  // A patch block always arrives with \n line endings. On a file saved with CRLF
  // that anchor would never match, and the model would keep re-reading the file
  // wondering why. Retry once with the same text in the file's own line endings.
  if (!hits.length && text.indexOf('\r\n') !== -1) {
    const crlf = (s) => s.replace(/\r?\n/g, '\r\n');
    const altHits = allIndexes(text, crlf(oldText));
    if (altHits.length) {
      oldText = crlf(oldText);
      newText = crlf(newText);
      hits = altHits;
    }
  }
  if (!hits.length) {
    fail(3, 'edit: 没匹配到这段原文。文件没被修改 —— 重新读一遍再复制准确的原文。');
  }
  if (hits.length > 1 && !args.all) {
    const where = hits.slice(0, 5).map((i) => lineOf(text, i)).join(', ');
    fail(
      4,
      'edit: 匹配到 ' + hits.length + ' 处（行 ' + where + '）。文件没被修改 —— ' +
        '把锚点写长一点让它唯一，或者加 --all 全替换。'
    );
  }

  const firstLine = lineOf(text, hits[0]);
  const out = args.all ? text.split(oldText).join(newText) : text.slice(0, hits[0]) + newText + text.slice(hits[0] + oldText.length);

  if (args.dry) {
    process.stdout.write('dry-run: 会替换 ' + hits.length + ' 处，第一处在第 ' + firstLine + ' 行，未写入\n');
    return;
  }

  const tmp = path.join(path.dirname(target), '.' + path.basename(target) + '.edit-' + process.pid);
  try {
    fs.writeFileSync(tmp, out, 'utf8');
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, target);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch (_) {}
    fail(5, 'edit: 写入失败 (' + e.code + ')');
  }

  if (!args.quiet) {
    const before = text.split('\n').length;
    const after = out.split('\n').length;
    const delta = after - before;
    process.stdout.write(
      'ok ' + args.file + ': 替换 ' + hits.length + ' 处（第 ' + firstLine + ' 行起）' +
        (delta ? '，行数 ' + (delta > 0 ? '+' : '') + delta : '') + '\n'
    );
  }
}

main();
