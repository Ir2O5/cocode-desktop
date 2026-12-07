'use strict';

/*
 * Two things that stuck to the bottom of the transcript:
 * - the "model switched" divider, which was re-anchored after every new turn
 *   because the turn's recorded model never matched the picker;
 * - an answered question card, which was appended after everything the model
 *   did once the user had answered.
 *
 * Run: node test/transcript-placement.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf-8');
const THREAD = read('src/renderer/thread.js');
const APP = require('./renderer-source.cjs').appSource();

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

process.stdout.write('\ntranscript placement\n');

test('a turn records the model it was sent with before falling back to the stored one', () => {
  assert.ok(/turn\._model = knownModelId\(params\.turn\.model \|\| turn\._model \|\| \(sent && sent\._model\) \|\| \(view\.meta && view\.meta\.model\)/.test(APP));
  assert.ok(/if \(!String\(params\.turn\.id\)\.startsWith\('compact-'\)\)/.test(APP), 'compaction records no model');
});

test('old internal ids and public names count as the same model', () => {
  assert.ok(/if \(base && selected && !sameModel\(base, selected\)\)/.test(THREAD));
  assert.ok(/!sameModel\(model, prevModel\)/.test(THREAD));
  const P = require('../src/renderer/public-text.js');
  const list = [{ id: 'Claude-Opus-5.5' }, { id: 'Gemini-3.8-flash' }];
  assert.strictEqual(P.matchModelId('claude-opus-5-5', list), P.matchModelId('Claude-Opus-5.5', list));
  assert.notStrictEqual(P.matchModelId('gemini-3.8-flash-tiered', list), P.matchModelId('Claude-Opus-5.5', list));
});

test('the divider shows display names, never an internal id', () => {
  assert.ok(/const pub = publicModelId\(id\);/.test(THREAD));
  assert.ok(/return \(m && \(m\.displayName \|\| m\.id\)\) \|\| tr\('默认模型'\)/.test(THREAD));
  assert.ok(!/scrub\(pub, models\)/.test(THREAD), 'no raw-id fallback');
});

test('an answered question keeps the position where it was asked', () => {
  assert.ok(/turnId: req\.params\.turnId \|\| \(turn && turn\.id\) \|\| null,\s*at: turn \? \(turn\.items \|\| \[\]\)\.length : null/.test(APP));
  assert.ok(/sec: \{ kind: 'asked', rid, entry \}/.test(THREAD));
  assert.ok(/if \(sec\.kind === 'asked'\) \{\s*node\.appendChild\(answeredCard\(sec\.rid, sec\.entry\)\)/.test(THREAD));
  assert.ok(/lastKind === 'asked'/.test(THREAD), 'work after the answer opens below it');
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}
