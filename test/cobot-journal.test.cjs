'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-journal-test-'));
process.env.CODEX_AGENT_HOME = home;
const { CoBots } = require('../src/main/cobot.cjs');
const { sharedFile, ownFile } = require('../src/main/cobot-journal.cjs');
const { CoBotActivity } = require('../src/main/cobot-activity.cjs');
after(() => fs.rmSync(home, { recursive: true, force: true }));
const read = (file) => fs.readFileSync(file, 'utf8');
const make = () => new CoBots({ engine: new EventEmitter(), channel: Object.assign(new EventEmitter(), {
  pending: () => []
}), changed() {}, isWorkspace: () => true });

test('rebuilds pre-existing group history by ID and appends successful personal actions exactly once', async () => {
  const a = 'cobot_default', b = 'peer', c = 'another';
  const names = [a, b, c].map((id) => ({ id, name: 'Same Name', persona: '', memory: '', guidance: [], contexts: [] }));
  fs.writeFileSync(path.join(home, 'cobots.json'), JSON.stringify(names));
  // The previous release had neither Markdown logs nor group creation timestamps.
  const old = new CoBotActivity(() => {});
  const group = old.createGroup('Design', [a, b, c]);
  old.postGroup(group, null, 'user message not shared');
  old.postGroup(group, names[0], 'A checked the drawing.');
  old.postGroup(group, names[1], 'B found the label.');
  old.postGroup(group, names[0], 'password: do-not-persist-in-markdown');
  const bots = make();
  assert.match(read(ownFile(a)), /A checked the drawing/);
  assert.doesNotMatch(read(ownFile(a)), /B found|do-not-persist/);
  assert.match(read(ownFile(b)), /B found the label/);
  assert.doesNotMatch(read(sharedFile), /checked the drawing|B found|user message not shared|do-not-persist/);
  assert.deepEqual(bots.activity.ownGroupHistory(a).map((row) => row.senderId), [a, a]);
  assert.equal(bots.activity.ownGroupHistory(a)[0].groupId, group.id);

  const run = (persona) => bots._runTool(a, {}, {
    tool: 'cobot_update_settings', arguments: { persona }, threadId: 'session', turnId: 'turn'
  });
  await run('Private character details');
  await run('Private character details');
  bots.save({ id: a, persona: 'Second profile' });
  assert.equal(read(sharedFile).match(/更新了人设/g)?.length, 2);
  assert.doesNotMatch(read(sharedFile), /Private character details|Second profile/);
  const stored = { legacy: [], messages: [{ id: 'dm', at: Date.now(), role: 'assistant', text: 'Not for colleagues' }] };
  bots._saveConversation(a, stored);
  bots._saveConversation(a, stored);
  const history = await bots.history(a);
  assert.equal(history.messages.filter((e) => e.kind === 'persona').length, 2);
  assert.ok(history.messages.filter((e) => e.kind === 'persona').every((e) => e.role === 'event' && Number.isFinite(e.at)));
  const before = [read(sharedFile), read(ownFile(a))];
  assert.equal(before[0].match(/已回复用户/g)?.length, 1);
  assert.doesNotMatch(before[0], /Not for colleagues/);
  const reopened = make();
  assert.deepEqual(before, [read(sharedFile), read(ownFile(a))]);
  assert.equal((await reopened.history(a)).messages.filter((e) => e.kind === 'persona').length, 2);
  const output = JSON.parse(await reopened._runTool(b, {}, { tool: 'cobot_activity_history', arguments: { scope: 'shared' } }));
  assert.ok(output.some((e) => e.text.includes('已回复用户')));
  assert.ok(!JSON.stringify(output).includes('Not for colleagues'));
});
