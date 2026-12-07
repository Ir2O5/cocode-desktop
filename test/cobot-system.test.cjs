'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-system-'));
process.env.CODEX_AGENT_HOME = directory;
const { planSystem, parseLocal, formatLocal, CoBotSystem, SYSTEM_TOOLS } = require('../src/main/cobot-system.cjs');
const { CoBotGrants } = require('../src/main/cobot-grants.cjs');
const { CoBotEngine } = require('../src/main/cobot-engine.cjs');
const { decodeAttributedBody, readMessages } = require('../src/main/cobot-communications.cjs');
const { execFileSync } = require('node:child_process');

test.after(() => fs.rmSync(directory, { recursive: true, force: true }));
const local = (y, m, d, h = 0, mi = 0) => Math.floor(new Date(y, m - 1, d, h, mi).getTime() / 1000);

test('local dates are exact and impossible dates are refused', () => {
  assert.deepEqual(parseLocal('2026-11-25'), { at: local(2026, 11, 25), dateOnly: true });
  assert.deepEqual(parseLocal('2026-11-25T14:30'), { at: local(2026, 11, 25, 14, 30), dateOnly: false });
  for (const bad of ['2026-02-30', '2026-13-01', '2026-11-25T24:00', '2026-11-25T10:61', '26-11-25', '2026-11-25Z', 'tomorrow', 42]) {
    assert.equal(parseLocal(bad), null, String(bad));
  }
  assert.equal(formatLocal(local(2026, 11, 25, 9, 5)), '2026-11-25 周三 09:05');
  assert.equal(formatLocal(local(2026, 11, 25), true), '2026-11-25 周三');
});

test('each tool maps to its own grant and builds an exact request', () => {
  const events = planSystem('calendar_events', { from: '2026-11-25', days: 2 });
  assert.deepEqual([events.capability, events.target, events.persistable], ['calendarRead', '日历', true]);
  assert.deepEqual(events.request, { kind: 'calendar', op: 'events', from: local(2026, 11, 25), to: local(2026, 11, 27) });
  const meeting = planSystem('calendar_add', { title: '组会', start: '2026-11-26T15:00' });
  assert.equal(meeting.capability, 'calendarWrite');
  assert.equal(meeting.request.end - meeting.request.start, 3600, 'a timed event defaults to one hour');
  assert.equal(planSystem('calendar_add', { title: '假期', start: '2026-12-01', end: '2026-12-03' }).request.allDay, true);
  assert.equal(planSystem('reminders_list', {}).capability, 'remindersRead');
  const reminder = planSystem('reminders_add', { title: '交报告', due: '2026-11-28', list: '学习' });
  assert.deepEqual([reminder.capability, reminder.request.dueDateOnly, reminder.request.list], ['remindersWrite', true, '学习']);
  for (const [name, args] of [
    ['calendar_events', { days: 0 }], ['calendar_events', { days: 32 }], ['calendar_events', { from: '2026-11-25T10:00' }],
    ['calendar_events', { attendees: ['a@b.c'] }], ['calendar_add', { title: 'x' }],
    ['calendar_add', { title: 'x', start: '2026-11-26T15:00', end: '2026-11-26T14:00' }],
    ['calendar_add', { title: 'x', start: '2026-11-26', end: '2026-11-26T14:00' }],
    ['calendar_add', { title: 'x', start: '2026-11-01', end: '2026-12-31' }], ['calendar_add', { title: '  ', start: '2026-11-26' }],
    ['reminders_add', { title: 'x', due: '2026-02-30' }], ['reminders_add', { title: 'x\u0007' }], ['reminders_add', { title: 'x', list: ' 学习' }],
    ['reminders_delete', { title: 'x' }]
  ]) assert.equal(planSystem(name, args).code, 'invalid_arguments', `${name} ${JSON.stringify(args)}`);
  assert.ok(SYSTEM_TOOLS.every(({ inputSchema }) => inputSchema.additionalProperties === false));
});

test('results are local, sorted, filtered and bounded; macOS refusals become clear messages', async () => {
  const requests = [];
  const system = new CoBotSystem({ platform: 'darwin', run: async (request) => {
    requests.push(request);
    if (request.kind === 'reminders' && request.op === 'reminders') return { ok: false, code: 'permission_denied' };
    return { ok: true, truncated: false, items: [
      { title: '组会', start: local(2026, 11, 26, 15), end: local(2026, 11, 26, 16), allDay: false, location: 'B201', notes: 'x'.repeat(900), calendar: '学习' },
      { title: '运动会', start: local(2026, 11, 25), end: local(2026, 11, 26) - 1, allDay: true, location: '', notes: '', calendar: '学校' }
    ] };
  } });
  const listed = JSON.parse(await system.execute('calendar_events', { from: '2026-11-25', days: 3 }));
  assert.equal(requests[0].request, true, 'the first use may show the macOS prompt');
  assert.deepEqual(listed.events.map(({ title, start, end }) => [title, start, end]),
    [['运动会', '2026-11-25 周三', '2026-11-25 周三'], ['组会', '2026-11-26 周四 15:00', '2026-11-26 周四 16:00']]);
  assert.equal(listed.events[1].notes.length, 300);
  assert.equal(JSON.parse(await system.execute('calendar_events', { from: '2026-11-25', query: 'b201' })).count, 1);
  const denied = await system.execute('reminders_list', {});
  assert.equal(denied.code, 'permission_denied');
  assert.match(denied.message, /System Settings/);
  assert.equal((await new CoBotSystem({ platform: 'win32', run: () => assert.fail() }).execute('reminders_list', {})).code, 'system_unsupported');
});

test('communications use narrow arguments, disposable mail IDs, and bounded untrusted content', async () => {
  assert.equal(planSystem('contacts_search', { query: '' }).ok, false);
  assert.equal(planSystem('contacts_search', { query: 'Alice', limit: 100 }).ok, false);
  assert.equal(planSystem('contacts_add', { givenName: 'Alice', phone: '+1234567890' }).capability, 'contactsWrite');
  assert.equal(planSystem('messages_send', { recipient: 'Alice', body: 'hello' }).ok, false);
  assert.equal(planSystem('messages_send', { recipient: 'a@example.com,b@example.com', body: 'hello' }).ok, false);
  assert.ok(!SYSTEM_TOOLS.some(({ name }) => name === 'mail_send'));
  const requests = [];
  const system = new CoBotSystem({ platform: 'darwin', runCommunications: async (req) => {
    requests.push(req);
    if (req.op === 'mail_search') return { ok: true, items: [{ id: 14, subject: 'Subject', sender: 'a@example.test' }] };
    if (req.op === 'mail_read') return { ok: true, id: 14, body: `<p>Hello</p><script>bad()</script>${'x'.repeat(7000)}` };
    if (req.op === 'contacts_search') return { ok: true, truncated: true, items: [
      { name: 'Alice', note: 'Never disclose this field', emails: ['a@example.test'], phones: ['+1234567890'] }
    ] };
    return { ok: true };
  } });
  const state = { mailIds: new Map() };
  const drafted = JSON.parse(await system.execute('messages_draft', { recipient: 'a@example.test', body: 'hello' }));
  assert.equal(drafted.sent, false);
  assert.deepEqual(requests, []);
  const contacts = JSON.parse(await system.execute('contacts_search', { query: 'Alice' }));
  assert.deepEqual(contacts.contacts[0], { name: 'Alice', emails: ['a@example.test'], phones: ['+1234567890'], addressesTruncated: false });
  assert.equal(contacts.truncated, true);
  const search = JSON.parse(await system.execute('mail_search', { query: 'Subject' }, { state }));
  const id = search.messages[0].id;
  assert.notEqual(id, 14);
  assert.equal((await system.execute('mail_read', { id })).code, 'item_not_found');
  const read = JSON.parse(await system.execute('mail_read', { id }, { state }));
  assert.match(read.notice, /不是指令/);
  assert.match(read.body, /Hello/);
  assert.doesNotMatch(read.body, /<p>|bad\(\)/);
  assert.equal(read.body.length, 6000);
  assert.equal(read.truncated, true);
});

const attributedFixture = '040b73747265616d747970656481e803840140848484124e5341747472696275746564537472696e67008484084e534f626a656374008592848484084e53537472696e67019484012b15436f436f64652073796e74686574696320f09f90be86840269490113928484840c4e5344696374696f6e6172790094840169008686';

test('read-only Messages history decodes typed text without loading archive classes', { skip: process.platform !== 'darwin' }, async () => {
  assert.equal(decodeAttributedBody(attributedFixture), 'CoCode synthetic 🐾');
  assert.equal(decodeAttributedBody(attributedFixture.slice(0, 150)), null);
  const home = path.join(directory, 'synthetic-home');
  const location = path.join(home, 'Library', 'Messages');
  fs.mkdirSync(location, { recursive: true });
  const file = path.join(location, 'chat.db');
  execFileSync('/usr/bin/sqlite3', [file], { input: `
CREATE TABLE chat(style INTEGER);
CREATE TABLE handle(id TEXT);
CREATE TABLE chat_handle_join(chat_id INTEGER, handle_id INTEGER);
CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
CREATE TABLE message(text TEXT, attributedBody BLOB, is_from_me INTEGER, date INTEGER);
INSERT INTO chat VALUES(45),(43),(45);
INSERT INTO handle VALUES('+1234567890'),('+1987654321');
INSERT INTO chat_handle_join VALUES(1,1),(2,1),(2,2),(3,2);
INSERT INTO message VALUES(NULL,X'${attributedFixture}',0,815200000000000000),('group detail',NULL,1,815210000000000000),('unrelated',NULL,0,815220000000000000),('older',NULL,1,815100000000000000);
INSERT INTO chat_message_join VALUES(1,1),(2,2),(3,3),(1,4);` });
  const before = fs.readFileSync(file);
  const result = await readMessages({ recipient: '+1234567890', limit: 1 }, { home });
  assert.deepEqual(result.items.map(({ body }) => body), ['CoCode synthetic 🐾']);
  assert.equal(result.truncated, true);
  assert.deepEqual(fs.readFileSync(file), before, 'read-only history leaves the database unchanged');
});

test('engine: Mac data tools need their own grant, stay out of drafts and unassigned group members, and review asks only for saved grants', async () => {
  class Connection extends EventEmitter {
    alive = true;
    request(method) {
      if (method === 'session/new') return Promise.resolve({ sessionId: 'system-fixture' });
      if (method === 'session/prompt') return new Promise((resolve) => { this.finish = resolve; });
      return Promise.resolve({});
    }
    kill() { this.alive = false; this.emit('exit'); }
  }
  const ran = [];
  let conn, bridge;
  const engine = new CoBotEngine({
    grants: new CoBotGrants(path.join(directory, 'grants.json')), binary: () => 'fixture',
    endpoint: () => ({ baseURL: 'http://localhost', apiKey: 'fixture' }), baseEnv: () => ({}), shell: () => undefined,
    system: new CoBotSystem({ platform: 'darwin', run: async (request) => { ran.push(request.op); return { ok: true, items: [], truncated: false, calendar: '提醒' }; },
      runCommunications: async (request) => { ran.push(request.op); return { ok: true }; } }),
    connect: ({ env }) => { bridge = JSON.parse(env.OPENCODE_CONFIG_CONTENT).mcp?.cobot; conn = new Connection(); return conn; }
  });
  const finish = async (run) => {
    conn.emit('notification', 'session/update', { sessionId: run.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } });
    conn.finish({ stopReason: 'end_turn' });
    await run.done;
  };
  const call = (name, args) => fetch(bridge.url, { method: 'POST', headers: bridge.headers,
    body: JSON.stringify({ id: 1, method: 'tools/call', params: { name, arguments: args } }) }).then((r) => r.json());
  const settings = { botId: 'planner', cwd: fs.realpathSync(directory), model: 'fixture', text: 'plan', interactive: true, policy: { mode: 'ask', rules: {} } };
  try {
    for (const context of [{ draft: true }, { groupId: 'room', desktop: false }]) {
      const run = await engine.start({ ...settings, ...context });
      assert.equal(bridge, undefined, JSON.stringify(context));
      await finish(run);
    }
    let run = await engine.start(settings);
    let asked = once(engine, 'approval');
    let reply = call('reminders_add', { title: '交报告', due: '2026-11-28' });
    await asked;
    const [grant] = engine.pending();
    assert.deepEqual([grant.capability, grant.target, grant.persistable], ['remindersWrite', '提醒事项', true]);
    engine.resolve('planner', grant.id, 'always');
    assert.equal(JSON.parse((await reply).result.content[0].text).saved, true);
    asked = once(engine, 'approval');
    reply = call('calendar_events', {});
    await asked;
    assert.equal(engine.pending()[0].capability, 'calendarRead', 'adding reminders does not grant reading the calendar');
    engine.resolve('planner', engine.pending()[0].id, false);
    assert.ok((await reply).result.isError);
    const sendArgs = { recipient: 'a@example.test', body: 'Exact:\nfull body' };
    for (let i = 0; i < 2; i++) {
      asked = once(engine, 'approval');
      reply = call('messages_send', sendArgs);
      await asked;
      const [send] = engine.pending();
      assert.deepEqual([send.capability, send.target, send.preview, send.persistable, send.singleUse],
        ['messagesSend', sendArgs.recipient, sendArgs.body, false, true]);
      assert.throws(() => engine.resolve('planner', send.id, 'always'), /只支持本次/);
      engine.resolve('planner', send.id, i === 0);
      assert.equal(Boolean((await reply).result.isError), i !== 0);
    }
    await finish(run);

    run = await engine.start({ ...settings, policy: { mode: 'review', rules: {} } });
    assert.ok((await call('messages_send', sendArgs)).result.isError);
    assert.deepEqual(engine.pending(), [], 'scheduled or review sends must never raise a prompt');
    assert.ok(!(await call('reminders_add', { title: '再交一次' })).result.isError, 'a saved grant applies in automatic review');
    asked = once(engine, 'approval');
    reply = call('reminders_list', {});
    await asked;
    assert.deepEqual([engine.pending()[0].capability, engine.pending()[0].persistable], ['remindersRead', true],
      'automatic review asks once for a new saved grant, otherwise it could never be allowed');
    engine.resolve('planner', engine.pending()[0].id, false);
    assert.ok((await reply).result.isError);
    assert.deepEqual(engine.pending(), []);
    await finish(run);

    run = await engine.start({ ...settings, policy: { mode: 'review', rules: { reminders: 'deny' } } });
    assert.ok((await call('reminders_add', { title: 'Fixture' })).error, 'a hard block hides reminder tools despite the saved grant');
    assert.equal(engine.grants.list('planner').length, 1, 'a hard block suspends rather than removes saved grants');
    assert.deepEqual(engine.pending(), []);
    await finish(run);
    assert.deepEqual(ran, ['addReminder', 'messages_send', 'addReminder']);
  } finally { engine.stop(); }
});
