'use strict';

/*
 * Minimal unified diff for ACP file edits.
 *
 * Gemini CLI reports an edit as the whole before/after text of a file, not as
 * a patch. Formatting that pair by prefixing every old line with "-" and every
 * new line with "+" made a one-line edit look like a whole-file rewrite in the
 * transcript (and inflated the +/- counters). Build a real line diff instead.
 */

const CONTEXT = 3;
// Above this many LCS cells the middle block is treated as a replacement.
// Keeps a pathological rewrite (two unrelated large files) from allocating
// hundreds of megabytes; ordinary edits are trimmed to a tiny middle block by
// the common prefix/suffix pass below.
const MAX_CELLS = 4000000;

function splitLines(text) {
  if (text == null) return [];
  const s = String(text).replace(/\r\n/g, '\n');
  if (s === '') return [];
  const lines = s.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Line-level LCS over the changed middle block. */
function diffMiddle(a, b) {
  const n = a.length;
  const m = b.length;
  if (!n && !m) return [];
  if (!n) return b.map((s) => ({ t: '+', s }));
  if (!m) return a.map((s) => ({ t: '-', s }));

  const cols = m + 1;
  if ((n + 1) * cols > MAX_CELLS) {
    return [...a.map((s) => ({ t: '-', s })), ...b.map((s) => ({ t: '+', s }))];
  }

  const dp = new Int32Array((n + 1) * cols);
  for (let i = n - 1; i >= 0; i--) {
    const row = i * cols;
    const next = row + cols;
    for (let j = m - 1; j >= 0; j--) {
      dp[row + j] = a[i] === b[j]
        ? dp[next + j + 1] + 1
        : Math.max(dp[next + j], dp[row + j + 1]);
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ t: ' ', s: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
      ops.push({ t: '-', s: a[i++] });
    } else {
      ops.push({ t: '+', s: b[j++] });
    }
  }
  while (i < n) ops.push({ t: '-', s: a[i++] });
  while (j < m) ops.push({ t: '+', s: b[j++] });
  return ops;
}

function lineOps(a, b) {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;

  let tailA = a.length;
  let tailB = b.length;
  while (tailA > head && tailB > head && a[tailA - 1] === b[tailB - 1]) {
    tailA--;
    tailB--;
  }

  const ops = [];
  for (let i = 0; i < head; i++) ops.push({ t: ' ', s: a[i] });
  ops.push(...diffMiddle(a.slice(head, tailA), b.slice(head, tailB)));
  for (let i = tailA; i < a.length; i++) ops.push({ t: ' ', s: a[i] });
  return ops;
}

/** Group change indices into hunks, merging gaps of at most 2*CONTEXT lines. */
function hunks(ops) {
  const changed = [];
  for (let i = 0; i < ops.length; i++) if (ops[i].t !== ' ') changed.push(i);
  if (!changed.length) return [];

  const groups = [];
  let first = changed[0];
  let last = changed[0];
  for (let k = 1; k < changed.length; k++) {
    if (changed[k] - last <= CONTEXT * 2) last = changed[k];
    else {
      groups.push([first, last]);
      first = last = changed[k];
    }
  }
  groups.push([first, last]);
  return groups;
}

function unifiedDiff(file, oldText, newText) {
  if (oldText === newText) return '';

  const a = splitLines(oldText);
  const b = splitLines(newText);
  const ops = lineOps(a, b);
  const groups = hunks(ops);
  if (!groups.length) return '';

  const out = [
    `--- ${oldText == null ? '/dev/null' : `a/${file}`}`,
    `+++ ${newText == null ? '/dev/null' : `b/${file}`}`
  ];

  let oldLine = 1;
  let newLine = 1;
  let pos = 0;
  const hasOld = a.length > 0;
  const hasNew = b.length > 0;

  for (const [first, last] of groups) {
    const start = Math.max(0, first - CONTEXT);
    const end = Math.min(ops.length, last + CONTEXT + 1);

    while (pos < start) {
      if (ops[pos].t !== '+') oldLine++;
      if (ops[pos].t !== '-') newLine++;
      pos++;
    }

    const oldStart = hasOld ? oldLine : 0;
    const newStart = hasNew ? newLine : 0;
    let oldCount = 0;
    let newCount = 0;
    const body = [];

    for (let i = start; i < end; i++) {
      const op = ops[i];
      body.push(`${op.t}${op.s}`);
      if (op.t !== '+') {
        oldLine++;
        oldCount++;
      }
      if (op.t !== '-') {
        newLine++;
        newCount++;
      }
    }

    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
    pos = end;
  }

  return out.join('\n');
}

module.exports = { unifiedDiff };
