'use strict';

/*
 * wireEngine() runs at module scope, while gatewayProxy/apiProxy are created
 * inside app.whenReady(). Referencing those locals from the notification
 * handler threw "ReferenceError: gatewayProxy is not defined" on every
 * thread/tokenUsage/updated notification (2.2.9), which surfaced as a
 * main-process JavaScript error dialog. The handler must use the proxies owned
 * by the Engine instance instead.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.cjs'), 'utf8');
const start = source.indexOf('function wireEngine()');
assert.notStrictEqual(start, -1, 'wireEngine() must exist');
const end = source.indexOf('\n}\n', start);
assert.notStrictEqual(end, -1, 'wireEngine() must have a top-level closing brace');
const body = source.slice(start, end);

assert.ok(/engine\.gatewayProxy/.test(body), 'the account proxy must come from the Engine instance');
assert.ok(/engine\.apiProxy/.test(body), 'the API-key proxy must come from the Engine instance');
assert.ok(!/(?<![.\w])gatewayProxy\b/.test(body), 'wireEngine() must not reference the whenReady() local gatewayProxy');
assert.ok(!/(?<![.\w])apiProxy\b/.test(body), 'wireEngine() must not reference the whenReady() local apiProxy');

console.log('  ok   wireEngine() reads proxies from the Engine instance');
