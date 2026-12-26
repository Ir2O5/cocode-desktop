'use strict';

/*
 * Network access for sandboxed commands.
 *
 * Without `[sandbox_workspace_write] network_access = true` the sandbox drops
 * every outbound connection, which is why a third-party model could not search,
 * fetch a page or call an API — and why it burned 177k tokens probing proxies
 * before giving up. The flag is the difference between "the agent can look
 * things up" and "the agent says it cannot".
 *
 * Run: node test/network.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { renderCodexConfig } = require(path.join(ROOT, 'src/main/codex-config.cjs'));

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

const base = {
  authMode: 'apiKey',
  api: { baseUrl: 'http://127.0.0.1:1/v1' },
  model: 'global:deepseek-v4.1-flash',
  retry: {}
};

process.stdout.write('\nnetwork: sandbox config\n');

test('on by default when the setting is absent', () => {
  const toml = renderCodexConfig(base, {});
  assert.ok(/\[sandbox_workspace_write\]/.test(toml), 'sandbox table must exist');
  assert.ok(/network_access = true/.test(toml), 'network must be allowed by default');
});

test('allowNetwork = false removes the flag', () => {
  const toml = renderCodexConfig({ ...base, allowNetwork: false }, {});
  assert.ok(!/network_access = true/.test(toml), 'flag must be absent');
});

test('writable roots and network live in the same table', () => {
  const toml = renderCodexConfig(base, { writableRoots: ['/tmp/queue'] });
  const table = /\[sandbox_workspace_write\]\n([\s\S]*?)\n\n/.exec(toml);
  assert.ok(table, 'table must be present');
  assert.ok(/writable_roots = \["\/tmp\/queue"\]/.test(table[1]), 'roots kept');
  assert.ok(/network_access = true/.test(table[1]), 'network kept');
});

test('network flag is written even with no writable roots', () => {
  // The common case: no render queue configured, but search still has to work.
  const toml = renderCodexConfig(base, {});
  assert.ok(/\[sandbox_workspace_write\]\nnetwork_access = true/.test(toml));
});

process.stdout.write('\nnetwork: websearch command\n');

const CLI = path.join(ROOT, 'tools', 'lib', 'websearch.cjs');
const WRAPPER = path.join(ROOT, 'tools', 'bin', 'websearch');

test('the command ships with the app', () => {
  assert.ok(fs.existsSync(CLI), 'websearch.cjs must exist');
  assert.ok(fs.existsSync(WRAPPER), 'shell wrapper must exist');
  const mode = fs.statSync(WRAPPER).mode;
  assert.ok(mode & 0o111, 'wrapper must be executable');
});

test('the wrapper runs on the bundled Electron, not a system node', () => {
  const text = fs.readFileSync(WRAPPER, 'utf-8');
  assert.ok(/ELECTRON_RUN_AS_NODE=1/.test(text), 'must switch Electron into node mode');
  assert.ok(/CODEXAGENT_ELECTRON/.test(text), 'must use the app binary');
});

test('Exa results parse into title, url, excerpt and date', () => {
  const { exaText, parseExa } = require(CLI);
  const text =
    'Title: Releases · google-gemini/gemini-cli\nURL: https://github.com/google-gemini/gemini-cli/releases\nPublished: N/A\nAuthor: N/A\nHighlights:\n# v0.67.0\n\nreleased this 04 Nov\n\n---\n\n' +
    'Title: @google/gemini-cli - npm\nURL: https://www.npmjs.com/package/@google/gemini-cli\nPublished: 2026-10-27T20:30:04.000Z\nAuthor: N/A\nHighlights:\n0.66.0 latest';
  const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } })}\n\n`;
  const items = parseExa(exaText(sse), 6);
  assert.strictEqual(items.length, 2);
  assert.strictEqual(items[0].url, 'https://github.com/google-gemini/gemini-cli/releases');
  assert.strictEqual(items[0].date, '', 'N/A is not a date');
  assert.strictEqual(items[0].snippet, 'v0.67.0 released this 04 Nov');
  assert.strictEqual(items[1].date, '2026-10-27T20:30:04.000Z');
  assert.strictEqual(parseExa(text, 1).length, 1, 'count is honoured');
});

test('an Exa error is raised so the Bing fallback runs', () => {
  const { exaText } = require(CLI);
  assert.throws(() => exaText(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'rate limited' } })}`), /rate limited/);
  assert.throws(() => exaText('<html>gateway</html>'), /无法解析/);
});

test('PATH injection points at tools/bin', () => {
  const engine = fs.readFileSync(path.join(ROOT, 'src/main/engine.cjs'), 'utf-8');
  assert.ok(/resourceDir\(this\.app, 'tools'\), 'bin'/.test(engine), 'engine must add tools/bin to PATH');
});

test('packaging ships the tools directory', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
  const froms = pkg.build.extraResources.map((r) => r.from);
  assert.ok(froms.includes('tools'), 'tools must be in extraResources');
});

process.stdout.write('\nnetwork: prompt wiring\n');

test('every non-OpenAI family is told to use websearch', () => {
  for (const name of ['deepseek', 'gemini', 'qwen', 'kimi', 'glm', 'default']) {
    const text = fs.readFileSync(path.join(ROOT, 'src/main/prompts/models', `${name}.md`), 'utf-8');
    assert.match(text, /\bwebsearch\s+"/, `${name} must show how to use the websearch command`);
    const warning = text.split(/[.\n]/).some((sentence) =>
      /\bhosted\b/i.test(sentence) && /\bweb_search\b/.test(sentence) &&
      /\b(?:unavailable|no (?:hosted `web_search` )?backend)\b/i.test(sentence));
    assert.ok(warning, `${name} must warn that hosted web_search is unavailable`);
    assert.ok(!/There is no working search tool/.test(text), `${name} still claims search is impossible`);
  }
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}
