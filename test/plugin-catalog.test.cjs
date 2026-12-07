'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-catalog-'));
process.env.CODEX_AGENT_HOME = home;
const catalog = require('../src/main/plugin-catalog.cjs');

test('catalog discovers capability plugins without claiming runtime compatibility', async (t) => {
  const repo = (name, stars = 10) => ({
    name, full_name: `test/${name}`, html_url: `https://github.com/test/${name}`,
    topics: ['dsh-plugin'], default_branch: 'main', stargazers_count: stars,
    owner: { login: 'test' }
  });
  const repos = [
    ...Array.from({ length: 20 }, (_, i) => repo(`pet-${i}`, 1000 - i)),
    ...Array.from({ length: 15 }, (_, i) => repo(`memory-framework-${i}`, 5000 - i)),
    ...['dsh-fish-memory', 'whale-persona', 'dsh-im', 'dsh-fish', 'dsh-tools', 'unclassified', 'not-plugin', 'no-manifest'].map((n) => repo(n))
  ];
  let searches = [];
  let manifestRequests = 0;
  const fetch = async (url) => {
    if (url.startsWith('https://api.github.com/')) {
      searches.push(new URL(url).searchParams.get('q'));
      return { ok: true, json: async () => ({ items: repos }) };
    }
    manifestRequests++;
    const name = url.split('/')[4];
    if (name === 'no-manifest') return { ok: false, status: 404 };
    return { ok: true, json: async () => name === 'not-plugin' || name.startsWith('memory-framework-') ? { name } : { name, dsh: {}, main: 'index.js' } };
  };
  try {
    await t.test('old visual-only cache is refreshed; categories are balanced and deduplicated', async () => {
      fs.writeFileSync(catalog.CACHE, JSON.stringify({ items: [], fetchedAt: Date.now() }));
      const data = await catalog.catalog({ fetch });
      assert.equal(searches.length, 6);
      assert.ok(searches.some((q) => q === 'topic:dsh-plugin'));
      assert.ok(searches.some((q) => q.includes('memory')));
      assert.ok(searches.some((q) => q.includes('telegram')));
      assert.ok(searches.every((q) => (q.match(/ OR /g) || []).length <= 5));
      assert.equal(data.items.filter((p) => p.category === 'pet').length, 8);
      for (const cat of ['memory', 'social', 'assistant', 'tools', 'other']) assert.ok(data.items.some((p) => p.category === cat), cat);
      assert.equal(new Set(data.items.map((p) => p.id)).size, data.items.length);
      assert.ok(!data.items.some((p) => ['not-plugin', 'no-manifest'].includes(p.name)));
      assert.ok(data.items.some((p) => p.name === 'dsh-fish-memory'), 'high-star non-plugins must not crowd out memory plugins');
      assert.ok(data.items.every((p) => p.compat.kind === 'dsh' && !p.compat.level));
      assert.ok(manifestRequests <= 80, 'bounded manifest requests including subdirectory probes');
    });
    await t.test('current cache avoids network calls', async () => {
      const data = await catalog.catalog({ fetch: () => { throw new Error('must use cache'); } });
      assert.equal(data.version, 2);
      assert.ok(!data.stale);
    });
    await t.test('rate limits retain cached results and report staleness', async () => {
      const data = await catalog.catalog({ refresh: true, fetch: async () => ({ status: 429 }) });
      assert.equal(data.stale, true);
      assert.ok(data.items.length > 0);
      assert.match(data.error, /访问次数/);
    });
    await t.test('force refresh reruns discovery', async () => {
      searches = [];
      await catalog.catalog({ refresh: true, fetch });
      assert.equal(searches.length, 6);
    });
    await t.test('upstream failures do not replace the cache with an empty list', async () => {
      const data = await catalog.catalog({ refresh: true, fetch: async () => ({ ok: false, status: 503 }) });
      assert.equal(data.stale, true);
      assert.ok(data.items.length > 0);
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
