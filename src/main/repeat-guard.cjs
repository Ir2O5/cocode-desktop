'use strict';

/*
 * Detect a model that has fallen into a repeat loop.
 *
 * Three shapes are seen in practice (the third is cycleLoop below):
 * - a short unit back to back ("好。好。好。…", 2026-11-03, 377K context);
 * - a few sentences rotating with small wording changes ("喵，空间够了，启动虚拟机
 *   继续测试喵。喵，空间腾出来了，现在启动虚拟机继续测试喵。…", 2026-11-03, 397K
 *   context, 36K characters / 1,800 sentences with 16 distinct ones). The first
 *   check never matched that: the unit is a whole sentence and it changes.
 *
 * Streaming deltas are checked in a bounded tail (REPEAT_WINDOW characters), so
 * the check is cheap and cannot grow with the turn. Formatting-only runs (blank
 * lines, rules, code fences) are ignored: they are long but legitimate.
 */
const REPEAT_WINDOW = 2048;
// Includes box-drawing rules (─━═│┃): long table borders are formatting too.
const FORMAT_ONLY = /^[\s\-=*#>_`~|+.\u2500-\u257f]{1,8}$/;

// Sentence-level loop: the last SENTENCE_SAMPLE sentences use at most
// SENTENCE_MAX_DISTINCT distinct forms once filler is stripped.
const SENTENCE_SAMPLE = 24;
const SENTENCE_MAX_DISTINCT = 6;
const SENTENCE_MIN_LENGTH = 4;
// Persona fillers, emoticon brackets, punctuation and whitespace carry no meaning
// for this comparison: "喵，启动虚拟机喵～" and "启动虚拟机" are the same sentence.
const FILLER = /[喵呢呀啦哦嘛~～\s，,、：:；;“”"'‘’（）()【】\[\]《》<>…·*_`#|\-—=+]/g;

function shortUnitLoop(tail) {
  const match = /([\s\S]{1,8}?)\1{29,}/.exec(tail.slice(-512));
  if (!match) return null;
  const unit = match[1];
  if (FORMAT_ONLY.test(unit)) return null;
  return { unit, count: Math.floor(match[0].length / unit.length) };
}

function sentenceLoop(tail) {
  const parts = tail.split(/[。！？!?\n]+/);
  parts.pop(); // the last piece may still be streaming
  const sentences = [];
  for (const part of parts) {
    const norm = part.replace(FILLER, '');
    if (norm.length >= SENTENCE_MIN_LENGTH) sentences.push(norm);
  }
  if (sentences.length < SENTENCE_SAMPLE) return null;
  const sample = sentences.slice(-SENTENCE_SAMPLE);
  const distinct = new Set(sample);
  if (distinct.size > SENTENCE_MAX_DISTINCT) return null;
  // Report the most frequent form so the log says what was looping.
  const counts = new Map();
  for (const s of sample) counts.set(s, (counts.get(s) || 0) + 1);
  const [unit, count] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return { unit, count, distinct: distinct.size, kind: 'sentence' };
}

/*
 * Block-level loop: a fixed run of short sentences rotating as a whole
 * ("喵。执行。立刻。上。干。做。冲。完成。…", 27 sentences, 2026-11-05). Each
 * sentence is 1–3 characters, so sentenceLoop drops them all, and the block has
 * ~21 distinct forms, far above its limit. Here short and empty sentences are
 * kept and the tail is checked for a period p whose last copies match the copy
 * before them.
 */
const CYCLE_WINDOW = 96; // tail sentences considered
const CYCLE_MAX_PERIOD = 40; // longest block, in sentences
const CYCLE_MIN_SPAN = 12; // sentences compared, at least
const CYCLE_MATCH_RATIO = 0.9;
const CYCLE_SHORT_PERIOD = 3; // p <= 3 is easy to hit by chance: stricter ratio
const CYCLE_SHORT_RATIO = 0.95;

function sentenceSequence(tail) {
  const parts = tail.split(/[。！？!?\n]+/);
  parts.pop(); // the last piece may still be streaming
  const seq = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed || FORMAT_ONLY.test(trimmed)) continue;
    seq.push(trimmed.replace(FILLER, ''));
  }
  return seq;
}

function cycleLoop(tail) {
  const sample = sentenceSequence(tail).slice(-CYCLE_WINDOW);
  const n = sample.length;
  for (let p = 2; p <= CYCLE_MAX_PERIOD; p++) {
    // Compare the last `span` sentences with the ones p earlier; need n >= span + p.
    const span = Math.max(2 * p, CYCLE_MIN_SPAN);
    if (n < span + p) break;
    let same = 0;
    for (let i = n - span; i < n; i++) if (sample[i] === sample[i - p]) same++;
    const ratio = same / span;
    if (ratio < (p <= CYCLE_SHORT_PERIOD ? CYCLE_SHORT_RATIO : CYCLE_MATCH_RATIO)) continue;
    const block = sample.slice(n - p);
    // A block of emoticons or filler alone carries no words to judge by.
    if (block.filter(Boolean).length * 2 < p) continue;
    // Exact copies of the block at the end of the tail, for the log.
    let k = n - p;
    while (k - p >= 0 && sample.slice(k - p, k).every((s, j) => s === block[j])) k -= p;
    return { unit: block.join('。'), count: (n - k) / p, period: p, ratio, kind: 'cycle' };
  }
  return null;
}

function looksRepeated(text) {
  const tail = String(text || '').slice(-REPEAT_WINDOW);
  return shortUnitLoop(tail) || sentenceLoop(tail) || cycleLoop(tail);
}

module.exports = { looksRepeated, REPEAT_WINDOW };
