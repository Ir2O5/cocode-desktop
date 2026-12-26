'use strict';

/*
 * GPT-family models only cite real sources when the built-in web_search tool is
 * in the request. Without it they imitate ChatGPT's private turn…view… markers,
 * which carry no URL. The proxy adds the tool for GPT models and nothing else.
 */

const assert = require('assert');
const { ensureWebSearch, isGptModel } = require('../src/main/account/web-search.cjs');

const encode = (o) => Buffer.from(JSON.stringify(o), 'utf8');
const decode = (b) => JSON.parse(b.toString('utf8'));

for (const model of ['GPT-6-Astra', 'gpt-5.6-luna', 'codex/gpt-6-astra', 'gpt-5.5-api']) {
  assert.strictEqual(isGptModel(model), true, model);
}
for (const model of ['Deepseek-v4.1-flash', 'Claude-Fable-5.2', 'Gemini-4', 'Grok-4.7', 'o4-mini', 'gpt-4o']) {
  assert.strictEqual(isGptModel(model), false, model);
}

const plain = encode({ model: 'GPT-6-Astra', input: [{ role: 'user', content: 'hi' }] });
const added = decode(ensureWebSearch(plain, 'GPT-6-Astra'));
assert.deepStrictEqual(added.tools, [{ type: 'web_search' }]);
assert.strictEqual(added.input.length, 1, 'the rest of the body survives');

const tooled = encode({
  model: 'GPT-6-Astra',
  tools: [{ type: 'function', name: 'shell' }, { type: 'web_search' }]
});
assert.strictEqual(ensureWebSearch(tooled, 'GPT-6-Astra'), tooled, 'already has the tool');

const preview = encode({ model: 'gpt-5.6-luna', tools: [{ type: 'web_search_preview' }] });
assert.strictEqual(ensureWebSearch(preview, 'gpt-5.6-luna'), preview);

// Responses Lite carries tools in an input item and rejects a top-level array.
const lite = encode({
  model: 'gpt-6.3-astra',
  input: [{ type: 'additional_tools', tools: [{ type: 'namespace', name: 'functions' }] }]
});
assert.strictEqual(ensureWebSearch(lite, 'gpt-6.3-astra'), lite, 'Lite shape stays untouched');

const other = encode({ model: 'Deepseek-v4.1-flash', input: [] });
assert.strictEqual(ensureWebSearch(other, 'Deepseek-v4.1-flash'), other);

const broken = Buffer.from('{not json');
assert.strictEqual(ensureWebSearch(broken, 'GPT-6-Astra'), broken);

console.log('web-search: 12 passed, 0 failed');
