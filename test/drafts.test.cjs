'use strict';

/*
 * Composer drafts, one per conversation.
 *
 * Switching away used to carry the half-written message into the next thread,
 * and switching back lost it. The tricky part is not the storage but the empty
 * composer: at boot the textarea is empty before the conversation is known, so
 * "empty means the draft is gone" wiped the stored text on every reload — that
 * bug was caught by reloading the window and watching the draft vanish.
 *
 * Run: node test/drafts.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const APP = require('./renderer-source.cjs').appSource();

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

function body(name) {
  const src = require('./renderer-source.cjs').fnBody(APP, name);
  assert.ok(src, `${name} missing`);
  return src;
}

process.stdout.write('\ndrafts: storage\n');

test('drafts live in localStorage so a window reload keeps them', () => {
  assert.ok(/const DRAFT_KEY = 'cocode:drafts'/.test(APP), 'storage key');
  assert.ok(/localStorage\.getItem\(DRAFT_KEY\)/.test(APP), 'must read on boot');
  assert.ok(/localStorage\.setItem\(DRAFT_KEY/.test(APP), 'must write back');
});

test('the map is capped so a long history cannot grow without bound', () => {
  assert.ok(/const DRAFT_LIMIT = 60/.test(APP));
  assert.ok(/keys\.slice\(0, Math\.max\(0, keys\.length - DRAFT_LIMIT\)\)/.test(APP));
});

test('a single huge paste is not stored', () => {
  assert.ok(/const DRAFT_MAX_CHARS = 20000/.test(APP));
});

test('the draft module runs instead of throwing on an undefined quote limit', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src/renderer/features/drafts.js'), 'utf-8');
  const stored = {
    't:t1': { text: 'half-written', files: [], quotes: ['quoted passage'] }
  };
  const prompt = { value: '' };
  const calls = { attachments: 0, quotes: 0, composer: 0 };
  const sandbox = {
    window: { Features: {} },
    localStorage: {
      getItem: () => JSON.stringify(stored),
      setItem: () => {}
    },
    clearTimeout,
    setTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);

  const S = {
    activeThreadId: 't1',
    activeProjectId: 'p1',
    attachments: [],
    attachmentDirs: new Set(),
    quotes: [],
    settings: { model: 'test-model', reasoningEffort: 'high' },
    models: []
  };
  const drafts = sandbox.window.Features.drafts({
    $: (id) => id === 'prompt' ? prompt : null,
    S,
    autoresize() {},
    clampEffort(efforts, effort) { return effort; },
    preferredEffortForModel() { return 'high'; },
    renderAttachments() { calls.attachments++; },
    renderQuotes() { calls.quotes++; },
    renderModelPill() {},
    updateComposerState() { calls.composer++; }
  });

  drafts.restoreDraft();
  assert.strictEqual(prompt.value, 'half-written');
  assert.deepStrictEqual(Array.from(S.quotes, (q) => q.text), ['quoted passage']);

  prompt.value = 'edited';
  drafts.syncDraft();
  assert.strictEqual(calls.attachments, 1, 'attachments are painted after restore');
  assert.strictEqual(calls.quotes, 1, 'quotes are painted after restore');
  assert.strictEqual(calls.composer, 1, 'composer state is refreshed after restore');
});

process.stdout.write('\ndrafts: keys\n');

test('a conversation keys on its thread id', () => {
  assert.ok(/S\.activeThreadId \? `t:\$\{S\.activeThreadId\}`/.test(APP));
});

test('a not-yet-sent conversation keys on its project', () => {
  assert.ok(/\? `t:\$\{S\.activeThreadId\}` : `n:\$\{S\.activeProjectId \|\| 'none'\}`/.test(APP));
});

process.stdout.write('\ndrafts: switching\n');

test('switching away saves before the key changes', () => {
  const show = body('showNewThread');
  assert.ok(show.indexOf('saveDraft()') < show.indexOf('S.activeThreadId = null'), 'new conversation');
  const open = body('openThread');
  assert.ok(open.indexOf('saveDraft()') < open.indexOf('S.activeThreadId = threadId'), 'existing conversation');
});

test('switching back restores', () => {
  const show = body('showNewThread');
  const restore = show.indexOf('restoreDraft()');
  const focus = show.indexOf("$('prompt').focus()");
  assert.ok(restore !== -1 && focus !== -1 && restore < focus, 'new conversation restores before focus');
  assert.ok(/S\.activeThreadId = threadId;\n    restoreDraft\(\)/.test(APP), 'thread switch restores immediately');
});

test('a project switch moves the new-conversation draft too', () => {
  const fn = body('selectProject');
  assert.ok(/const loose = !S\.activeThreadId/.test(fn), 'only when no thread is open');
  assert.ok(/if \(loose\) saveDraft\(\)/.test(fn) && /if \(loose\) restoreDraft\(\)/.test(fn));
});

process.stdout.write('\ndrafts: emptying\n');

test('switching never deletes a draft', () => {
  const save = body('saveDraft');
  assert.ok(!/delete drafts\[/.test(save), 'an empty composer at boot must not wipe the stored text');
  // A draft now carries its attachments too, so "empty" means no text *and* no
  // files; a staged picture is a draft even when nothing has been typed.
  assert.ok(/const files = S\.attachments\.slice\(0, DRAFT_MAX_FILES\)/.test(save), 'attachments join the draft');
  assert.ok(/if \(!text\.trim\(\) && !files\.length && !quotes\.length && !annotations\.length\) return;/.test(save));
});

test('attachments switch with the conversation, like the text', () => {
  assert.ok(/drafts\[draftKey\(\)\] = \{ text, files, quotes, annotations \}/.test(body('saveDraft')), 'stored per conversation');
  const restore = body('restoreDraft');
  assert.ok(/S\.attachments = \(draft && Array\.isArray\(draft\.files\) \? draft\.files : \[\]\)\.slice\(\)/.test(restore), 'restored on switch');
  assert.ok(/renderAttachments\(\);/.test(restore), 'and painted');
});

test('drafts written before attachments existed still open', () => {
  assert.ok(/if \(typeof value === 'string'\) raw\[key\] = \{ text: value, files: \[\] \}/.test(APP), 'old string drafts are upgraded');
});

test('only a real edit can empty a draft', () => {
  const sync = body('syncDraft');
  assert.ok(/delete drafts\[key\]/.test(sync), 'clearing the box drops that draft');
  const input = /ta\.addEventListener\('input', \(\) => \{[\s\S]{0,120}syncDraft\(\);/.test(APP);
  assert.ok(input, 'the input listener mirrors the textarea');
});

test('sending clears the draft for the conversation it came from', () => {
  const submit = body('submit');
  assert.ok(/textarea\.value = '';[\s\S]{0,220}syncDraft\(\);/.test(submit), 'send path must drop the draft');
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}
