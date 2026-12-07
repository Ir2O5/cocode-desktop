'use strict';

/*
 * Thread switching & per-model effort preservation.
 *
 * Verifies that:
 * 1. Adjusting effort on a new thread persists `new-thread-effort` & per-model preference;
 * 2. Switching away from a new thread draft and switching back restores the chosen effort;
 * 3. Even when the active model matches, effort restoration is never skipped;
 * 4. Switching to an existing thread restores that thread's or model's effort;
 * 5. Drafts preserve both model and effort alongside text and files.
 *
 * Run: node test/thread-switch-effort.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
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

function body(name) {
  const src = require('./renderer-source.cjs').fnBody(APP, name);
  assert.ok(src, `${name} missing`);
  return src;
}

process.stdout.write('\nthread-switch: effort preservation\n');

test('new-thread effort is saved to localStorage on segmented click', () => {
  assert.ok(/localStorage\.setItem\('cocode:new-thread-effort', e\)/.test(APP), 'must persist new-thread effort');
  assert.ok(/rememberModelEffort\(keepModel, e\)/.test(APP), 'must remember per-model effort');
});

test('drafts save model and effort alongside text and attachments', () => {
  const save = body('saveDraft');
  assert.ok(/drafts\[draftKey\(\)\]\.effort = effort/.test(save), 'saveDraft records effort');
  assert.ok(/drafts\[draftKey\(\)\]\.model = model/.test(save), 'saveDraft records model');
});

test('restoreDraft restores effort even if model is unchanged or null', () => {
  const restore = body('restoreDraft');
  // Must check effort independently of wantModel !== S.settings.model
  assert.ok(/if \(wantEffort && wantEffort !== S\.settings\.reasoningEffort\)/.test(restore), 'independent effort check');
  assert.ok(/S\.settings\.reasoningEffort = wantEffort;/.test(restore), 'assigns restored effort');
  assert.ok(/preferredEffortForModel/.test(restore), 'falls back to per-model preference');
});

test('syncModelToThread restores per-model preferred effort when pref.effort is unset', () => {
  const sync = body('syncModelToThread');
  assert.ok(/preferredEffortForModel\(wantModel\)/.test(sync), 'uses preferred effort');
});

test('per-model effort storage helpers exist', () => {
  assert.ok(/const MODEL_EFFORTS_KEY = 'cocode:model-efforts'/.test(APP));
  assert.ok(/function preferredEffortForModel\(/.test(APP));
  assert.ok(/function rememberModelEffort\(/.test(APP));
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`);
if (failures.length) process.exit(1);
