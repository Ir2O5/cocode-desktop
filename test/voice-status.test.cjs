'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { voiceAvailable } = require('../src/main/voice-status.cjs');

test('cloud voice requires an account session, never API Key mode', () => {
  assert.equal(voiceAvailable({ authMode: 'account', loggedIn: true }), true);
  assert.equal(voiceAvailable({ authMode: 'account', loggedIn: false }), false);
  assert.equal(voiceAvailable({ authMode: 'apiKey', loggedIn: true }), false);
  assert.equal(voiceAvailable({ authMode: null, loggedIn: true }), false);
  assert.equal(voiceAvailable(), false);
});
