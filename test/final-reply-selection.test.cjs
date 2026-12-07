'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '../src/renderer/thread.js'), 'utf8');
const start = source.indexOf('  function finalReply(');
const end = source.indexOf('\n  function renderTurn(', start);
assert.ok(start !== -1 && end > start, 'final reply selector is present');
const finalReply = vm.runInNewContext(`(${source.slice(start, end).trim()})`);
const answer = (phase) => ({ kind: 'answer', item: { phase } });
const first = answer('commentary');
const last = answer('commentary');
const final = answer('final_answer');
const unmarked = answer(undefined);

assert.strictEqual(finalReply([first, last], true), last, 'commentary-only turn keeps its last reply visible');
assert.strictEqual(finalReply([first, final, last], true), final, 'explicit final answer takes priority');
assert.strictEqual(finalReply([first, unmarked, last], true), unmarked, 'unmarked answer takes priority over commentary');
assert.strictEqual(finalReply([final, last], false), last, 'running turn keeps the latest reply');
assert.strictEqual(finalReply([{ kind: 'work' }], true), undefined, 'turn without answers has no final reply');
console.log('final reply selection: passed');
