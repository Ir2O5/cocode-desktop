'use strict';

/*
 * Screen control asks nothing by default: the agent may operate the screen by
 * itself, and "操作确认" is a switch the user can turn on. Someone who already
 * chose step-by-step or automatic keeps that choice. (Payments, passwords and
 * the like still stop and ask — that rule is in the instructions, not here.)
 *
 * Run: node test/screen-approval.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf-8');

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push(name);
    process.stdout.write(`  FAIL ${name}\n       ${err.message}\n`);
  }
}

/** The settings and the connector mode a given saved profile produces (fresh process: settings are cached). */
function resolve(saved) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-approval-'));
  try {
    if (saved) fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ version: 2, screenControl: saved }));
    const code = `
      const s = require('./src/main/settings.cjs').loadSettings().screenControl;
      const srv = require('./src/main/screen-control.cjs').mcpServer({ screenControl: { ...s, enabled: true } });
      process.stdout.write(JSON.stringify({ approval: s.approval, mode: srv ? srv.approvalMode : null }));`;
    const r = spawnSync(process.execPath, ['-e', code], { cwd: ROOT, env: { ...process.env, CODEX_AGENT_HOME: home }, encoding: 'utf-8', timeout: 30000 });
    return JSON.parse(r.stdout);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

console.log('screen control confirmation');

test('a fresh profile is not asked about every step', () => {
  const r = resolve(null);
  assert.strictEqual(r.approval, 'full');
  assert.ok(r.mode === 'approve' || r.mode === null, `connector mode ${r.mode}`);
});

test('someone who already chose step-by-step or automatic keeps it', () => {
  assert.strictEqual(resolve({ enabled: true, approval: 'step' }).approval, 'step');
  assert.strictEqual(resolve({ enabled: true, approval: 'auto' }).approval, 'auto');
  assert.strictEqual(resolve({ enabled: true, approval: 'full' }).approval, 'full');
});

test('a missing or invalid value means no confirmation, never a stricter surprise', () => {
  assert.strictEqual(resolve({ enabled: true }).approval, 'full');
  assert.strictEqual(resolve({ enabled: true, approval: 'bogus' }).approval, 'full');
});

test('the connector is told to approve itself only in full mode', () => {
  const m = (a) => resolve({ enabled: true, approval: a }).mode;
  const driver = m('full');
  if (driver === null) return; // driver not installed on this machine: nothing to configure
  assert.strictEqual(m('full'), 'approve');
  assert.strictEqual(m('auto'), 'auto');
  assert.strictEqual(m('step'), 'writes');
});

test('the settings page has a switch, and the two ways of being asked appear only when it is on', () => {
  const sec = read('src/renderer/security.js');
  assert.ok(/const confirming = sc\.approval === 'step' \|\| sc\.approval === 'auto'/.test(sec));
  assert.ok(/approval: on \? 'auto' : 'full'/.test(sec), 'on asks "auto" (the recommended way), off means full');
  assert.ok(/if \(confirming\) \{\s*\n\s*const seg = h\('div\.segmented'\)/.test(sec));
  assert.ok(!/\['full', tr\(/.test(sec), 'no "不再询问" button any more: the switch is that');
});

test('the global switch shows no risk dialog; the conversation notice owns the explanation', () => {
  const security = read('src/renderer/security.js');
  assert.ok(!security.includes("dialog({ title: tr('开启屏幕操控？')"), 'no dialog on the global switch');
  assert.ok(!security.includes('默认不会逐一询问你每一步操作'), 'the old long copy is gone');
  const app = read('src/renderer/app.js');
  assert.ok(app.includes('智能体会在后台操作单个窗口'), 'the per-conversation notice explains window-level work');
  const en = read('src/renderer/i18n-en.js');
  assert.ok(en.includes('The agent works on one window in the background'));
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
