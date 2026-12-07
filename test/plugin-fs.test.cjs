'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const RUNNER = path.resolve(__dirname, '../src/plugin-host/runner.mjs');

/** Start the runner on `source` and collect protocol messages until `until`. */
function runPlugin(source, { until, ms = 8000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-fs-plugin-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-fs-data-'));
  fs.writeFileSync(path.join(dir, 'index.mjs'), source);
  fs.symlinkSync('/etc/hosts', path.join(data, 'escape'));
  const child = spawn(process.execPath, [RUNNER], {
    env: { ...process.env, COCODE_PLUGIN_DIR: dir, COCODE_PLUGIN_ENTRY: 'index.mjs', COCODE_PLUGIN_DATA: data },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const msgs = [];
  const write = (m) => child.stdin.writable && child.stdin.write(JSON.stringify(m) + '\n');
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout; got ${JSON.stringify(msgs)}`)); }, ms);
    const finish = () => { clearTimeout(timer); write({ t: 'stop' }); resolve(msgs); };
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        msgs.push(m);
        if (until(m, msgs)) finish();
      }
    });
    child.on('exit', () => { clearTimeout(timer); resolve(msgs); });
    write({ t: 'init', name: 'fs-fixture', config: {}, services: ['fs', 'logger'], known: ['fs'] });
  });
}

test('fs: text files stay inside the plugin data folder', { timeout: 15000 }, async () => {
  const msgs = await runPlugin(`
    export const inject = ['fs']
    export function apply(ctx) {
      const out = {}
      ;(async () => {
        const target = await ctx.fs.resolve('.selfloom/memories/MEMORY.md')
        out.display = target.displayPath
        out.missing = (await ctx.fs.stat(target)) === undefined
        const created = await ctx.fs.writeText(target, 'hello\\n')
        out.create = created.operation
        out.text = await ctx.fs.readText(target)
        const updated = await ctx.fs.writeText(target, 'bye\\n')
        out.update = updated.operation
        out.before = updated.before
        out.stat = (await ctx.fs.stat(target)).type
        const list = await ctx.fs.listDir(await ctx.fs.resolve('.selfloom/memories'))
        out.list = list.map((e) => [e.name, e.type])
        const escape = await ctx.fs.resolve('../outside.txt').then(() => '', (e) => e.code)
        out.escape = escape
        const absolute = await ctx.fs.resolve('/etc/hosts').then(() => '', (e) => e.code)
        out.absolute = absolute
        const link = await ctx.fs.resolve('escape')
          .then((t) => ctx.fs.readText(t))
          .then((text) => (text.includes('localhost') ? 'read' : 'unexpected'), (e) => e.code)
        out.link = link
        const guard = await ctx.fs.writeText(target, 'x', { kind: 'createIfAbsent' }).then(() => '', (e) => e.code)
        out.guard = guard
        out.bytes = Array.from(await ctx.fs.readBytes(target))
        await ctx.fs.deleteFile(target)
        out.gone = (await ctx.fs.stat(target)) === undefined
        ctx.logger.info('FS-RESULT ' + JSON.stringify(out))
      })()
    }`, { until: (_m, all) => all.some((m) => m.t === 'log' && String(m.msg).startsWith('FS-RESULT ')) });
  assert.ok(msgs.some((m) => m.t === 'ready'));
  const line = msgs.find((m) => m.t === 'log' && String(m.msg).startsWith('FS-RESULT '));
  const r = JSON.parse(line.msg.slice('FS-RESULT '.length));
  assert.equal(r.display, '.selfloom/memories/MEMORY.md');
  assert.equal(r.missing, true);
  assert.equal(r.create, 'create');
  assert.equal(r.text, 'hello\n');
  assert.equal(r.update, 'update');
  assert.equal(r.before, 'hello\n');
  assert.equal(r.stat, 'file');
  assert.deepEqual(r.list, [['MEMORY.md', 'file']]);
  assert.equal(r.escape, 'FS_SANDBOX_DENIED');
  assert.equal(r.absolute, 'FS_SANDBOX_DENIED');
  assert.equal(r.link, 'FS_SANDBOX_DENIED');
  assert.equal(r.guard, 'FS_NOT_OBSERVED');
  assert.deepEqual(r.bytes, Array.from(Buffer.from('bye\n')));
  assert.equal(r.gone, true);
});
