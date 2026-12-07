'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AccountNoticeInbox, isServerNotice } = require('../src/main/account/notice-inbox.cjs');
const payload = (...ids) => ({ data: ids.map((id) => ({
  id, title: `Notice ${id}`, category: 'refund', body: '<text>', createdAt: id * 1000, read: false
})) });

test('polls once, normalizes server-only rows and sends bounded account actions', async () => {
  const calls = [];
  const changes = [];
  let time = 1000;
  const inbox = new AccountNoticeInbox({ scope: () => 'a', clock: () => time,
    request: async (key, action) => {
      calls.push([key, action]);
      if (action?.action === 'read') return { data: [{ ...payload(7).data[0], read: true }] };
      if (action?.action === 'clear') return payload();
      return payload(7, 7);
    },
    onChange: (entries) => changes.push(entries)
  });
  await Promise.all([inbox.refresh(), inbox.refresh()]);
  await inbox.refresh();
  assert.equal(calls.length, 1);
  assert.deepEqual(changes[0].map(({ id, kind, category, threadId }) => [id, kind, category, threadId]),
    [['server-notice:7', 'system', 'refund', null]]);
  assert.equal(isServerNotice('server-notice:7'), true);
  await inbox.markRead(['local-1', 'server-notice:9', 'server-notice:7']);
  assert.deepEqual(calls.at(-1), ['a', { action: 'read', ids: [7] }]);
  assert.equal(changes.at(-1)[0].read, true);
  await inbox.through('clear');
  assert.deepEqual(calls.at(-1), ['a', { action: 'clear', through: 7 }]);
  assert.deepEqual(changes.at(-1), []);
  time += 6000;
  await inbox.refresh();
  assert.equal(calls.length, 4);
});

test('switch and sign-out discard stale payloads, even with overlapping syncs', async () => {
  let scope = 'a';
  let deliver;
  let view = [];
  const inbox = new AccountNoticeInbox({
    scope: () => scope,
    request: (key) => key === 'a' ? new Promise((resolve) => { deliver = resolve; }) : Promise.resolve(payload(23)),
    onChange: (entries) => { view = entries; }
  });
  const first = inbox.refresh();
  await Promise.resolve();
  assert.equal(typeof deliver, 'function');
  scope = 'b';
  await inbox.refresh();
  assert.equal(view[0].noticeId, 23);
  deliver(payload(1));
  await first;
  assert.equal(view[0].noticeId, 23);
  scope = null;
  await inbox.refresh();
  assert.deepEqual(view, []);
});

test('remote action errors are not treated as success; fetch errors preserve history', async () => {
  let offline = false, clock = 0, view;
  const inbox = new AccountNoticeInbox({ scope: () => 'a', clock: () => clock,
    request: async () => { if (offline) throw new Error('offline'); return payload(1); },
    onChange: (entries) => { view = entries; }
  });
  await inbox.refresh();
  offline = true;
  clock += 7000;
  await inbox.refresh();
  assert.equal(view.length, 1);
  await assert.rejects(inbox.through('clear'), /offline/);
  assert.equal(view.length, 1);
});
