'use strict';

/*
 * “Stop after speaking” state machine: silence only counts after real speech,
 * and every loud block resets the clock.
 * Run: node --test test/voice-auto-stop.test.cjs
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { nextQuiet, DEFAULT_HOLD_MS } = require('../src/shared/voice-auto-stop.js');

test('silence before any speech never stops', () => {
  let state = { hadSpeech: false, quietMs: 0 };
  for (let i = 0; i < 20; i++) {
    state = nextQuiet(state, 0.01, 100);
    assert.equal(state.stop, false);
  }
});

test('speech then silence stops at the hold window', () => {
  let state = nextQuiet({ hadSpeech: false, quietMs: 0 }, 0.4, 20);
  assert.equal(state.hadSpeech, true);
  let stoppedAt = 0;
  for (let ms = 0; ms <= DEFAULT_HOLD_MS; ms += 100) {
    state = nextQuiet(state, 0.01, 100);
    if (state.stop) { stoppedAt = ms; break; }
  }
  assert.ok(stoppedAt >= DEFAULT_HOLD_MS - 100, `stopped at ${stoppedAt}`);
});

test('a loud block resets the quiet clock', () => {
  let state = nextQuiet({ hadSpeech: true, quietMs: 0 }, 0.01, 2000);
  assert.equal(state.quietMs, 2000);
  state = nextQuiet(state, 0.4, 20);
  assert.equal(state.quietMs, 0);
  assert.equal(state.stop, false);
});

test('custom threshold and hold are respected', () => {
  let state = nextQuiet({ hadSpeech: true, quietMs: 0 }, 0.1, 500, { threshold: 0.2, holdMs: 500 });
  assert.equal(state.stop, true);
  state = nextQuiet({ hadSpeech: false, quietMs: 0 }, 0.3, 100, { threshold: 0.2 });
  assert.equal(state.hadSpeech, true);
});
