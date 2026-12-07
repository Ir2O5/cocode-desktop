'use strict';

/* CoBot 的英文界面：界面文案和主进程报错都有英文翻译，切到英文后报错会变成英文。 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-cobot-i18n-'));
process.env.CODEX_AGENT_HOME = temp;

const CJK = /[\u4e00-\u9fff]/;
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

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

test('界面：CoBot 相关脚本里的中文文案都有英文', () => {
  global.window = {};
  require(path.join(ROOT, 'src/renderer/i18n-en.js'));
  const dict = global.window.I18N_EN;
  const missing = new Set();
  for (const file of ['src/renderer/automations.js', 'src/renderer/cobot-avatar.js', 'src/shared/cobot-avatar.js']) {
    for (const [, , text] of read(file).matchAll(/(['"`])((?:(?!\1)[^\\\n])*?)\1/g)) {
      if (CJK.test(text) && !text.includes('${') && !(text in dict)) missing.add(`${file}: ${text}`);
    }
  }
  assert.deepStrictEqual([...missing], []);
});

test('主进程：CoBot 报错和通知都经过翻译，英文表里都有', () => {
  const { EN } = require(path.join(ROOT, 'src/main/i18n.cjs'));
  const missing = [];
  for (const file of ['src/main/cobot.cjs', 'src/main/cobot-activity.cjs', 'src/main/automations.cjs']) {
    const source = read(file);
    assert.doesNotMatch(source, /new Error\('[^']*[\u4e00-\u9fff]/, `${file} 有未翻译的报错`);
    for (const [, args] of source.matchAll(/(?:\btranslate|[^\w.]t)\(([^)]*)\)/g)) {
      for (const [, key] of args.matchAll(/'([^']*)'/g)) if (CJK.test(key) && !(key in EN)) missing.push(`${file}: ${key}`);
    }
  }
  assert.deepStrictEqual(missing, []);
});

test('切到英文后，CoBot 报错是英文', () => {
  fs.writeFileSync(path.join(temp, 'config.json'), JSON.stringify({ version: 2, language: 'en' }));
  const { CoBots } = require(path.join(ROOT, 'src/main/cobot.cjs'));
  const { EventEmitter } = require('events');
  const engine = new EventEmitter();
  engine.state = { status: 'ready' };
  const bots = new CoBots({ engine, isWorkspace: () => true, sandboxFor: () => ({}), changed: () => {}, createTask: () => ({}) });
  assert.throws(() => bots.get('missing'), /^Error: This CoBot no longer exists$/);
  assert.throws(() => bots.save({ name: ' ' }), /Enter a CoBot name/);
  const builtIn = bots.list().find((bot) => bot.id === 'cobot_default');
  assert.strictEqual(builtIn.name, 'CoBot', '内置名字在各语言均为 CoBot');
  bots.get('cobot_default').currentThreadId = 'thread_1';
  bots.save({ id: 'cobot_default', name: 'CoBot', cwd: '' });
  assert.strictEqual(bots.get('cobot_default').name, 'CoBot', '原样保存显示名不算改名');
  assert.strictEqual(bots.get('cobot_default').currentThreadId, 'thread_1', '没改名就不会开启新上下文');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
