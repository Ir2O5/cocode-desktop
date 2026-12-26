'use strict';

/*
 * OCR command.
 *
 * The feature exists because the agent has vision but no OCR: given a screenshot
 * with small text it sees the layout, misses the words, and then burns turns
 * looking for PIL or tesseract. Those turns cost 45 shell commands and 365k
 * tokens in one measured run. `ocr` replaces that loop with one call.
 *
 * Three backends, all using what the OS already ships, because CoCode runs on
 * macOS, Windows and Linux and the app must not need a 50 MB tesseract bundle.
 *
 * Run: node test/ocr.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { isReleaseCheckout } = require('./artifact-policy.cjs');

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(ROOT, 'tools');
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

process.stdout.write('\nocr: files in place\n');

test('dispatcher and both wrappers exist', () => {
  for (const rel of ['lib/ocr.cjs', 'bin/ocr', 'bin/ocr.cmd']) {
    assert.ok(fs.existsSync(path.join(TOOLS, rel)), `${rel} missing`);
  }
  const mode = fs.statSync(path.join(TOOLS, 'bin/ocr')).mode;
  assert.ok(mode & 0o111, 'sh wrapper must be executable');
});

test('every platform has a backend source and dispatcher path', () => {
  assert.ok(fs.existsSync(path.join(TOOLS, 'src/ocr-macos.swift')), 'macOS source missing');
  assert.ok(fs.existsSync(path.join(TOOLS, 'src/office-pdf-windows.cs')), 'Windows backend source missing');
  // Linux intentionally has none: it shells out to tesseract.
  const dispatcher = fs.readFileSync(path.join(TOOLS, 'lib/ocr.cjs'), 'utf-8');
  assert.ok(/tesseract/.test(dispatcher), 'Linux path must reference tesseract');
  assert.ok(/office-pdf-windows\.exe/.test(dispatcher), 'Windows path must use the native helper');
});

if (!isReleaseCheckout()) {
  process.stdout.write('  skip shipped OCR binaries (public snapshots do not contain build products; release checks require them)\n');
} else {
  test('shipped OCR binaries exist for every platform and both macOS architectures', () => {
    // Rebuilding needs swiftc, which a stock Mac does not have. If these are
    // missing in a release checkout the feature is broken for every user.
    assert.ok(fs.existsSync(path.join(TOOLS, 'bin/office-pdf-windows.exe')), 'Windows backend missing');
    for (const name of ['ocr-macos', 'ocr-macos-x64']) {
      const p = path.join(TOOLS, 'bin', name);
      assert.ok(fs.existsSync(p), `${name} missing — see tools/README.md to rebuild`);
      assert.ok(fs.statSync(p).size > 20000, `${name} looks truncated`);
    }
  });
}

process.stdout.write('\nocr: dispatcher behaviour\n');

test('unknown option exits 2 and prints usage', () => {
  const res = spawnSync(process.execPath, [path.join(TOOLS, 'lib/ocr.cjs'), '--nope'], { encoding: 'utf8' });
  assert.strictEqual(res.status, 2);
  assert.ok(/usage/.test(res.stderr), 'should print usage');
});

test('missing file fails with a clear message, not a stack trace', () => {
  const res = spawnSync(process.execPath, [path.join(TOOLS, 'lib/ocr.cjs'), '/nope/none.png'], { encoding: 'utf8' });
  assert.notStrictEqual(res.status, 0);
  assert.ok(/no such file/.test(res.stderr), `unexpected stderr: ${res.stderr}`);
  assert.ok(!/\bat Object\./.test(res.stderr), 'must not leak a stack trace');
});

test('no argument prints usage', () => {
  const res = spawnSync(process.execPath, [path.join(TOOLS, 'lib/ocr.cjs')], { encoding: 'utf8' });
  assert.strictEqual(res.status, 2);
  assert.ok(/usage/.test(res.stderr));
});

test('Windows dispatcher inherits stdio and preserves image name, JSON and language arguments', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-ocr-dispatch-'));
  try {
    const file = path.join(dir, '测试 image.png');
    const mock = path.join(dir, 'windows.cjs');
    fs.writeFileSync(file, '');
    fs.writeFileSync(mock, `
Object.defineProperty(process, 'platform', { value: 'win32' });
const fs = require('node:fs');
const realExists = fs.existsSync;
fs.existsSync = (p) => String(p).endsWith('office-pdf-windows.exe') || realExists(p);
require('node:child_process').spawnSync = (bin, args, options) => {
  const assert = require('node:assert/strict');
  assert.match(bin, /office-pdf-windows\\.exe$/);
  assert.equal(options.stdio, 'inherit');
  assert.equal(args[0], ${JSON.stringify(file)});
  console.log(JSON.stringify(args.slice(1)));
  return { status: 0 };
};\n`);
    function run(args) {
      const res = spawnSync(process.execPath, ['--require', mock, path.join(TOOLS, 'lib/ocr.cjs'), file, ...args], {
        encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      });
      assert.strictEqual(res.status, 0, res.stderr);
      return JSON.parse(res.stdout);
    }
    assert.deepStrictEqual(run([]), ['image-text']);
    assert.deepStrictEqual(run(['--json', '--lang', 'zh-Hans,en-US']), ['image-json', 'zh-Hans,en-US']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dispatch fails closed when the platform backend is missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocode-ocr-missing-'));
  const image = path.join(dir, 'image.png');
  fs.writeFileSync(image, '');
  const run = (name, source) => {
    const mock = path.join(dir, `${name}.cjs`);
    fs.writeFileSync(mock, source);
    return spawnSync(process.execPath, ['--require', mock, path.join(TOOLS, 'lib/ocr.cjs'), image], {
      encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    });
  };
  try {
    const darwin = run('darwin', `Object.defineProperty(process, 'platform', { value: 'darwin' });
      const fs = require('node:fs'); const real = fs.existsSync;
      fs.existsSync = (p) => !String(p).includes('ocr-macos') && real(p);`);
    assert.notStrictEqual(darwin.status, 0);
    assert.match(darwin.stderr, /missing ocr-macos(?:-x64)?;/);

    const win = run('win32', `Object.defineProperty(process, 'platform', { value: 'win32' });
      const fs = require('node:fs'); const real = fs.existsSync;
      fs.existsSync = (p) => !String(p).endsWith('office-pdf-windows.exe') && real(p);`);
    assert.notStrictEqual(win.status, 0);
    assert.match(win.stderr, /missing office-pdf-windows\.exe;/);

    const linux = run('linux', `Object.defineProperty(process, 'platform', { value: 'linux' });
      require('node:child_process').spawnSync = () => ({ status: 1, stdout: '', stderr: '' });`);
    assert.notStrictEqual(linux.status, 0);
    assert.match(linux.stderr, /no OCR engine on this system/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

process.stdout.write('\nocr: macOS backend (this machine only)\n');

if (process.platform === 'darwin' && isReleaseCheckout()) {
  const png = path.join(os.tmpdir(), 'cocode-ocr-test.png');
  // A 200x60 white PNG with no text: the point is that the binary runs, decodes
  // and exits cleanly. Asserting on recognised words would make the test depend
  // on which language packs the CI machine happens to have.
  const zlib = require('zlib');
  (function makePng() {
    const w = 200;
    const h = 60;
    const chunk = (tag, data) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length);
      const body = Buffer.concat([Buffer.from(tag, 'ascii'), data]);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(zlib.crc32(body) >>> 0);
      return Buffer.concat([len, body, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const rows = Buffer.alloc((w * 3 + 1) * h, 0xff);
    for (let y = 0; y < h; y++) rows[y * (w * 3 + 1)] = 0;
    const out = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', zlib.deflateSync(rows)),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    fs.writeFileSync(png, out);
  })();

  test('binary decodes an image and exits 0', () => {
    const bin = path.join(TOOLS, 'bin', process.arch === 'x64' ? 'ocr-macos-x64' : 'ocr-macos');
    const res = spawnSync(bin, [png], { encoding: 'utf8' });
    // No text in the image: exit 0 with empty stdout and a stderr note.
    assert.strictEqual(res.status, 0, `exit ${res.status}: ${res.stderr}`);
  });

  test('--json on an empty image returns []', () => {
    const bin = path.join(TOOLS, 'bin', process.arch === 'x64' ? 'ocr-macos-x64' : 'ocr-macos');
    const res = spawnSync(bin, [png, '--json'], { encoding: 'utf8' });
    assert.strictEqual(res.status, 0, `exit ${res.status}: ${res.stderr}`);
    assert.deepStrictEqual(JSON.parse(res.stdout.trim() || '[]'), []);
  });

  test('a corrupt file fails without crashing the shell', () => {
    const bad = path.join(os.tmpdir(), 'cocode-ocr-bad.png');
    fs.writeFileSync(bad, 'not a png');
    const bin = path.join(TOOLS, 'bin', process.arch === 'x64' ? 'ocr-macos-x64' : 'ocr-macos');
    const res = spawnSync(bin, [bad], { encoding: 'utf8' });
    assert.notStrictEqual(res.status, 0);
    assert.ok(/cannot decode/.test(res.stderr), `unexpected stderr: ${res.stderr}`);
  });

  fs.rmSync(png, { force: true });
} else if (!isReleaseCheckout()) {
  process.stdout.write('  skip macOS backend runtime tests (public snapshots have no prebuilt OCR binaries; release checks run them)\n');
} else {
  process.stdout.write('  skip macOS backend tests (not on darwin)\n');
}

process.stdout.write('\nocr: wiring\n');

test('tools/bin is on the agent PATH', () => {
  const engine = fs.readFileSync(path.join(ROOT, 'src/main/engine.cjs'), 'utf-8');
  assert.ok(/resourceDir\(this\.app, 'tools'\), 'bin'/.test(engine));
});

test('the whole tools directory is packaged', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
  assert.ok(pkg.build.extraResources.some((r) => r.from === 'tools'));
});

test('the prompt tells the model to use ocr, not PIL', () => {
  const text = fs.readFileSync(path.join(ROOT, 'src/main/prompts/agent-instructions.md'), 'utf-8');
  assert.ok(/`ocr`/.test(text), 'prompt must mention the ocr command');
  assert.ok(/Do not try to install or call PIL/.test(text), 'prompt must forbid the PIL route');
});

test('tools/README.md documents the rebuild step', () => {
  const readme = fs.readFileSync(path.join(TOOLS, 'README.md'), 'utf-8');
  assert.ok(/swiftc -O -target arm64-apple-macos11/.test(readme), 'arm64 build command missing');
  assert.ok(/x86_64-apple-macos11/.test(readme), 'x64 build command missing');
  assert.ok(/build-office-pdf-windows\.ps1/.test(readme), 'Windows build command missing');
});

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n\n`);
if (failures.length) {
  for (const f of failures) process.stdout.write(`${f.name}\n${f.err.stack}\n\n`);
  process.exit(1);
}
