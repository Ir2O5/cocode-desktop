'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CoBotRequestPacer } = require('../src/main/cobot-request-pacer.cjs');

test('concurrent CoBot requests are spaced, and a cancellation spends no slot', async () => {
  let now = 0;
  const pacer = new CoBotRequestPacer({ now: () => now, wait: async (ms) => { now += ms; } });
  const cancelled = new AbortController();
  const times = [];
  const reserve = (signal) => pacer.reserve(signal).then(() => times.push(now));
  const work = [reserve(), reserve(cancelled.signal), reserve(), reserve()];
  cancelled.abort();
  const results = await Promise.allSettled(work);
  assert.equal(results[1].reason.name, 'AbortError');
  assert.deepEqual(times, [0, 750, 1500]);
});

test('429 cooldown honors Retry-After without requiring serial model responses', async () => {
  let now = 1000;
  const pacer = new CoBotRequestPacer({ now: () => now, wait: async (ms) => { now += ms; } });
  await pacer.reserve();
  assert.equal(pacer.backOff(new Headers({ 'retry-after': '12' })), true);
  await pacer.reserve();
  assert.equal(now, 13000);
  assert.equal(pacer.backOff(new Headers()), true);
  await pacer.reserve();
  assert.equal(now, 43000);
  assert.equal(pacer.backOff(new Headers({ 'retry-after': '120' })), false);
  assert.equal(pacer.nextAt, 163000);
});
