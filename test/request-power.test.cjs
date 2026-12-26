'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRequestPower, createRemotePower, hasActiveWork } = require('../src/main/request-power.cjs');
const { isUpdateIdle } = require('../src/main/update-activity.cjs');

test('power and unattended updates check shell activity without listing jobs', () => {
  for (const running of [false, true]) {
    const backgroundShells = { hasRunning: () => running };
    assert.equal(hasActiveWork({ backgroundShells }), running);
    assert.equal(isUpdateIdle({ backgroundShells }), !running);
  }
});

function createBlocker() {
  const current = new Map();
  const events = [];
  let next = 0;
  const blocker = {
    start(mode) {
      events.push(['start', mode]);
      current.set(next, mode);
      return next++;
    },
    isStarted: (id) => current.has(id),
    stop(id) {
      events.push(['stop', id]);
      current.delete(id);
    }
  };
  return { blocker, current, events };
}

function createFixture() {
  const { blocker, current, events } = createBlocker();
  let enabled = true;
  let active = false;
  const power = createRequestPower({
    blocker,
    enabled: () => enabled,
    active: () => active
  });
  return {
    power, events, current,
    setEnabled(value) { enabled = value; power.sync(); },
    setActive(value) { active = value; power.sync(); }
  };
}

test('keep one display assertion across overlapping requests and streamed turns', () => {
  const { power, events, setActive } = createFixture();
  power.sync();
  assert.equal(power.begin('thread/list'), null);
  assert.deepEqual(events, []);
  const first = power.begin('turn/start');
  const second = power.begin('review/start');
  first();
  first();
  setActive(true);
  second();
  assert.deepEqual(events, [['start', 'prevent-display-sleep']]);
  setActive(false);
  assert.deepEqual(events, [['start', 'prevent-display-sleep'], ['stop', 0]]);
});

test('toggling takes effect mid-request; resuming restores a lost assertion', () => {
  const { power, setEnabled, current } = createFixture();
  setEnabled(false);
  const end = power.begin('turn/start');
  assert.equal(current.size, 0);
  setEnabled(true);
  assert.equal(current.size, 1);
  setEnabled(false);
  assert.equal(current.size, 0);
  setEnabled(true);
  current.clear();
  power.sync();
  assert.equal(current.size, 1);
  power.dispose();
  end();
  assert.equal(current.size, 0);
  assert.equal(power.begin('turn/start'), null);
});

test('remote power requires explicit opt-in, an available bridge and AC power', () => {
  const { blocker, current } = createBlocker();
  let enabled = false;
  let online = false;
  let battery = false;
  const remote = createRemotePower({
    blocker, supported: true, enabled: () => enabled, online: () => online, isOnBatteryPower: () => battery
  });
  remote.sync();
  enabled = true;
  remote.sync();
  assert.equal(current.size, 0);
  online = true;
  remote.sync();
  remote.sync();
  assert.deepEqual([...current.values()], ['prevent-app-suspension']);
  battery = true;
  remote.sync();
  assert.equal(current.size, 0);
  battery = false;
  remote.sync();
  assert.deepEqual([...current.values()], ['prevent-app-suspension']);
  online = false;
  remote.sync();
  assert.equal(current.size, 0);
  online = true;
  remote.sync();
  remote.dispose();
  remote.sync();
  assert.equal(current.size, 0);
});

test('turn completion and switching off remote keep-awake only release their own assertions', () => {
  const { blocker, current } = createBlocker();
  let enabled = true;
  const remote = createRemotePower({
    blocker, supported: true, enabled: () => enabled, online: () => true, isOnBatteryPower: () => false
  });
  const requests = createRequestPower({ blocker, enabled: () => true, active: () => false });
  remote.sync();
  requests.begin('turn/start')();
  assert.deepEqual([...current.values()], ['prevent-app-suspension']);
  const end = requests.begin('turn/start');
  enabled = false;
  remote.sync();
  assert.deepEqual([...current.values()], ['prevent-display-sleep']);
  end();
  assert.equal(current.size, 0);
});

test('provider, automation, CoBot and running shell activity are recognised', () => {
  assert.equal(hasActiveWork({ engine: { activeTurns: new Map(), starting: true },
    backgroundShells: { hasRunning: () => false } }), false);
  const pending = new Map([['request', {}]]);
  const activeSources = [
    { engine: { activeTurns: pending } },
    { claude: { state: pending } },
    { gemini: { state: pending } },
    { automations: { tasks: [{ lastStatus: 'running' }] } },
    { automations: { bots: { active: pending } } },
    { automations: { bots: { backgroundWork: pending } } },
    { backgroundShells: { hasRunning: () => true } }
  ];
  for (const source of activeSources) assert.equal(hasActiveWork(source), true);
});
