'use strict';

/* CoBot 头像（主进程）：形象随 Bot 保存，图片头像的校验、保存与移除。 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { fileURLToPath } = require('url');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-cobot-avatar-'));
process.env.CODEX_AGENT_HOME = temp;
fs.writeFileSync(path.join(temp, 'config.json'), JSON.stringify({ version: 2, authMode: 'account', model: 'test-model' }));

const { CoBots } = require('../src/main/cobot.cjs');

const WS = path.join(temp, 'workspace');
fs.mkdirSync(WS, { recursive: true });

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL ${name}: ${err.stack}`);
  }
}

function makeBots() {
  const engine = new EventEmitter();
  engine.state = { status: 'ready' };
  engine.request = async () => ({});
  return new CoBots({ engine, isWorkspace: (dir) => path.resolve(dir || '.') === WS, sandboxFor: () => ({}), changed: () => {}, createTask: () => ({}) });
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(120, 7)]);

test('保存：形象经过校验，图片版本只能由上传接口写入', () => {
  const bots = makeBots();
  const bot = bots.save({ name: '小助手', cwd: WS, look: { shape: 'cat', color: 'violet', mode: 'image', image: 'forged' } });
  assert.deepStrictEqual({ ...bot.look }, { mode: 'character', shape: 'cat', color: 'violet', image: null });
  const legacy = bots.save({ name: '旧头像', cwd: WS, avatar: '🐱' });
  assert.strictEqual(legacy.look.mode, 'text');
  assert.strictEqual(legacy.avatar, '🐱');
  const renamed = bots.save({ id: bot.id, name: '改名' });
  assert.strictEqual(renamed.look.shape, 'cat', '未提交形象时保留原形象');
});

test('图片头像：校验 PNG，写入本机文件，可移除并退回角色', () => {
  const bots = makeBots();
  const bot = bots.save({ name: '图片头像', cwd: WS });
  assert.throws(() => bots.setAvatarImage(bot.id, Buffer.from('not a png at all, definitely not a png file!!').toString('base64')), /格式无效/);
  assert.throws(() => bots.setAvatarImage(bot.id, Buffer.alloc(1024 * 1024 + 10).toString('base64')), /1 MB/);
  assert.throws(() => bots.setAvatarImage('missing', PNG.toString('base64')), /不存在/);
  const listed = bots.setAvatarImage(bot.id, `data:image/png;base64,${PNG.toString('base64')}`);
  assert.strictEqual(listed.look.mode, 'image');
  assert.match(listed.avatarUrl, /^file:\/\/.+\.png\?v=\d+$/);
  const file = fileURLToPath(listed.avatarUrl.replace(/\?.*$/, ''));
  assert.ok(fs.readFileSync(file).equals(PNG));
  const kept = bots.save({ id: bot.id, name: '图片头像', look: { ...listed.look, mode: 'character' } });
  assert.strictEqual(kept.look.image, listed.look.image, '切换到角色时保留已上传的图片');
  const reopened = makeBots().list().find((entry) => entry.id === bot.id);
  assert.strictEqual(reopened.avatarUrl, listed.avatarUrl);
  const cleared = bots.setAvatarImage(bot.id, null);
  assert.strictEqual(cleared.look.image, null);
  assert.strictEqual(cleared.avatarUrl, null);
  assert.strictEqual(fs.existsSync(file), false);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
