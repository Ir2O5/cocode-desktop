'use strict';

const { execFile } = require('node:child_process');
const { terms } = require('./memory-search.cjs');

// No installation, downloads or model calls. The Apple framework returns nil
// for unavailable languages. Pass words on stdin, never command-line arguments.
const script = `
ObjC.import('Foundation'); ObjC.import('NaturalLanguage');
function run() {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const p = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)));
  const model = $.NLEmbedding.wordEmbeddingForLanguage(p.lang);
  if (model.isNil()) return '[]';
  const q = p.q.filter(w => model.containsString(w));
  if (!q.length) return '[]';
  const words = p.words.map(w => model.containsString(w)
    ? q.map(v => model.distanceBetweenStringAndStringDistanceType(v,w,0)) : []);
  return JSON.stringify(p.docs.map(indices => {
    const best = q.map((_,i) => indices.reduce((n,j) => Math.min(n, words[j][i] ?? 2), 2));
    const close = best.filter(v => v < 1.0);
    return close.length >= Math.min(2,q.length) ? close.reduce((s,v) => s + 1.1-v, 0) / q.length : 0;
  }));
}`;

async function semanticRows(rows, query, { platform = process.platform, signal } = {}) {
  if (platform !== 'darwin' || !rows.length || signal?.aborted) return [];
  const lang = /\p{Script=Han}/u.test(query) ? 'zh-Hans' : 'en';
  const tokens = (s) => [...terms(String(s).normalize('NFKC').toLowerCase())].filter((w) => w.length > 1);
  const q = tokens(query).slice(0, 12);
  if (!q.length) return [];
  const candidates = rows.slice(-96), vocabulary = new Map();
  const docs = candidates.map((r) => tokens(String(r.text || '').slice(0, 1000)).slice(0, 48).flatMap((w) => {
    if (!vocabulary.has(w)) {
      if (vocabulary.size >= 1200) return [];
      vocabulary.set(w, vocabulary.size);
    }
    return [vocabulary.get(w)];
  }));
  return new Promise((resolve) => {
    const child = execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 2000, maxBuffer: 16000, signal }, (err, out) => {
      if (err) return resolve([]);
      try {
        const scores = JSON.parse(out);
        resolve(candidates.map((row, i) => ({ row, score: scores[i] })).filter((x) => Number.isFinite(x.score) && x.score > 0)
          .sort((a, b) => b.score - a.score).slice(0, 5).map((x) => x.row));
      } catch { resolve([]); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ lang, q, words: [...vocabulary.keys()], docs }));
  });
}

module.exports = { semanticRows };
