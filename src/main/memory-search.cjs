'use strict';

// Work on the caller's already-authorized rows. No remote service, shared index
// or retained query history. The calling model can supply alternate phrasings.
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const stop = new Set('的 了 和 是 在 我 我们 有 没有 谁 哪 哪个 什么 怎么 之前 以前 上次 请 找 关于 the a an and or in of to for is was who what how my our'.split(' '));
const normalize = (value) => String(value ?? '').normalize('NFKC').toLowerCase();
let groups;
const aliasCache = new Map();
function aliases(word) {
  if (word.length < 2) return [];
  if (aliasCache.has(word)) return aliasCache.get(word);
  if (!groups) {
    groups = '\n' + require('node:fs').readFileSync(require('node:path').join(__dirname, 'memory-lexicon.tsv'), 'utf8');
  }
  // Search the compact lexicon lazily rather than keeping a JS object for
  // every word/sense in the Electron main process. Skip highly ambiguous words.
  const found = new Set();
  let senses = 0;
  for (let at = groups.indexOf(word); at !== -1; at = groups.indexOf(word, at + word.length)) {
    const boundary = (c) => c === '\n' || c === '\t';
    if (!boundary(groups[at - 1]) || !boundary(groups[at + word.length])) continue;
    if (++senses > 5) break;
    for (const w of groups.slice(groups.lastIndexOf('\n', at) + 1, groups.indexOf('\n', at)).split('\t')) {
      if (w !== word) found.add(w);
    }
  }
  const result = senses <= 5 ? [...found].slice(0, 18) : [];
  if (aliasCache.size >= 512) aliasCache.delete(aliasCache.keys().next().value);
  aliasCache.set(word, result);
  return result;
}
function terms(s) {
  return new Set([...segmenter.segment(s)].filter((x) => x.isWordLike && !stop.has(x.segment)).map((x) => x.segment));
}

function contains(text, word) {
  if (!/^[a-z0-9 -]+$/.test(word)) return text.includes(word);
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + word.length)) {
    if (!/[a-z0-9]/.test(text[at - 1] || ' ') && !/[a-z0-9]/.test(text[at + word.length] || ' ')) return true;
  }
  return false;
}

function rankRows(rows, queries, textOf) {
  if (!rows.length) return [];
  const needles = [...new Set(queries.filter((q) => typeof q === 'string').slice(0, 8)
    .map((q) => normalize(q.slice(0, 240)).trim()).filter(Boolean))];
  if (!needles.length) return [];
  const groups = needles.map(terms);
  const vocabulary = new Set(groups.flatMap((g) => [...g]));
  const related = new Map([...vocabulary].slice(0, 16).map((w) => [w, aliases(w)]));
  const counts = new Map();
  const docs = rows.map((row) => {
    const text = normalize(textOf(row));
    const hits = new Map();
    for (const t of vocabulary) {
      if (contains(text, t)) hits.set(t, 1);
      else if (related.get(t)?.some((w) => contains(text, w))) hits.set(t, 0.45);
    }
    for (const t of hits.keys()) counts.set(t, (counts.get(t) || 0) + 1);
    return { row, hits, exact: needles.some((q) => contains(text, q)) };
  });
  return docs.map(({ row, hits, exact }) => {
    const score = Math.max(...groups.map((group) => {
      const matched = [...group].filter((t) => hits.has(t));
      if (!matched.length || matched.length * 2 < group.size) return 0;
      return matched.reduce((n, t) => n + hits.get(t) * Math.log1p(rows.length / counts.get(t)), 0) * matched.length / group.size;
    }));
    return { row, score: score + (exact ? 1000 : 0) };
  }).filter((d) => d.score > 0).sort((a, b) => b.score - a.score);
}
module.exports = { rankRows, terms };
