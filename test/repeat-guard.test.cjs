'use strict';

const assert = require('assert');
const { looksRepeated } = require('../src/main/repeat-guard.cjs');

assert.deepStrictEqual(looksRepeated('好。'.repeat(40)), { unit: '好。', count: 40 });
assert.strictEqual(looksRepeated('normal text with no repeats'), null);
assert.strictEqual(looksRepeated('\n'.repeat(100)), null, 'blank lines are formatting');
assert.strictEqual(looksRepeated('---'.repeat(50)), null, 'rules are formatting');
assert.strictEqual(looksRepeated('─'.repeat(80)), null, 'box-drawing rules are formatting');
assert.strictEqual(looksRepeated('abc'.repeat(10)), null, 'ten repetitions is below the threshold');

// Sentence-level loop seen on deepseek-v4.1-flash at 397K context (2026-11-03):
// a few sentences rotating, persona filler included.
const rotating = [
  '喵，空间够了，启动虚拟机继续测试喵。',
  '喵，空间腾出来了，现在启动虚拟机继续测试喵。',
  '喵，空间腾出来了，我来启动虚拟机继续测试喵～',
  '喵，先启动虚拟机确认一下现在的情况喵。',
  '喵，先启动虚拟机确认状态喵。'
];
let loop = '腾出 30GB 空间了喵！现在启动虚拟机，继续测试喵。';
for (let i = 0; i < 40; i++) loop += rotating[i % rotating.length];
const hit = looksRepeated(loop);
assert.ok(hit && hit.kind === 'sentence', 'rotating sentences are a loop');
assert.ok(hit.distinct <= 5);

// Ordinary prose and lists never repeat that tightly.
const prose = Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 步：处理文件 file_${i}.txt，结果正常。`).join('\n');
assert.strictEqual(looksRepeated(prose), null, 'distinct numbered lines are not a loop');
const bullets = Array.from({ length: 40 }, (_, i) => `- ${['读取配置', '检查日志', '对比输出', '更新文档', '运行测试', '提交结果', '整理备份'][i % 7]}（第 ${i} 轮）`).join('\n');
assert.strictEqual(looksRepeated(bullets), null, 'lines that differ by a number are distinct');

console.log('  ok  repeat guard');

// Block loop seen on Deepseek-v4.1-flash (2026-11-05): 27 one-to-three
// character imperatives rotating as a whole. Both checks above miss it.
const block = ['喵', '执行', '立刻', '上', '干', '做', '冲', '完成', '好', '喵喵喵',
  '开始', '动手', '做', '现在', '马上', '执行', '确定', '没问题', '上', '干', '做',
  '完成', '结束', '必须', '走', '来吧', '现在'];
const copies = (k) => Array.from({ length: k }, () => block.join('。') + '。').join('');
const prefix = '还没有全完成……先做备份和安装，再重启验证。马上。做。不要停。冲。完成它。现在。';
const eight = looksRepeated(copies(8));
assert.ok(eight && eight.kind === 'cycle' && eight.period === 27, 'a rotating block of short sentences is a loop');
assert.ok(looksRepeated(copies(3) + '喵'), 'three copies are enough');
assert.strictEqual(looksRepeated(copies(2) + '喵'), null, 'two copies are not');
const streamed = looksRepeated(prefix + copies(8));
assert.ok(streamed && streamed.period === 27, 'a prefix before the loop does not hide it');
// The loop should be caught early in a real stream.
let fed = '';
let caughtAt = 0;
for (const ch of prefix + copies(8)) { fed += ch; if (!caughtAt && looksRepeated(fed)) caughtAt = fed.length; }
assert.ok(caughtAt > 0 && caughtAt - prefix.length <= 400, `caught after ${caughtAt - prefix.length} chars of loop`);

// Legitimate text with repeated short lines must not trip it.
const table = ['| 文件 | 状态 |', '| --- | --- |', ...Array.from({ length: 20 }, (_, i) => `| src/a${i}.js | 通过 |`)].join('\n') + '\n';
assert.strictEqual(looksRepeated(table), null, 'table rows that differ are not a loop');
const steps = Array.from({ length: 40 }, (_, i) => `${i + 1}. ${['读取', '检查', '对比', '更新'][i % 4]}`).join('\n') + '\n';
assert.strictEqual(looksRepeated(steps), null, 'numbered steps are not a loop');
const proseZh = '今天先读配置。然后检查日志里有没有报错。接着对比两次输出。发现第三行不同。于是回头看提交记录。'
  + '找到了改动它的那次提交。确认是默认值写错了。改回来以后重新跑测试。测试全部通过。最后整理一下结论。';
assert.strictEqual(looksRepeated(proseZh.repeat(2) + '好'), null, 'prose quoted twice is not a loop');
const yesNo = '是。否。'.repeat(5);
assert.strictEqual(looksRepeated(yesNo + '好'), null, 'a short alternation needs more copies');
console.log('  ok  block loop');

// Isolate from the machine's learned windows.
process.env.CODEX_AGENT_HOME = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'repeat-guard-'));
const cw = require('../src/main/context-windows.cjs');
const cfg = cw.threadConfig({ contextWindow: 950000, autoCompactPercent: 80 }, 'Deepseek-v4.1-flash');
assert.strictEqual(cfg.model_auto_compact_token_limit, Math.round(950000 * 0.95 * 0.8), 'DeepSeek compacts where the setting says, not earlier');
assert.ok(!('DEEPSEEK_COMPACT_CAP' in cw), 'no hidden DeepSeek cap');
const ring = require('fs').readFileSync(require('path').join(__dirname, '../src/renderer/features/context-ring.js'), 'utf-8');
assert.ok(!/Math\.min\(base, 60\)|300000\)/.test(ring), 'the renderer has no hidden cap either');
assert.ok(/function longContextHint/.test(ring) && /CoCode 不会自动压缩/.test(ring), 'DeepSeek long-context risk is shown, not acted on');
console.log('  ok  compaction follows the setting');
console.log('\n3 passed, 0 failed');
