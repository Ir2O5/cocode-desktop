'use strict';

const assert = require('assert');
const vm = require('vm');
const { appSource, fnBody } = require('./renderer-source.cjs');

const source = appSource();
const calls = [];
let rejectRecency = false;
const context = vm.createContext({
  api: {
    rpc: async (method, params) => {
      calls.push({ method, params });
      if (rejectRecency && params.sortKey === 'recency_at') throw new Error('unsupported sort key');
      return { data: [] };
    }
  }
});
for (const name of ['threadActivity', 'listThreadsByActivity']) {
  const body = fnBody(source, name);
  assert.ok(body, `${name} is missing`);
  vm.runInContext(`${name === 'listThreadsByActivity' ? 'async ' : ''}${body}\n}`, context);
}

(async () => {
  assert.strictEqual(context.threadActivity({ recencyAt: 100, updatedAt: 900 }), 100);
  assert.strictEqual(context.threadActivity({ recencyAt: null, updatedAt: 900 }), 900);
  assert.strictEqual(context.threadActivity({ recencyAt: 0, updatedAt: 900 }), 900);
  assert.strictEqual(context.threadActivity(null), 0);
  const threads = [
    { id: 'metadata-only', recencyAt: 100, updatedAt: 900 },
    { id: 'active', recencyAt: 500, updatedAt: 600 }
  ];
  threads.sort((a, b) => context.threadActivity(b) - context.threadActivity(a));
  assert.strictEqual(threads[0].id, 'active');

  await context.listThreadsByActivity({ cwd: '/project', limit: 50 });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].params.sortKey, 'recency_at');
  assert.strictEqual(calls[0].params.cwd, '/project');
  rejectRecency = true;
  calls.length = 0;
  await context.listThreadsByActivity({ cwd: '/project', limit: 50 });
  assert.deepStrictEqual(calls.map((x) => x.params.sortKey), ['recency_at', 'updated_at']);
  assert.strictEqual(calls[1].params.limit, 50);
  console.log('sidebar activity timestamps and legacy fallback: passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
