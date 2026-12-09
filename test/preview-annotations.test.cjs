'use strict';

/*
 * Ctrl+drag annotations in the full-window preview.
 *
 * The geometry is shared by the renderer (marquee), the main process (crop) and
 * the message text (file + region + request). If they disagree the model gets a
 * screenshot of one area and a sentence describing another, so the rectangle is
 * tested as one contract.
 *
 * Run: node test/preview-annotations.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-preview-'));
process.env.CODEX_AGENT_HOME = HOME;

const ROOT = path.join(__dirname, '..');
const PA = require(path.join(ROOT, 'src/shared/preview-annotation.js'));
const main = require(path.join(ROOT, 'src/main/preview-annotations.cjs'));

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

const VP = { width: 1200, height: 800 };

process.stdout.write('\ngeometry\n');

test('narrow previews place notes above or below without obscuring the selection', () => {
  const b = { left: 540, right: 840, top: 80, bottom: 740 };
  for (const y of [100, 600]) {
    const p = PA.placeBubble({ x: 550, y, width: 280, height: 80 }, 250, 120, b);
    assert.equal(p.overlap, 0);
    assert.ok(p.left >= b.left && p.left + 250 <= b.right && p.top >= b.top && p.top + 120 <= b.bottom);
  }
});

test('反向拖动也得到同一个矩形', () => {
  const a = PA.normalizeRect({ x: 100, y: 80 }, { x: 340, y: 260 }, VP);
  const b = PA.normalizeRect({ x: 340, y: 260 }, { x: 100, y: 80 }, VP);
  assert.deepStrictEqual(a, { x: 100, y: 80, width: 240, height: 180 });
  assert.deepStrictEqual(b, a);
});

test('超出视口的拖动被裁到边界内', () => {
  const r = PA.normalizeRect({ x: -50, y: -20 }, { x: 2000, y: 900 }, VP);
  assert.deepStrictEqual(r, { x: 0, y: 0, width: 1200, height: 800 });
});

test('误触的 Ctrl+单击不会变成 1×1 截图', () => {
  assert.strictEqual(PA.normalizeRect({ x: 10, y: 10 }, { x: 14, y: 18 }, VP), null);
  assert.strictEqual(PA.normalizeRect({ x: 10, y: 10 }, { x: 10, y: 10 }, VP), null);
});

test('百分比按视口计算，保留一位小数', () => {
  const p = PA.percentages({ x: 120, y: 80, width: 300, height: 160 }, VP);
  assert.deepStrictEqual(p, { x: 10, y: 10, w: 25, h: 20 });
});

test('截图向四周多留一圈，方便模型定位', () => {
  const r = main.clampRect({ x: 100, y: 80, width: 200, height: 100 }, VP, 14);
  assert.deepStrictEqual(r, { x: 86, y: 66, width: 228, height: 128 });
  const edge = main.clampRect({ x: 2, y: 3, width: 30, height: 20 }, VP, 14);
  assert.strictEqual(edge.x, 0);
  assert.strictEqual(edge.y, 0);
  assert.ok(edge.width <= VP.width && edge.height <= VP.height);
  assert.deepStrictEqual(main.clampRect({ x: 10, y: 10, width: 20, height: 20 }, VP, 0), { x: 10, y: 10, width: 20, height: 20 });
});

process.stdout.write('\nmessage\n');

test('批注文本写明文件、精确区域、截图和修改要求', () => {
  const text = PA.formatNote({
    file: '/Users/me/report.docx',
    rect: { x: 120, y: 80, width: 300, height: 160 },
    viewport: VP,
    note: '把标题改成「第三季度总结」',
    imagePath: '/Users/me/.codex-agent/annotations/ann-1.png'
  });
  assert.ok(text.includes('/Users/me/report.docx'));
  assert.ok(text.includes('x=120, y=80, 300×160 像素'));
  assert.ok(text.includes('左 10%、上 10%、宽 25%、高 20%'));
  assert.ok(text.includes('ann-1.png'));
  assert.ok(text.includes('修改要求：把标题改成「第三季度总结」'));
  assert.ok(/不是原文件的完整内容/.test(text), 'the crop is a region, not the whole file');
});

test('分页文档的批注写明页码与页内位置', () => {
  const text = PA.formatNote({
    file: 'report.pdf',
    rect: { x: 120, y: 80, width: 300, height: 160 },
    viewport: VP,
    note: '改这里',
    loc: { kind: 'pdf', page: 3, total: 12, x: 10, y: 20, w: 30, h: 5 }
  });
  assert.ok(text.includes('位置：第 3 页，共 12 页；页内左 10%、上 20%、宽 30%、高 5%'));
  const slide = PA.formatNote({
    file: 'deck.pptx',
    rect: { x: 10, y: 10, width: 100, height: 60 },
    viewport: VP,
    note: '改标题',
    loc: { kind: 'slide', page: 2, total: 5, x: 5, y: 6, w: 40, h: 20 }
  });
  assert.ok(slide.includes('位置：第 2 张幻灯片，共 5 张'));
});

test('没有分页信息时不写位置行，也不写空行', () => {
  const text = PA.formatNote({ file: 'a.png', rect: { x: 0, y: 0, width: 20, height: 20 }, viewport: VP, note: 'x' });
  assert.ok(!text.includes('位置：'));
  assert.ok(!/\n\n\n/.test(text));
  assert.strictEqual(PA.describeLocation(null), '');
  assert.strictEqual(PA.describeLocation({ kind: 'pdf', page: null }), '');
});

test('批注文本不带图片路径时也能成立', () => {
  const text = PA.formatNote({ file: 'a.png', rect: { x: 0, y: 0, width: 20, height: 20 }, viewport: VP, note: 'x' });
  assert.ok(!/区域截图/.test(text));
});

process.stdout.write('\ncapture\n');

test('文件名可预测、安全，并带毫秒避免连拍覆盖', () => {
  const at = new Date(2026, 10, 13, 21, 5, 6, 7).getTime();
  const name = PA.fileName('../weird thread/id', at);
  assert.ok(/^ann-weirdthreadid-\d{8}-\d{6}-\d{3}\.png$/.test(name), name);
  assert.notStrictEqual(PA.fileName('t', at), PA.fileName('t', at + 1));
});

test('主进程把截图矩形钳制到窗口内容区', () => {
  assert.deepStrictEqual(main.clampRect({ x: -20, y: 30, width: 500, height: 200 }, { width: 800, height: 600 }), {
    x: 0, y: 30, width: 500, height: 200
  });
  assert.deepStrictEqual(main.clampRect({ x: 700, y: 500, width: 400, height: 400 }, { width: 800, height: 600 }), {
    x: 700, y: 500, width: 100, height: 100
  });
  assert.throws(() => main.clampRect({ width: 0, height: 0 }, { width: 800, height: 600 }), /框选区域无效/);
});

test('PNG 被写到 annotations 目录，文件名带线程 id', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const saved = main.saveCapture(png, { threadId: 'thread-abc', at: Date.now(), width: 100, height: 50 });
  assert.ok(fs.existsSync(saved.path));
  assert.ok(saved.path.startsWith(main.DIR));
  assert.ok(path.basename(saved.path).startsWith('ann-thread-abc-'));
  assert.strictEqual(saved.width, 100);
  assert.strictEqual(saved.height, 50);
  assert.deepStrictEqual(fs.readFileSync(saved.path), png);
});

test('空截图被拒绝，而不是留下 0 字节附件', () => {
  assert.throws(() => main.saveCapture(Buffer.alloc(0), { threadId: 't' }), /截图为空/);
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
fs.rmSync(HOME, { recursive: true, force: true });
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}
