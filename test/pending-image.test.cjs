'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, '../src/renderer/thread.js'), 'utf8');
const start = source.indexOf('  function pendingImagePayload(item) {');
const end = source.indexOf('  function finalReply', start);
assert.ok(start >= 0 && end > start, 'pendingImagePayload moved; update this test');
const pendingImagePayload = new Function(`${source.slice(start, end)}; return pendingImagePayload;`)();

const item = { text: '![image](data:image/png;base64,' + 'A'.repeat(2000) };
assert.strictEqual(pendingImagePayload(item), true, 'a half-arrived picture is not an answer yet');

item.text += 'A'.repeat(2000);
assert.strictEqual(pendingImagePayload(item), true, 'more base64 keeps it pending');

item.text += ')';
assert.strictEqual(pendingImagePayload(item), false, 'the closing parenthesis finishes the picture');

assert.strictEqual(pendingImagePayload({ text: '![image](data:image/png;base64,AAAA)' }), false);
assert.strictEqual(pendingImagePayload({ text: '普通的回复' }), false);
assert.strictEqual(pendingImagePayload({ text: '' }), false);
console.log('ok - pending image payload detection');
