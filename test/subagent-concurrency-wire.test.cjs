'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

for (const limited of [false, true]) {
  test(`bundled Codex: ${limited ? 'enabled budget is enforced' : 'unlimited fan-out exceeds the old 8-thread cap'}`, () => {
    const result = spawnSync(process.execPath, [path.join(__dirname, 'subagent-wire.test.cjs')], {
      env: { ...process.env, COCODE_TEST_SPAWN_FANOUT: '12', COCODE_TEST_SPAWN_LIMIT: limited ? '1' : '0' },
      encoding: 'utf8', timeout: 45000
    });
    assert.equal(result.status, 0, `${result.error || ''}\n${result.stdout}\n${result.stderr}`);
    if (result.stdout.includes('skip:')) {
      console.log(result.stdout.trim());
      return;
    }
    assert.match(result.stdout, limited ? /started 2\/12 children/ : /started 12\/12 children/);
    console.log(result.stdout.trim());
  });
}
