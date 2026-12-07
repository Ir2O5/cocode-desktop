'use strict';

/* Runs every test file in this directory and exits non-zero on any failure. */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const files = fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.cjs')).sort();
fs.mkdirSync(path.join(__dirname, '..', '.tmp'), { recursive: true });
if (!files.length) {
  console.log('no test files');
  process.exit(0);
}

let failed = 0;
for (const file of files) {
  console.log(`\n=== ${file} ===`);
  const res = spawnSync(process.execPath, [path.join(__dirname, file)], { stdio: 'inherit' });
  if (res.status !== 0) failed++;
}

console.log(`\n${files.length - failed}/${files.length} files passed`);
process.exit(failed ? 1 : 0);
