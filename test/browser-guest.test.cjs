'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { configureBrowserPermissions, protectBrowserGuests, LOCAL_BROWSER_PARTITION, WEB_BROWSER_PARTITION } =
  require('../src/main/browser-guest.cjs');

function handlers(allowPagePermissions) {
  const bound = {};
  configureBrowserPermissions({
    setPermissionCheckHandler(fn) { bound.check = fn; },
    setPermissionRequestHandler(fn) { bound.request = fn; },
    setDevicePermissionHandler(fn) { bound.device = fn; },
    setDisplayMediaRequestHandler(fn) { bound.display = fn; }
  }, allowPagePermissions);
  return bound;
}

test('remote browser grants only limited, same-origin main-frame capabilities', () => {
  const h = handlers(true);
  const guest = { getURL: () => 'https://example.com/watch', isDestroyed: () => false };
  const main = { isMainFrame: true, requestingUrl: 'https://example.com/watch' };
  const origin = 'https://example.com';
  for (const permission of ['fullscreen', 'pointerLock', 'clipboard-sanitized-write']) {
    assert.equal(h.check(guest, permission, origin, main), true);
    h.request(guest, permission, (allowed) => assert.equal(allowed, true), main);
  }
  for (const permission of ['clipboard-read', 'deprecated-sync-clipboard-read', 'geolocation', 'media',
    'display-capture', 'notifications', 'fileSystem', 'openExternal', 'usb', 'hid', 'serial', 'unknown']) {
    assert.equal(h.check(guest, permission, origin, main), false, permission);
    h.request(guest, permission, (allowed) => assert.equal(allowed, false, permission), main);
  }
  for (const request of [undefined, { ...main, isMainFrame: false },
    { ...main, requestingUrl: 'https://sub.example.com/watch' }, { ...main, requestingUrl: 'file:///foo' },
    { ...main, requestingUrl: 'http://example.com/watch' }]) {
    assert.equal(h.check(guest, 'fullscreen', request?.requestingUrl, request), false);
    h.request(guest, 'fullscreen', (allowed) => assert.equal(allowed, false), request);
  }
  assert.equal(h.check(null, 'fullscreen', origin, main), false);
  assert.equal(h.check({ ...guest, isDestroyed: () => true }, 'fullscreen', origin, main), false);
  assert.equal(h.device({}), false);
  h.display({}, (streams) => assert.deepEqual(streams, {}));
});

test('local preview session does not inherit web browser permissions', () => {
  const h = handlers();
  const origin = 'http://localhost:8123';
  const guest = { getURL: () => origin, isDestroyed: () => false };
  const details = { isMainFrame: true, requestingUrl: origin };
  assert.equal(h.check(guest, 'fullscreen', origin, details), false);
  h.request(guest, 'fullscreen', (allowed) => assert.equal(allowed, false), details);
  assert.equal(h.device({}), false);
  h.display({}, (streams) => assert.deepEqual(streams, {}));
});

test('both guest partitions enforce sandboxing before Electron attaches the page', () => {
  const host = new EventEmitter();
  protectBrowserGuests(host, () => {});
  for (const partition of [WEB_BROWSER_PARTITION, LOCAL_BROWSER_PARTITION]) {
    const preferences = { preload: 'untrusted.cjs', nodeIntegration: true, nodeIntegrationInSubFrames: true,
      nodeIntegrationInWorker: true, webSecurity: false, contextIsolation: false, sandbox: false,
      allowRunningInsecureContent: true, webviewTag: true };
    host.emit('will-attach-webview', { preventDefault: () => assert.fail('allowed guest was rejected') },
      preferences, { src: 'https://example.com', partition });
    assert.deepEqual(preferences, {
      nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
      contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false, webviewTag: false
    });
  }
  let blocked = 0;
  for (const [src, partition] of [['file:///secret', WEB_BROWSER_PARTITION], ['https://example.com', '']]) {
    host.emit('will-attach-webview', { preventDefault: () => blocked++ }, {}, { src, partition });
  }
  assert.equal(blocked, 2);
});
