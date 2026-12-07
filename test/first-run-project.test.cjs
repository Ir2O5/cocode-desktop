'use strict';

/*
 * First run: an empty 「Cocode新项目」 folder on the Desktop, opened as a
 * project of the same name.
 *
 * Run: node test/first-run-project.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MAIN = fs.readFileSync(path.join(ROOT, 'src/main.cjs'), 'utf-8');
const I18N = fs.readFileSync(path.join(ROOT, 'src/main/i18n.cjs'), 'utf-8');
const { firstRunFolder } = require('../src/main/projects.cjs');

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

process.stdout.write('\nfirst-run project\n');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'firstrun-'));

test('creates <Desktop>/Cocode新项目 when it does not exist', () => {
  const dir = firstRunFolder(base, 'Cocode新项目');
  assert.strictEqual(dir, path.join(base, 'Cocode新项目'));
  assert.ok(fs.statSync(dir).isDirectory());
});

test('reuses an existing empty folder (a stray .DS_Store does not count)', () => {
  fs.writeFileSync(path.join(base, 'Cocode新项目', '.DS_Store'), '');
  assert.strictEqual(firstRunFolder(base, 'Cocode新项目'), path.join(base, 'Cocode新项目'));
});

test('never mixes with a folder that already holds the user\'s files', () => {
  fs.writeFileSync(path.join(base, 'Cocode新项目', 'notes.txt'), 'mine');
  const dir = firstRunFolder(base, 'Cocode新项目');
  assert.strictEqual(dir, path.join(base, 'Cocode新项目 2'));
  assert.deepStrictEqual(fs.readdirSync(path.join(base, 'Cocode新项目')).sort(), ['.DS_Store', 'notes.txt']);
});

test('main uses the Desktop and the project takes the folder name', () => {
  assert.ok(/firstRunFolder\(base, t\('Cocode新项目'\)\)/.test(MAIN));
  assert.ok(/app\.getPath\('desktop'\)/.test(MAIN.split("handle('projects:list'")[1].slice(0, 900)));
  assert.ok(/'Cocode新项目': 'CoCode New Project'/.test(I18N));
});

fs.rmSync(base, { recursive: true, force: true });

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}
