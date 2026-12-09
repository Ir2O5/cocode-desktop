'use strict';

const assert = require('node:assert/strict');
const { normalize, whisperLanguage } = require('../src/shared/voice-language.js');
const { insertionRange } = require('../src/shared/voice-range.js');

// The UI language is independent of the spoken language. In particular an
// English interface on a Chinese machine must still dictate Chinese.
assert.equal(normalize('zh'), 'zh');
assert.equal(normalize('en'), 'en');
assert.equal(normalize('fr'), 'auto');
assert.equal(whisperLanguage('auto', 'zh-CN'), 'chinese');
assert.equal(whisperLanguage('auto', 'zh-Hans'), 'chinese');
assert.equal(whisperLanguage('auto', 'en-US'), 'english');
assert.equal(whisperLanguage('zh', 'en-US'), 'chinese');
assert.equal(whisperLanguage('en', 'zh-CN'), 'english');
assert.equal(whisperLanguage('auto', ''), 'english');

// A select-all captured when recording starts must not make the first phrase
// replace the whole draft (reported as "voice input cleared my text").
assert.deepEqual(
  insertionRange({ value: '旧文字', selectionStart: 0, selectionEnd: 3 }, { draft: '旧文字', insertAt: 0, replaceTo: 3 }),
  { start: 3, end: 3, edited: false }
);

// A normal caret at the end appends.
assert.deepEqual(
  insertionRange({ value: '旧文字', selectionStart: 3, selectionEnd: 3 }, { draft: '旧文字', insertAt: 3, replaceTo: 3 }),
  { start: 3, end: 3, edited: false }
);

// Text typed while recording wins over the captured range.
assert.deepEqual(
  insertionRange({ value: '旧文字新', selectionStart: 4, selectionEnd: 4 }, { draft: '旧文字', insertAt: 3, replaceTo: 3 }),
  { start: 4, end: 4, edited: true }
);

// An empty draft starts at zero.
assert.deepEqual(
  insertionRange({ value: '', selectionStart: 0, selectionEnd: 0 }, { draft: '', insertAt: 0, replaceTo: 0 }),
  { start: 0, end: 0, edited: false }
);

console.log('  ok   voice language and insertion range');
