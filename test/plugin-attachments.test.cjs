'use strict';

/*
 * Capability C4 for DSH plugin back-ends (QQ plugins): the attachment store
 * (saveImage / admitPromptContent / imageHostPath), images in llm calls, and
 * the installer recognising a re-exported entry and a repository whose main
 * part is a separate bridge program.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-attach-'));
process.env.CODEX_AGENT_HOME = HOME;

const caps = require('../src/main/plugin-capabilities.cjs');
const { toMessages, sizeOf } = require('../src/main/plugin-llm.cjs');
const I = require('../src/main/plugin-installer.cjs');

let failed = 0;
let passed = 0;
const pending = [];
const test = (name, fn) => pending.push([name, fn]);

// 1×1 PNG
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('toMessages: images on user messages become image_url parts; sizes are counted apart from text', () => {
  const msgs = toMessages({
    system: 'look',
    messages: [{ role: 'user', content: [{ type: 'text', text: '这是什么' }, { type: 'image', mediaType: 'image/png', data: PNG }] }, { role: 'assistant', content: [{ type: 'image', data: PNG }, { type: 'text', text: '一只猫' }] }]
  });
  assert.deepStrictEqual(msgs[1], { role: 'user', content: [{ type: 'text', text: '这是什么' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } }] });
  assert.deepStrictEqual(msgs[2], { role: 'assistant', content: '一只猫' }, 'images only on user turns');
  const size = sizeOf(msgs);
  assert.strictEqual(size.chars, 'look'.length + '这是什么'.length + '一只猫'.length);
  assert.ok(size.image > 60 && size.image < 80, String(size.image));
});

test('installer: an entry that only re-exports the plugin is a back-end', () => {
  const files = new Map([
    ['package.json', Buffer.from(JSON.stringify({ name: '@x/qqbot', version: '1.0.0', main: './entry.js', exports: { '.': { types: './dist/index.d.ts', import: './entry.js' } }, dsh: { bundle: { patch: './cordis.patch.yml' } } }))],
    ['entry.js', Buffer.from(`export * from './dist/index.js'`)],
    ['dist/index.js', Buffer.from(`export const inject = ['tools', 'attachments']\nexport function apply(ctx) {}`)]
  ]);
  const info = I.analyze(files);
  assert.strictEqual(info.hostEntry, 'entry.js');
  assert.strictEqual(info.compat.level, 'full');
});

test('installer: a bridge program run on its own is named, not installed in place of the plugin', async () => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-bridge-repo-'));
  const put = (rel, body) => { fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true }); fs.writeFileSync(path.join(src, rel), body); };
  put('package.json', JSON.stringify({ name: 'qq-bridge', scripts: { start: 'node src/bridge.js' } }));
  put('src/bridge.js', `fetch('http://127.0.0.1:3000/rpc')`);
  put('plugins/qq-agent-presets/package.json', JSON.stringify({ name: 'qq-agent-presets', dsh: {} }));
  const inst = new I.PluginInstaller({ confirm: async () => { throw new Error('must not ask'); } });
  const res = await inst.run(['plugin', 'add', src], os.homedir());
  assert.strictEqual(res.code, 1);
  assert.match(res.output, /主体「qq-bridge」是一个需要单独运行的程序（node src\/bridge\.js）/);
  assert.match(res.output, /没有保存任何文件/);
  // With a real plugin beside it, the plugin installs and the bridge is mentioned.
  put('plugins/qq-thinking/package.json', JSON.stringify({ name: 'qq-thinking', main: 'index.js', dsh: {} }));
  put('plugins/qq-thinking/index.js', `export const inject = ['systemPrompt']\nexport function apply(ctx) {}`);
  fs.rmSync(path.join(src, 'plugins/qq-agent-presets'), { recursive: true });
  let seen = null;
  const inst2 = new I.PluginInstaller({ confirm: async (info) => { seen = info; return false; } });
  await inst2.run(['plugin', 'add', src], os.homedir());
  assert.strictEqual(seen.name, 'qq-thinking');
  assert.ok(seen.warnings.some((w) => /「qq-bridge」是需要单独运行的程序/.test(w)), seen.warnings.join('\n'));
});

test('capability table: attachments are provided', () => {
  assert.ok(caps.isReady('attachments'));
  assert.deepStrictEqual(caps.describe(['attachments']), ['图片附件']);
});

// ---- runner -------------------------------------------------------------------------------

const RUNNER = path.join(__dirname, '..', 'src', 'plugin-host', 'runner.mjs');

test('runner: a QQ plugin saves a photo, admits prompt content, gets its path, and sends it to the model', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-attach-plugin-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-attach-data-'));
  fs.writeFileSync(path.join(dir, 'index.mjs'), `
    export const inject = ['attachments', 'llm']
    export async function apply(ctx) {
      const att = ctx.get('attachments')
      const ref = await att.saveImage({ data: Buffer.from('${PNG}', 'base64'), mediaType: 'image/png', name: 'qq.png' })
      const [text, block] = await att.admitPromptContent([{ type: 'text', text: '看图' }, { type: 'image', data: '${PNG}', mediaType: 'image/png', name: 'x' }])
      const p = att.imageHostPath(block.attachment)
      const bad = att.imageHostPath({ attachmentId: '../../etc/passwd' })
      let out = ''
      for await (const c of ctx.llm.stream({ messages: [{ role: 'user', content: [text, block] }] })) if (c.type === 'text-delta') out += c.text
      ctx.logger.info('done ' + JSON.stringify({ ref, hasData: 'data' in block, inFolder: p.startsWith(process.env.COCODE_PLUGIN_DATA), bad: bad === undefined, out, bytes: (await att.read(ref)).length }))
    }`);
  const child = spawn(process.execPath, [RUNNER], {
    env: { ...process.env, COCODE_PLUGIN_DIR: dir, COCODE_PLUGIN_ENTRY: 'index.mjs', COCODE_PLUGIN_DATA: data },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const write = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  const msgs = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      msgs.push(m);
      if (m.t === 'call' && m.cap === 'llm') {
        const img = m.args[0].messages[0].content[1];
        write({ t: 'result', id: m.id, ok: true, value: { text: img.type === 'image' && img.data === PNG && !img.attachment ? 'saw it' : `wrong ${JSON.stringify(img).slice(0, 80)}` } });
      } else if (m.t === 'call') write({ t: 'result', id: m.id, ok: true, value: true });
    }
  });
  try {
    write({ t: 'init', name: 'qq', config: {}, services: caps.readyServices(), known: caps.knownServices() });
    const t0 = Date.now();
    while (!msgs.some((m) => m.t === 'log' && /^done /.test(m.msg)) && Date.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 30));
    const done = msgs.find((m) => m.t === 'log' && /^done /.test(m.msg));
    assert.ok(done, JSON.stringify(msgs).slice(0, 1200));
    const r = JSON.parse(done.msg.slice(5));
    assert.match(r.ref.attachmentId, /^att_[a-f0-9]{24}$/);
    assert.deepStrictEqual({ ...r.ref, attachmentId: 'x' }, { attachmentId: 'x', kind: 'image', mediaType: 'image/png', size: 70, name: 'qq.png' });
    assert.strictEqual(r.hasData, false, 'the admitted block carries no bytes');
    assert.strictEqual(r.inFolder, true);
    assert.strictEqual(r.bad, true, 'ids are checked, no paths');
    assert.strictEqual(r.out, 'saw it');
    assert.strictEqual(r.bytes, 70);
    assert.strictEqual(fs.readdirSync(path.join(data, '.attachments')).length, 2);
  } finally {
    write({ t: 'stop' });
    setTimeout(() => child.kill(), 1000).unref();
  }
});

test('runner: prompt variables fill {{name}} in sections, not in interpolate:false ones; unknown names stay', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-vars-plugin-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-vars-data-'));
  fs.writeFileSync(path.join(dir, 'index.mjs'), `
    export const inject = ['systemPrompt']
    export function apply(ctx) {
      ctx.effect(() => ctx.systemPrompt.variable('aurabot_persona', (c) => '小鲸鱼（' + c.model + '）'))
      ctx.systemPrompt.variable('mood', 'happy')
      ctx.systemPrompt.section({ name: 'a', order: 1, text: '你是 {{aurabot_persona}}，心情 {{ mood }}，{{unknown}} 不动' })
      ctx.systemPrompt.section({ name: 'b', order: 2, interpolate: false, text: '记忆原文：{{mood}}' })
    }`);
  const child = spawn(process.execPath, [RUNNER], {
    env: { ...process.env, COCODE_PLUGIN_DIR: dir, COCODE_PLUGIN_ENTRY: 'index.mjs', COCODE_PLUGIN_DATA: data },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const write = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  const msgs = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      msgs.push(m);
      if (m.t === 'call') write({ t: 'result', id: m.id, ok: true, value: true });
      if (m.t === 'ready') write({ t: 'invoke', id: 9, cap: 'prompt', method: 'render', args: [{ model: 'deepseek-v4' }] });
    }
  });
  try {
    write({ t: 'init', name: 'v', config: {}, services: caps.readyServices(), known: caps.knownServices() });
    const t0 = Date.now();
    while (!msgs.some((m) => m.t === 'invoked') && Date.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 30));
    const r = msgs.find((m) => m.t === 'invoked');
    assert.ok(r && r.ok, JSON.stringify(msgs).slice(0, 800));
    assert.deepStrictEqual(r.value.map((e) => e.text), ['你是 小鲸鱼（deepseek-v4），心情 happy，{{unknown}} 不动', '记忆原文：{{mood}}']);
    assert.ok(!msgs.some((m) => m.t === 'log' && m.level === 'error'), JSON.stringify(msgs.filter((m) => m.t === 'log')));
  } finally {
    write({ t: 'stop' });
    setTimeout(() => child.kill(), 1000).unref();
  }
});

(async () => {
  for (const [name, fn] of pending) {
    try {
      await fn();
      passed++;
      console.log(`  ok   ${name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${name}\n       ${err.stack.split('\n').slice(0, 4).join('\n       ')}`);
    }
  }
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
