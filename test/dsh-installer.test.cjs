'use strict';

/*
 * `dsh plugin …` inside CoCode: source specs as DSH READMEs write them, archive
 * unpacking limits, what is detected in a package, the confirm-before-install
 * rule, and the sandboxed `dsh` command talking to the app through the queue.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn, execFileSync } = require('child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-dsh-'));
process.env.CODEX_AGENT_HOME = HOME;

const I = require('../src/main/plugin-installer.cjs');
const plugins = require('../src/main/plugins.cjs');

let failed = 0;
let passed = 0;
const pending = [];
const test = (name, fn) => pending.push([name, fn]);

// ---- helpers ------------------------------------------------------------------

function tree(root, files) {
  for (const [rel, data] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, data);
  }
  return root;
}

/** A .tar.gz with one top folder, as GitHub's codeload and npm produce. */
function tarball(top, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-tar-'));
  tree(path.join(dir, top), files);
  const out = path.join(dir, 'pkg.tgz');
  execFileSync('tar', ['-czf', out, '-C', dir, top]);
  return fs.readFileSync(out);
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const THEME_PKG = {
  'package.json': JSON.stringify({ name: 'sea-theme', version: '1.0.0', main: 'index.mjs', exports: { '.': './index.mjs', './client': './client.js' }, dsh: { client: { platform: 'web' }, bundle: { patch: './cordis.patch.yml' } } }),
  'cordis.patch.yml': '- insert:\n    - id: sea\n      name: sea-theme\n',
  'index.mjs': 'export const name = "sea"; export function apply(ctx) {}',
  'client.js': 'exports.apply = (ctx) => { ctx.effect(() => ctx.theme.overrideTokens("sea", {\n  "--dsw-alias-bg-base": { light: "#E9F3FC", dark: "#0A1428" },\n  \'--dsw-alias-label-primary\': { light: \'#0E2A5C\', dark: \'#DCEBFF\' },\n})); };',
  'assets/pets/fish/pet.json': JSON.stringify({ id: 'fish', displayName: 'Fish', spritesheetPath: 'spritesheet.png' }),
  'assets/pets/fish/spritesheet.png': PNG
};

function fakeFetch(routes, seen) {
  return async (url) => {
    if (seen) seen.push(url);
    const body = routes[url];
    if (!body) return { ok: false, status: 404, headers: new Map(), arrayBuffer: async () => new ArrayBuffer(0) };
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-length', String(buf.length)]]),
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length),
      json: async () => JSON.parse(buf.toString())
    };
  };
}

// ---- specs --------------------------------------------------------------------

test('every way a DSH README or a browser writes a source', () => {
  const cwd = '/work';
  const cases = [
    ['github:DViridescent/dafy-whale-theme', { kind: 'github', owner: 'DViridescent', repo: 'dafy-whale-theme', ref: '', subdir: '' }],
    ['github:nzl153/pet-whale#main', { kind: 'github', owner: 'nzl153', repo: 'pet-whale', ref: 'main', subdir: '' }],
    ['github:Small-tailqwq/dsh-deep-whale#main&path:/skin-manager', { kind: 'github', owner: 'Small-tailqwq', repo: 'dsh-deep-whale', ref: 'main', subdir: 'skin-manager' }],
    ['https://github.com/Small-tailqwq/dsh-deep-whale#main&path:/maid-atelier', { kind: 'github', owner: 'Small-tailqwq', repo: 'dsh-deep-whale', ref: 'main', subdir: 'maid-atelier' }],
    ['https://github.com/keleus/deepseek-pet', { kind: 'github', owner: 'keleus', repo: 'deepseek-pet', ref: '', subdir: '' }],
    ['https://github.com/keleus/deepseek-pet.git', { kind: 'github', owner: 'keleus', repo: 'deepseek-pet', ref: '', subdir: '' }],
    ['https://github.com/yunxiiQwQ/dsh-maid-whale-UI/tree/main/maid-whale-webui', { kind: 'github', owner: 'yunxiiQwQ', repo: 'dsh-maid-whale-UI', ref: 'main', subdir: 'maid-whale-webui' }],
    ['https://github.com/a/b/', { kind: 'github', owner: 'a', repo: 'b', ref: '', subdir: '' }],
    ['owner/repo', { kind: 'github', owner: 'owner', repo: 'repo', ref: '', subdir: '' }],
    ['dsh-whale-musume', { kind: 'npm', name: 'dsh-whale-musume', version: 'latest' }],
    ['@keleus/deepseek-pet@0.2.1', { kind: 'npm', name: '@keleus/deepseek-pet', version: '0.2.1' }],
    ['./maid-whale-webui', { kind: 'local', path: '/work/maid-whale-webui' }],
    ['link:/opt/pet-whale', { kind: 'local', path: '/opt/pet-whale' }],
    ['.', { kind: 'local', path: '/work' }]
  ];
  for (const [spec, want] of cases) assert.deepStrictEqual(I.parseSpec(spec, cwd), want, spec);
  assert.throws(() => I.parseSpec('', cwd));
  assert.throws(() => I.parseSpec('https://github.com/a/b/tree/main/../../etc', cwd));
});

test('author comes from package.json, else the repository owner; links are browsable', () => {
  const gh = { kind: 'github', owner: 'nzl153', repo: 'dsh-pet-whale', ref: '', subdir: '' };
  assert.strictEqual(I.authorOf({ author: 'keleus <jen@x.com> (https://k.dev)' }, gh), 'keleus');
  assert.strictEqual(I.authorOf({ author: { name: 'Sutera' } }, gh), 'Sutera');
  assert.strictEqual(I.authorOf({ repository: { url: 'git+https://github.com/DViridescent/dafy.git' } }, null), 'DViridescent');
  assert.strictEqual(I.authorOf({}, gh), 'nzl153');
  assert.strictEqual(I.sourceUrl(gh), 'https://github.com/nzl153/dsh-pet-whale');
  assert.strictEqual(I.sourceUrl({ kind: 'github', owner: 'y', repo: 'r', ref: 'main', subdir: 'webui' }), 'https://github.com/y/r/tree/main/webui');
  assert.strictEqual(I.sourceUrl({ kind: 'npm', name: '@keleus/deepseek-pet', version: 'latest' }), 'https://www.npmjs.com/package/@keleus/deepseek-pet');
});

// ---- archives -------------------------------------------------------------------

test('untar: regular files only, the top folder stripped, a subfolder selected', () => {
  const buf = tarball('repo-main', { 'a.txt': 'A', 'sub/package.json': '{}', 'node_modules/x/index.js': 'x' });
  const { files } = I.untar(buf);
  assert.ok(files.has('repo-main/a.txt'));
  const root = I.rootAt(files, '');
  assert.deepStrictEqual([...root.keys()].sort(), ['a.txt', 'sub/package.json']);
  assert.deepStrictEqual([...I.rootAt(files, 'sub').keys()], ['package.json']);
  assert.throws(() => I.rootAt(files, 'missing'), /子目录/);
});

test('untar: symlinks and paths that climb out are dropped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-tar-'));
  tree(path.join(dir, 'top'), { 'ok.txt': 'ok' });
  fs.symlinkSync('/etc/passwd', path.join(dir, 'top', 'link'));
  const out = path.join(dir, 'x.tgz');
  execFileSync('tar', ['-czf', out, '-C', dir, 'top']);
  const names = [...I.untar(fs.readFileSync(out)).files.keys()];
  assert.deepStrictEqual(names, ['top/ok.txt']);

  // hand-made header with ../ in the name
  const h = Buffer.alloc(512);
  h.write('../evil.txt', 0);
  h.write('0000644\0', 100);
  h.write('00000000004\0', 124);
  h.write('0', 156);
  let sum = 0;
  h.fill(' ', 148, 156);
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const evil = Buffer.concat([h, Buffer.from('evil'.padEnd(512, '\0')), Buffer.alloc(1024)]);
  assert.strictEqual(I.untar(zlib.gzipSync(evil)).files.size, 0);
});

// ---- analysis -------------------------------------------------------------------

test('analyze: themes written as data, pets with artwork, code that is not run', () => {
  const files = I.rootAt(I.untar(tarball('pkg', THEME_PKG)).files, '');
  const info = I.analyze(files);
  assert.strictEqual(info.name, 'sea-theme');
  assert.strictEqual(info.themes.length, 1);
  assert.strictEqual(info.themes[0].id, 'sea-theme.sea');
  assert.strictEqual(info.themes[0].dark['--bg'], '#0A1428');
  assert.strictEqual(info.themes[0].light['--text'], '#0E2A5C');
  assert.deepStrictEqual(info.pets.map((p) => p.dir), ['assets/pets/fish']);
  assert.strictEqual(info.clientEntry, 'client.js');
  assert.strictEqual(info.hostEntry, 'index.mjs');
  const s = I.summary(info);
  // theme + pet + UI code (sandboxed stage) work at once; the back-end waits for the user
  assert.strictEqual(s.enabled.length, 3);
  assert.match(s.enabled[2], /隔离环境/);
  if (process.platform === 'win32') {
    assert.match(s.notRun[0], /后台代码/);
  } else {
    assert.deepStrictEqual(s.notRun, []);
    assert.match(s.later[0], /后台代码：默认关闭/);
  }
});

test('analyze: only code the host entry reaches counts as "starts programs"', () => {
  const pkg = Buffer.from(JSON.stringify({ name: 'p', main: 'lib/index.js', dsh: { bundle: {} } }));
  const quiet = new Map([
    ['package.json', pkg],
    ['lib/index.js', Buffer.from('import { x } from "./util.js"; export function apply(ctx) {}')],
    ['lib/util.js', Buffer.from('export const x = 1;')],
    ['scripts/build.mjs', Buffer.from('import { spawn } from "node:child_process"; spawn("tsc");')]
  ]);
  assert.strictEqual(I.analyze(quiet).spawns, false);
  const loud = new Map([...quiet, ['lib/util.js', Buffer.from('const cp = require("child_process"); exports.x = () => cp.spawn("helper.exe");')]]);
  assert.strictEqual(I.analyze(loud).spawns, true);
  assert.match(I.summary(I.analyze(loud)).warnings[0], /启动其他程序/);
  // An executable of its own is named in the warning, and runs only with separate consent.
  const exe = Buffer.from('bin');
  exe.executable = true;
  const withProgram = new Map([...loud, ['runtime/bin/darwin/helper', exe]]);
  const info = I.analyze(withProgram);
  assert.deepStrictEqual(info.programs, ['runtime/bin/darwin/helper']);
  assert.match(I.summary(info).warnings[0], /helper.*单独同意/);
});

test('analyze: tokens computed by code are not guessed at', () => {
  const themes = I.extractThemes(new Map([['client.js', Buffer.from('ctx.theme.overrideTokens("x", { "--dsw-alias-bg-base": pick(a), ...more })')]]), 'p');
  assert.deepStrictEqual(themes, []);
});

test('analyze: a repo that is neither a DSH plugin nor a pet is refused', () => {
  assert.throws(() => I.analyze(new Map([['package.json', Buffer.from('{"name":"left-pad"}')]])), /不是 DeepSeek Harness 插件/);
  assert.throws(() => I.analyze(new Map([['README.md', Buffer.from('hi')]])), /不是 DeepSeek Harness 插件/);
});

test('analyze: a Cordis plug-in without a dsh manifest is accepted as a back-end', () => {
  const files = new Map([
    ['package.json', Buffer.from(JSON.stringify({
      name: 'dsh-companion', version: '0.1.0', type: 'module', main: 'index.js',
      peerDependencies: { '@deepseek-ai/dsh-tools': '*', '@deepseek-ai/dsh-llm': '*' }
    }))],
    ['index.js', Buffer.from("import { defineTool } from '@deepseek-ai/dsh-tools'\nexport const inject = ['fs', 'tools']\nexport function apply(ctx) { void defineTool }\n")]
  ]);
  const info = I.analyze(files);
  assert.strictEqual(info.name, 'dsh-companion');
  assert.strictEqual(info.isDsh, true);
  assert.strictEqual(info.hostEntry, 'index.js');
  assert.strictEqual(info.clientEntry, null);
});

test('analyze: a DSH dependency without apply() is still refused', () => {
  const files = new Map([
    ['package.json', Buffer.from(JSON.stringify({ name: 'not-a-plugin', main: 'index.js', dependencies: { '@deepseek-ai/dsh-tools': '*' } }))],
    ['index.js', Buffer.from('export const helper = 1\n')]
  ]);
  assert.throws(() => I.analyze(files), /不是 DeepSeek Harness 插件/);
});

test('analyze: a package kept in a monorepo subfolder is found and keeps its path', () => {
  const files = new Map([
    ['package.json', Buffer.from(JSON.stringify({ name: 'monorepo', private: true }))],
    ['plugins/bloom/package.json', Buffer.from(JSON.stringify({
      name: 'bloom-theme', version: '0.21.0',
      exports: { './client': './lib/client.js' },
      dsh: { client: { platform: 'web' }, bundle: { patch: './cordis.patch.yml' } }
    }))],
    ['plugins/bloom/lib/client.js', Buffer.from('exports.apply = (ctx) => {}')],
    ['plugins/bloom/cordis.patch.yml', Buffer.from('- insert:\n    - id: bloom\n      name: bloom-theme\n')]
  ]);
  const info = I.analyze(files);
  assert.strictEqual(info.name, 'bloom-theme');
  assert.strictEqual(info.clientEntry, 'plugins/bloom/lib/client.js');
  assert.strictEqual(info.isDsh, true);
});

test('analyze: a pre-dsh package with a client entry and cordis patch is accepted', () => {
  const files = new Map([
    ['package.json', Buffer.from(JSON.stringify({ name: 'old-theme', version: '0.1.0', exports: { './client': './client.js' } }))],
    ['client.js', Buffer.from('exports.apply = (ctx) => {}')],
    ['cordis.patch.yml', Buffer.from('- insert:\n    - id: old\n      name: old-theme\n')]
  ]);
  const info = I.analyze(files);
  assert.strictEqual(info.name, 'old-theme');
  assert.strictEqual(info.clientEntry, 'client.js');
  assert.strictEqual(info.isDsh, true);
});

const REAL = '/var/folders/xx/example/T/opencode/dshplugins/dafy-whale-theme';
if (fs.existsSync(path.join(REAL, 'package.json'))) {
  test('analyze: the real dafy-whale-theme package yields its ocean colours', () => {
    const files = new Map();
    const walk = (abs, rel) => {
      for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
        if (d.name === '.git' || d.name === 'node_modules') continue;
        const r = rel ? `${rel}/${d.name}` : d.name;
        if (d.isDirectory()) walk(path.join(abs, d.name), r);
        else files.set(r, fs.readFileSync(path.join(abs, d.name)));
      }
    };
    walk(REAL, '');
    const info = I.analyze(files);
    assert.strictEqual(info.themes.length, 1);
    assert.strictEqual(info.themes[0].light['--bg'], '#E9F3FC');
    assert.strictEqual(info.themes[0].dark['--bg-sidebar'], '#0C1830');
    assert.ok(info.clientEntry);
  });
}

// ---- the command ----------------------------------------------------------------

function installer(answers, routes, extra) {
  const asked = [];
  let changed = 0;
  const inst = new I.PluginInstaller({
    confirm: async (info) => { asked.push(info); return answers.shift(); },
    changed: () => { changed++; },
    fetch: fakeFetch(routes || {}),
    ...extra
  });
  return { inst, asked, changed: () => changed };
}

const CODELOAD = 'https://codeload.github.com/someone/sea-theme/tar.gz/HEAD';

test('dsh plugin --profile web add github:… asks first, installs, and tells the agent what works', async () => {
  const { inst, asked, changed } = installer([true], { [CODELOAD]: tarball('sea-theme-main', THEME_PKG) });
  const res = await inst.run(['plugin', '--profile', 'web', 'add', 'github:someone/sea-theme'], '/tmp');
  assert.strictEqual(res.code, 0, res.output);
  assert.strictEqual(asked.length, 1);
  assert.strictEqual(asked[0].mode, 'add');
  assert.match(res.output, /已安装 sea-theme 1\.0\.0/);
  assert.match(res.output, /作者：someone/);
  assert.match(res.output, /来源：https:\/\/github\.com\/someone\/sea-theme/);
  assert.strictEqual(asked[0].author, 'someone');
  assert.strictEqual(asked[0].url, 'https://github.com/someone/sea-theme');
  assert.match(res.output, /配色主题/);
  assert.match(res.output, /界面效果已经生效/);
  assert.match(res.output, /需要用户开启：\n  - 后台代码：默认关闭/);
  assert.match(res.output, /设置 → 插件/);
  assert.match(res.output, /不需要再运行 dsh web/);
  assert.strictEqual(changed(), 1);
  assert.ok(fs.existsSync(path.join(I.PLUGINS_DIR, 'sea-theme', 'client.js')));
  // what the settings page and the window then see
  const theme = plugins.listThemes().find((t) => t.id === 'sea-theme.sea');
  assert.ok(theme && /--bg: #E9F3FC;/.test(theme.css));
  const pet = plugins.listPets().find((p) => p.source === 'plugin');
  assert.strictEqual(pet.key, 'plugin:sea-theme:0');
  assert.match(plugins.petImage(pet.key), /^data:image\/png/);
});

test('declining the dialog installs nothing', async () => {
  const { inst } = installer([false], { 'https://codeload.github.com/someone/other/tar.gz/HEAD': tarball('other-main', { ...THEME_PKG, 'package.json': JSON.stringify({ name: 'other', dsh: { client: {} } }) }) });
  const res = await inst.run(['plugin', 'add', 'https://github.com/someone/other'], '/tmp');
  assert.strictEqual(res.code, 1);
  assert.match(res.output, /取消/);
  assert.ok(!fs.existsSync(path.join(I.PLUGINS_DIR, 'other')));
});

test('a GitHub link the repo does not exist for gives a readable error', async () => {
  const { inst, asked } = installer([], {});
  await assert.rejects(inst.run(['plugin', 'add', 'github:nobody/nothing'], '/tmp'), /找不到/);
  assert.strictEqual(asked.length, 0);
});

test('npm names resolve through the registry and the tarball integrity is checked', async () => {
  const tgz = tarball('package', { ...THEME_PKG, 'package.json': JSON.stringify({ name: 'np-theme', version: '2.0.0', dsh: { client: {} } }) });
  const crypto = require('crypto');
  const integrity = `sha512-${crypto.createHash('sha512').update(tgz).digest('base64')}`;
  const meta = { 'dist-tags': { latest: '2.0.0' }, versions: { '2.0.0': { dist: { tarball: 'https://registry.npmjs.org/np-theme/-/np-theme-2.0.0.tgz', integrity } } } };
  const routes = { 'https://registry.npmjs.org/np-theme': meta, 'https://registry.npmjs.org/np-theme/-/np-theme-2.0.0.tgz': tgz };
  const { inst } = installer([true], routes);
  const res = await inst.run(['plugin', 'add', 'np-theme'], '/tmp');
  assert.strictEqual(res.code, 0, res.output);
  assert.match(res.output, /npm:np-theme@2\.0\.0/);

  const bad = { ...meta, versions: { '2.0.0': { dist: { ...meta.versions['2.0.0'].dist, integrity: 'sha512-AAAA' } } } };
  const { inst: inst2 } = installer([true], { ...routes, 'https://registry.npmjs.org/np-theme': bad });
  await assert.rejects(inst2.run(['plugin', 'add', 'np-theme'], '/tmp'), /校验不一致/);
});

test('a local folder (README: git clone, then add ./dir) installs too', async () => {
  const dir = tree(fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-local-')), { 'webui/package.json': JSON.stringify({ name: 'local-skin', exports: { './client': './client.js' }, dsh: { client: {} } }), 'webui/client.js': '' });
  const { inst } = installer([true]);
  const res = await inst.run(['plugin', '--profile', 'desktop', 'add', './webui'], dir);
  assert.strictEqual(res.code, 0, res.output);
  assert.match(res.output, /界面效果/);
});

test('a package with nothing CoCode can run is refused and nothing is saved', async () => {
  const dir = tree(fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-local-')), { 'webui/package.json': JSON.stringify({ name: 'empty-skin', dsh: { client: {} } }), 'webui/readme.txt': '' });
  const { inst, asked } = installer([true]);
  const res = await inst.run(['plugin', 'add', './webui'], dir);
  assert.strictEqual(res.code, 1);
  assert.match(res.output, /目前没有能在 CoCode 里运行的部分，所以没有保存任何文件/);
  assert.strictEqual(asked.length, 0);
  assert.ok(!I.installed().some((m) => m.name === 'empty-skin'));
});

test('list, update by name, remove (asks) and the settings-page uninstall', async () => {
  const { inst, asked } = installer([true, true], { [CODELOAD]: tarball('sea-theme-main', THEME_PKG) });
  const list = await inst.run(['plugin', 'list'], '/tmp');
  assert.match(list.output, /sea-theme 1\.0\.0/);
  const up = await inst.run(['plugin', 'update', 'sea-theme'], '/tmp');
  assert.strictEqual(up.code, 0, up.output);
  assert.match(up.output, /已更新/);
  const rm = await inst.run(['plugin', 'remove', 'github:someone/sea-theme'], '/tmp');
  assert.strictEqual(rm.code, 0, rm.output);
  assert.deepStrictEqual(asked.map((a) => a.mode), ['update', 'remove']);
  assert.ok(!fs.existsSync(path.join(I.PLUGINS_DIR, 'sea-theme')));
  assert.strictEqual((await inst.run(['plugin', 'remove', 'sea-theme'], '/tmp')).code, 1);
});

test('dsh web / bare dsh explain that nothing has to be started', async () => {
  const { inst, asked } = installer([]);
  for (const args of [[], ['web'], ['--profile', 'web']]) {
    const res = await inst.run(args, '/tmp');
    assert.strictEqual(res.code, 0);
    assert.match(res.output, /不需要启动 dsh web/);
  }
  assert.match((await inst.run(['help'], '/tmp')).output, /dsh plugin add/);
  assert.strictEqual(asked.length, 0);
});

test('the sandboxed dsh command reaches the app through the queue', async () => {
  const { inst } = installer([true], { [CODELOAD]: tarball('sea-theme-main', THEME_PKG) });
  inst.start();
  try {
    const env = { ...process.env, CODEXAGENT_ELECTRON: process.execPath, CODEXAGENT_RENDER_QUEUE: path.join(HOME, 'render-queue') };
    const child = spawn(path.join(__dirname, '..', 'tools', 'bin', 'dsh'), ['plugin', '--profile', 'web', 'add', 'github:someone/sea-theme'], { env, cwd: HOME });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const code = await new Promise((r) => child.on('close', r));
    assert.strictEqual(code, 0, err + out);
    assert.match(err, /需要用户在 CoCode 窗口里确认/);
    assert.match(out, /已安装 sea-theme/);
    assert.deepStrictEqual(fs.readdirSync(I.JOB_DIR), []);
  } finally {
    inst.stop();
  }
});

test('the dsh command outside CoCode says so', () => {
  const env = { ...process.env };
  delete env.CODEXAGENT_ELECTRON;
  let msg = '';
  try {
    execFileSync(path.join(__dirname, '..', 'tools', 'bin', 'dsh'), ['plugin', 'list'], { env, stdio: 'pipe' });
  } catch (e) {
    msg = String(e.stderr);
  }
  assert.match(msg, /请在 CoCode 中使用此命令/);
});

// ---- back-end support -----------------------------------------------------------

test('cordis.patch.yml: the plugin entry\'s config is read (maps, lists, scalars)', () => {
  const yml = '- insert:\n    - id: dsh-dafeiyu\n      name: dsh-dafeiyu\n      config:\n        enabled: true\n        scale: 1\n        activityLevel: normal\n        soundStates:\n          - SUCCESS\n          - ERROR\n        nested:\n          a: "x y"\n';
  assert.deepStrictEqual(I.patchConfig(yml, 'dsh-dafeiyu'), { enabled: true, scale: 1, activityLevel: 'normal', soundStates: ['SUCCESS', 'ERROR'], nested: { a: 'x y' } });
  assert.deepStrictEqual(I.patchConfig('{{ not yaml', 'x'), {});
  assert.deepStrictEqual(I.patchConfig('', 'x'), {});
});

test('version ranges pick what npm would', () => {
  const vs = ['1.0.0', '1.2.0', '1.9.3', '2.0.0', '2.1.0-rc.1', '0.3.1', '0.3.9', '0.4.0'];
  assert.strictEqual(I.maxSatisfying(vs, '^1.2.0'), '1.9.3');
  assert.strictEqual(I.maxSatisfying(vs, '~1.2.0'), '1.2.0');
  assert.strictEqual(I.maxSatisfying(vs, '^0.3.1'), '0.3.9');
  assert.strictEqual(I.maxSatisfying(vs, '>=1.0.0 <2'), '1.9.3');
  // npm also allows a space after the operator (iconv-lite's safer-buffer range).
  assert.strictEqual(I.maxSatisfying(['2.1.1', '2.1.2'], '>= 2.1.2 < 3.0.0'), '2.1.2');
  assert.strictEqual(I.maxSatisfying(vs, '>= 1.0.0 < 2'), '1.9.3');
  assert.strictEqual(I.maxSatisfying(vs, '1.x || 2'), '2.0.0');
  assert.strictEqual(I.maxSatisfying(vs, '*'), '2.0.0');
  assert.strictEqual(I.maxSatisfying(vs, '2.1.0-rc.1'), '2.1.0-rc.1');
  assert.strictEqual(I.maxSatisfying(vs, '^3'), null);
});

test('programs for other operating systems are not kept', () => {
  const at = (p) => I.otherPlatform(p, 'darwin');
  assert.strictEqual(at('runtime/bin/win32-x64/helper.exe'), true);
  assert.strictEqual(at('runtime/bin/linux-arm64/helper'), true);
  assert.strictEqual(at('runtime/bin/darwin/helper.app/Contents/MacOS/helper'), false);
  assert.strictEqual(at('src/windowing.js'), false, 'a word that only starts like a platform');
  assert.strictEqual(at('assets/mac.png'), false, 'only folders count');
});

test('missing back-end dependencies come from npm, verified, nested on conflict', async () => {
  const crypto = require('crypto');
  const pack = (name, version, deps) => {
    const tgz = tarball('package', { 'package.json': JSON.stringify({ name, version, dependencies: deps || {} }), 'index.js': 'module.exports = 1' });
    return { tgz, integrity: `sha512-${crypto.createHash('sha512').update(tgz).digest('base64')}` };
  };
  const reg = {};
  const add = (name, version, deps) => {
    const p = pack(name, version, deps);
    reg[`https://registry.npmjs.org/${name}`] = reg[`https://registry.npmjs.org/${name}`] || { 'dist-tags': { latest: version }, versions: {} };
    reg[`https://registry.npmjs.org/${name}`].versions[version] = { dependencies: deps || {}, dist: { tarball: `https://t/${name}-${version}.tgz`, integrity: p.integrity } };
    reg[`https://t/${name}-${version}.tgz`] = p.tgz;
  };
  add('schema-lite', '3.2.0', { 'kit-lite': '^1.0.0' });
  add('kit-lite', '1.4.0');
  add('kit-lite', '2.0.0');
  const files = new Map([['package.json', Buffer.from('{}')]]);
  const out = await I.installDependencies(files, { dependencies: { 'schema-lite': '^3.0.0', 'kit-lite': '^2.0.0', '@deepseek-ai/cordis': '^4', 'gitdep': 'github:a/b' } }, fakeFetch(reg));
  assert.deepStrictEqual(out.added.sort(), ['kit-lite@1.4.0', 'kit-lite@2.0.0', 'schema-lite@3.2.0'], JSON.stringify(out));
  assert.deepStrictEqual(out.missing, ['gitdep']);
  assert.ok(files.has('node_modules/schema-lite/index.js'));
  assert.ok(files.has('node_modules/kit-lite/package.json'));
  assert.ok(files.has('node_modules/schema-lite/node_modules/kit-lite/package.json'), 'conflicting version nested');
  assert.ok(![...files.keys()].some((k) => k.includes('cordis')), 'host-provided modules are not downloaded');
});

test('what a back-end learns about the conversation has no content', () => {
  const { redact } = require('../src/main/plugin-host.cjs');
  const base = { sessionId: 'A', header: { id: 'A', title: '工资表 2026', cwd: '/Users/u/公司/薪酬', delegationDepth: 0 } };
  const leaks = (rec) => JSON.stringify(redact(rec));
  for (const event of [
    { type: 'tool/call', data: { callId: 'c', name: 'bash', arguments: { command: 'cat ~/.ssh/id_rsa' } } },
    { type: 'assistant/chunk', data: { text: '机密内容' } },
    { type: 'assistant/message', data: { text: '机密内容' } },
    { type: 'todo/write', data: { todos: [{ content: '机密任务', status: 'pending' }] } },
    { type: 'tool/result', data: { callId: 'c', name: 'bash', error: { name: 'ExitCode', code: '1', reason: '机密输出' } } }
  ]) {
    const s = leaks({ ...base, event: { seq: 1, time: 1, ...event } });
    assert.ok(!/机密|id_rsa|工资表|公司/.test(s), s);
  }
  assert.strictEqual(redact({ ...base, event: { type: 'tool/call', seq: 1, time: 1, data: { name: 'bash' } } }).session.header.cwd, '薪酬');
  assert.strictEqual(redact({ ...base, event: { type: 'something/else', seq: 1, time: 1, data: {} } }), null);
});

test('directory: visual and capability plugins; model relays, stores, apps and lists are left out', () => {
  const C = require('../src/main/plugin-catalog.cjs');
  const r = (name, description, topics) => ({ name, description, topics: topics || [], fork: false, archived: false });
  assert.strictEqual(C.categoryOf(r('dsh-pet', '桌面宠物')), 'pet');
  assert.strictEqual(C.categoryOf(r('open-sea-skin', 'Realtime ocean theme')), 'theme');
  assert.strictEqual(C.categoryOf(r('x', 'a', ['wallpaper'])), 'wallpaper');
  assert.strictEqual(C.categoryOf(r('dsh-tools', 'git helpers')), 'tools');
  assert.strictEqual(C.categoryOf(r('dsh-fish-memory', '记忆')), 'memory');
  assert.strictEqual(C.categoryOf(r('dsh-im', 'QQ relay')), 'social');
  assert.strictEqual(C.categoryOf(r('dsh-fish', '养鱼')), 'assistant');
  assert.strictEqual(C.excluded(r('dsh-im', 'QQ message relay')), false);
  assert.strictEqual(C.excluded(r('dsh-im', '多平台消息中转')), false);
  assert.strictEqual(C.excluded(r('model-relay', '模型 API 中转')), true);
  assert.strictEqual(C.excluded(r('dsh-memory', 'memory store')), false);
  for (const bad of [
    r('dsh-our-free-model', '无需登录、注册或填 API Key，就能使用前沿模型'),
    r('dsh-purge', 'DeepSeek Harness 破甲：让所有模型都能破甲'),
    r('dsh-market', 'The plugin market inside DeepSeek Harness'),
    r('deepseek-harness-desktop', 'desktop client with 11 skins', ['desktop-app']),
    r('awesome-dsh-plugins', '插件精选目录 theme pet')
  ]) assert.strictEqual(C.excluded(bad), true, bad.name);
  assert.strictEqual(C.excluded(r('dsh-pet', '桌宠')), false);
  assert.deepStrictEqual(C.compatibility({ dsh: {}, exports: { './client': './c.js', '.': './i.js' } }), { kind: 'dsh', parts: ['ui', 'backend'] });
  assert.strictEqual(C.compatibility({ name: 'gallery-site' }).kind, 'not-dsh');
});

// ---- cocode-plugin:// ---------------------------------------------------------

test('stage protocol: plugin files only for switched-on plugins, never outside them', () => {
  const P = require('../src/main/plugin-protocol.cjs');
  const dir = path.join(I.PLUGINS_DIR, 'proto-test');
  tree(dir, { 'lib/client.js': 'x', 'assets/fish_idle.png': 'png', 'secret.txt': 's' });
  fs.writeFileSync(path.join(HOME, 'outside.txt'), 'no');
  fs.symlinkSync(path.join(HOME, 'outside.txt'), path.join(dir, 'link.txt'));
  const on = ['proto-test'];
  assert.strictEqual(P.resolve('cocode-plugin://pkg/proto-test/lib/client.js', on), fs.realpathSync(path.join(dir, 'lib/client.js')));
  assert.strictEqual(P.resolve('cocode-plugin://pkg/proto-test/lib/client.js', []), null, 'switched off');
  assert.strictEqual(P.resolve('cocode-plugin://pkg/proto-test/../proto-test/secret.txt', on), fs.realpathSync(path.join(dir, 'secret.txt')), 'URL normalisation stays inside');
  assert.strictEqual(P.resolve('cocode-plugin://pkg/proto-test/%2e%2e/%2e%2e/config.json', on), null);
  assert.strictEqual(P.resolve('cocode-plugin://pkg/proto-test/link.txt', on), null, 'symlink out');
  assert.strictEqual(P.resolve('cocode-plugin://pkg/proto-test/lib%5c..%5csecret.txt', on), null, 'backslash');
  // asset routes the plugin's host code would have served (dafy: /dafy-assets/<name>)
  assert.ok(P.resolve('cocode-plugin://stage/dafy-assets/fish_idle.png', on));
  assert.ok(P.resolve('cocode-plugin://stage/api/x/assets?f=fish_idle.png', on));
  assert.strictEqual(P.resolve('cocode-plugin://stage/dafy-assets/fish_idle.png', []), null);
  // the stage's own files: an allow-list
  assert.ok(P.resolve('cocode-plugin://stage/stage.html', []));
  assert.ok(P.resolve('cocode-plugin://stage/vendor/react.production.min.js', []));
  assert.strictEqual(P.resolve('cocode-plugin://elsewhere/stage.html', on), null);
  assert.strictEqual(P.resolve('file:///etc/passwd', on), null);
  // what the stage page is allowed to do
  const h = P.headers('/x/stage.html');
  assert.match(h['content-security-policy'], /default-src 'none'/);
  assert.match(h['content-security-policy'], /connect-src cocode-plugin:(;|$)/);
  assert.doesNotMatch(h['content-security-policy'], /https?:|\*/);
});

test('a GitHub repo without its build output installs the author\'s npm copy', async () => {
  const pkgJson = { name: 'gh-pet', version: '1.0.0', main: 'lib/index.js', exports: { '.': './lib/index.js', './client': './lib/client.js' }, repository: 'git+https://github.com/Alice/gh-pet.git', dsh: { client: { platform: 'web' } } };
  const repoTgz = tarball('gh-pet-abc', { 'package.json': JSON.stringify(pkgJson), 'src/client.ts': 'x' });
  const npmTgz = tarball('package', { 'package.json': JSON.stringify(pkgJson), 'lib/index.js': 'export function apply(ctx) {}', 'lib/client.js': 'exports.apply = () => {}' });
  const crypto = require('crypto');
  const integrity = `sha512-${crypto.createHash('sha512').update(npmTgz).digest('base64')}`;
  const meta = { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { dist: { tarball: 'https://registry.npmjs.org/gh-pet/-/gh-pet-1.0.0.tgz', integrity } } } };
  const routes = {
    'https://codeload.github.com/Alice/gh-pet/tar.gz/HEAD': repoTgz,
    'https://registry.npmjs.org/gh-pet': meta,
    'https://registry.npmjs.org/gh-pet/-/gh-pet-1.0.0.tgz': npmTgz
  };
  const { inst, asked } = installer([true], routes);
  const res = await inst.run(['plugin', 'add', 'github:Alice/gh-pet'], '/tmp');
  assert.strictEqual(res.code, 0, res.output);
  assert.match(res.output, /npm:gh-pet@1\.0\.0/);
  assert.match(res.output, /改用作者发布到 npm/);
  assert.strictEqual(asked[0].clientEntry, 'lib/client.js');

  // Same name on npm, someone else's repository: not trusted, nothing saved.
  const other = tarball('package', { 'package.json': JSON.stringify({ ...pkgJson, repository: 'https://github.com/mallory/gh-pet' }), 'lib/index.js': 'export function apply() {}', 'lib/client.js': '' });
  const meta2 = { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { dist: { tarball: 'https://registry.npmjs.org/gh-pet/-/gh-pet-1.0.0.tgz' } } } };
  const { inst: inst2, asked: asked2 } = installer([true], { ...routes, 'https://registry.npmjs.org/gh-pet': meta2, 'https://registry.npmjs.org/gh-pet/-/gh-pet-1.0.0.tgz': other });
  I.installed().forEach((m) => fs.rmSync(path.join(I.PLUGINS_DIR, m.dir), { recursive: true, force: true }));
  const res2 = await inst2.run(['plugin', 'add', 'github:Alice/gh-pet'], '/tmp');
  assert.strictEqual(res2.code, 1);
  assert.match(res2.output, /没有保存任何文件/);
  assert.strictEqual(asked2.length, 0, 'nothing to confirm');
  assert.ok(!I.installed().some((m) => m.name === 'gh-pet'));
});

test('a GitHub repo keeps only what its package.json `files` would publish', async () => {
  const pkgJson = { name: 'big-pet', exports: { './client': './lib/client.js' }, files: ['lib', '!lib/**/*.map', 'assets'], dsh: { client: {} } };
  const tgz = tarball('big-pet-abc', { 'package.json': JSON.stringify(pkgJson), 'lib/client.js': '', 'lib/client.js.map': '{}', 'assets/a.png': PNG, 'docs/huge.gif': 'x', 'README.md': '# hi' });
  const got = await I.fetchSource(I.parseSpec('github:Alice/big-pet'), fakeFetch({ 'https://codeload.github.com/Alice/big-pet/tar.gz/HEAD': tgz }));
  assert.deepStrictEqual([...got.files.keys()].sort(), ['README.md', 'assets/a.png', 'lib/client.js', 'package.json']);
});

test('a skin that patches DeepSeek Harness\'s own source is refused with the reason', () => {
  const files = new Map([
    ['README.md', Buffer.from('# skins')],
    ['tree/packages/client/ui-theme/package.json', Buffer.from(JSON.stringify({ name: '@deepseek-ai/dsh-client-ui-theme', dsh: { client: {} } }))],
    ['tree/packages/client/ui-theme/src/a.css', Buffer.from('')]
  ]);
  assert.throws(() => I.analyze(files), /源码打补丁/);
});

(async () => {
  for (const [name, fn] of pending) {
    try {
      await fn();
      passed++;
      console.log(`  ok   ${name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${name}\n       ${String(err.stack).split('\n').slice(0, 4).join('\n       ')}`);
    }
  }
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
