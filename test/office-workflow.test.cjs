'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-office-workflow-'));
process.env.CODEX_AGENT_HOME = home;
const { instructionsFor } = require('../src/main/model-profiles.cjs');
const store = require('../src/main/prompt-store.cjs');
const ExcelJS = require('../office-runtime/node_modules/exceljs');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const cli = path.join(root, 'office-runtime/tools/office.cjs');
const env = { ...process.env, CODEXAGENT_ELECTRON: process.execPath };
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok ${name}`); }
  catch (error) { failed++; console.error(`  FAIL ${name}\n${error.stack}`); }
}

function run(args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', timeout: 15000, env
  });
  assert.ifError(result.error);
  return result;
}

async function main() {
  const windows = instructionsFor(store.systemPrompt({}), 'codex/gpt-6.1-sol', {}, 'win32');
  const posix = instructionsFor(store.systemPrompt({}), 'codex/gpt-6.1-sol', {}, 'darwin');
  const skill = read('skills/office-excel/SKILL.md');

  await test('Windows GPT has native call syntax without losing shared safety or user preferences', () => {
    assert.ok(windows.includes('prefix `&` is a call operator'));
    assert.ok(windows.includes('POSIX-style trailing `&` is not supported'));
    assert.ok(windows.includes('$LASTEXITCODE'));
    assert.ok(windows.includes('PowerShell here-string'));
    assert.ok(windows.includes('POSIX heredocs'));
    assert.ok(!windows.includes('never `Start-Job`, `Start-Process` or `&`'));
    assert.ok(!windows.includes('A command that has printed nothing for a minute is stuck'));
    for (const rule of ['# Safety', '# Skills and live capabilities', 'never overwrite the user\'s originals']) {
      assert.ok(windows.includes(rule), rule);
    }
    const custom = instructionsFor(store.systemPrompt({}), 'codex/gpt-6.1-sol', {
      developerInstructions: 'KEEP-USER-VOICE'
    }, 'win32');
    assert.ok(custom.indexOf('KEEP-USER-VOICE') > custom.indexOf('# Windows shell'));
    assert.ok(!posix.includes('# Windows shell'));
  });

  await test('short tasks stay foreground and GPT cannot mistake silence for a timeout', () => {
    assert.ok(windows.includes('Run short, bounded work in the foreground'));
    assert.ok(windows.includes('without skipping validation or permission checks'));
    assert.ok(windows.includes('do not start duplicate work'));
    assert.ok(windows.includes('unless a timeout actually occurred'));
    assert.ok(windows.includes('Do not re-read unchanged evidence') ||
      windows.includes('do not re-read unchanged evidence'));
  });

  await test('Office recovery is bounded, evidence-driven and does not require system Node', () => {
    for (const rule of [
      'not a system `node` installation',
      'at most one grouped environment diagnostic',
      'Empty stdout alone does not prove a hang',
      'A denied command is not a reason',
      'Do not dump environment variables or secrets',
      'Only use ZIP/XML, .NET or another runtime when'
    ]) assert.ok(windows.includes(rule), rule);
    assert.ok(skill.includes('Missing system `node` or Python is not a blocker'));
    assert.ok(skill.includes('Do not start a second copy'));
    assert.ok(skill.includes('File existence alone does not prove correctness'));
    assert.ok(skill.includes('do not round-trip through CSV'));
  });

  const input = path.join(home, '中文 空格 原表.xlsx');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('主表');
  ws.addRow(['编号', '姓名', '金额']);
  ws.addRow(['001', ' Alice ', 12.5]);
  ws.addRow(['002', ' 张三 ', { formula: 'C2*2', result: 25 }]);
  ws.getCell('B2').font = { bold: true };
  ws.getCell('C2').numFmt = '0.00';
  wb.addWorksheet('备注').addRow(['保留此工作表']);
  await wb.xlsx.writeFile(input);
  const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const originalHash = hash(input);

  await test('real CLI reads a workbook whose path has Chinese characters and spaces', () => {
    const info = run(['excel', 'info', input]);
    assert.strictEqual(info.status, 0, info.stderr);
    assert.deepStrictEqual(JSON.parse(info.stdout).map((sheet) => sheet.工作表), ['主表', '备注']);
    const preview = run(['excel', 'preview', input, '--rows', '2']);
    assert.strictEqual(preview.status, 0, preview.stderr);
    assert.ok(preview.stdout.includes('Alice'));
    assert.ok(preview.stdout.includes('张三'));
  });

  await test('bad input has a nonzero exit and useful stderr, not a silent success', () => {
    const result = run(['excel', 'info', path.join(home, '不存在.xlsx')]);
    assert.notStrictEqual(result.status, 0);
    assert.ok(result.stderr.includes('找不到文件'));
    assert.strictEqual(result.stdout.trim(), '');
  });

  await test('the documented analysis example runs and reports failures through its exit status', async () => {
    const example = /```js\n([\s\S]*?)\n```/.exec(skill);
    assert.ok(example, 'analysis example');
    const data = new ExcelJS.Workbook();
    const sheet = data.addWorksheet('成绩');
    sheet.addRow(['班级', '分数']);
    sheet.addRow(['A', 70]);
    sheet.addRow(['A', 90]);
    await data.xlsx.writeFile(path.join(home, '数据.xlsx'));
    const script = path.join(home, 'analyze.cjs');
    fs.writeFileSync(script, example[1], 'utf8');
    const options = {
      cwd: home, encoding: 'utf8', timeout: 15000,
      env: { ...env, NODE_PATH: path.join(root, 'office-runtime/node_modules') }
    };
    const result = spawnSync(process.execPath, [script], options);
    assert.ifError(result.error);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('A 80.0'));
    fs.renameSync(path.join(home, '数据.xlsx'), path.join(home, '已移走.xlsx'));
    const bad = spawnSync(process.execPath, [script], options);
    assert.ifError(bad.error);
    assert.notStrictEqual(bad.status, 0);
    assert.ok(bad.stderr.includes('数据.xlsx'));
  });

  await test('foreground library cleanup saves a separate file and verifies data, formulas and styles', async () => {
    const output = path.join(home, '中文 空格 整理后.xlsx');
    const script = path.join(home, 'cleanup.cjs');
    fs.writeFileSync(script, `
const ExcelJS = require('exceljs');
(async () => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(process.argv[2]);
  const ws = wb.getWorksheet('主表');
  ws.getColumn(2).eachCell((cell, row) => {
    if (row > 1 && typeof cell.value === 'string') cell.value = cell.value.trim();
  });
  await wb.xlsx.writeFile(process.argv[3]);
  const check = new ExcelJS.Workbook();
  await check.xlsx.readFile(process.argv[3]);
  console.log(JSON.stringify({ rows: check.getWorksheet('主表').actualRowCount }));
})().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
`, 'utf8');
    const result = process.platform === 'win32'
      ? spawnSync(process.execPath, [script, input, output], {
        encoding: 'utf8', timeout: 15000,
        env: { ...env, NODE_PATH: path.join(root, 'office-runtime/node_modules') }
      })
      : spawnSync(path.join(root, 'office-runtime/bin/office-node'), [script, input, output], {
        encoding: 'utf8', timeout: 15000, env
      });
    assert.ifError(result.error);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(JSON.parse(result.stdout), { rows: 3 });
    const check = new ExcelJS.Workbook();
    await check.xlsx.readFile(output);
    const cleaned = check.getWorksheet('主表');
    assert.strictEqual(cleaned.getCell('B2').value, 'Alice');
    assert.strictEqual(cleaned.getCell('B3').value, '张三');
    assert.strictEqual(cleaned.getCell('A2').value, '001');
    assert.deepStrictEqual(cleaned.getCell('C3').value, { formula: 'C2*2', result: 25 });
    assert.strictEqual(cleaned.getCell('B2').font.bold, true);
    assert.strictEqual(cleaned.getCell('C2').numFmt, '0.00');
    assert.strictEqual(check.getWorksheet('备注').getCell('A1').value, '保留此工作表');
    assert.strictEqual(hash(input), originalHash);
  });
}

main().catch((error) => {
  failed++;
  console.error(error.stack);
}).finally(() => {
  fs.rmSync(home, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
});
