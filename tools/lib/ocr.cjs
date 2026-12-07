#!/usr/bin/env node
'use strict';

/*
 * `ocr <image>` — read text out of an image, on all three platforms.
 *
 * Why: the agent has vision but no OCR. Handed a screenshot with small text it
 * sees the layout and fails on the words, then burns turns hunting for PIL or
 * tesseract (neither ships with the app). One command replaces that loop.
 *
 * Backends, all using what the OS already has:
 *   macOS    Vision framework, prebuilt into tools/bin/ocr-macos{,-x64}
 *   Windows  Windows.Media.Ocr via tools/bin/office-pdf-windows.exe
 *   Linux    tesseract if the user has it; nothing else is small enough to ship
 *
 * Plain text by default. Windows JSON contains text only; macOS also offers
 * confidence and boxes.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const HERE = __dirname;
const BIN = path.join(HERE, '..', 'bin');

function usage() {
  process.stderr.write(
    'usage: ocr <image> [--json] [--lang zh-Hans,en-US] [--min-confidence 0.5]\n' +
      '\n' +
      'Reads text from an image using the system OCR engine.\n' +
      '  --json              JSON lines (Windows/macOS; confidence and boxes on macOS)\n' +
      '  --lang a,b          languages (Windows defaults to the user profile)\n' +
      '  --min-confidence n  drop lines below n (0-1, macOS)\n'
  );
  process.exit(2);
}

function parseArgs(argv) {
  const out = { image: '', json: false, lang: 'zh-Hans,en-US', langExplicit: false, minConfidence: '' };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--lang' || a === '-l') {
      const value = argv[++i];
      if (!value || value.startsWith('-')) usage();
      out.lang = value;
      out.langExplicit = true;
    }
    else if (a === '--min-confidence') out.minConfidence = argv[++i] || '';
    else if (a === '-h' || a === '--help') usage();
    else if (a.startsWith('-')) {
      process.stderr.write(`ocr: unknown option ${a}\n`);
      usage();
    } else rest.push(a);
  }
  out.image = rest.join(' ');
  if (!out.image) usage();
  return out;
}

function run(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', error: res.error };
}

function fail(message, code = 1) {
  process.stderr.write(`ocr: ${message}\n`);
  process.exit(code);
}

function macos(opts) {
  // Two prebuilt slices rather than a universal binary: the build machine may be
  // either architecture, and shipping both costs 240 KB.
  const name = process.arch === 'x64' ? 'ocr-macos-x64' : 'ocr-macos';
  const bin = path.join(BIN, name);
  if (!fs.existsSync(bin)) fail(`missing ${name}; rebuild with the command in tools/README.md`);
  const args = [opts.image];
  if (opts.json) args.push('--json');
  if (opts.lang) args.push('--lang', opts.lang);
  if (opts.minConfidence) args.push('--min-confidence', opts.minConfidence);
  const res = run(bin, args);
  if (res.error) fail(res.error.message);
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.status !== 0) {
    if (res.stderr) process.stderr.write(res.stderr);
    process.exit(res.status || 1);
  }
}

function windows(opts) {
  const bin = path.join(BIN, 'office-pdf-windows.exe');
  if (!fs.existsSync(bin)) fail(`missing ${path.basename(bin)}; rebuild with the command in tools/README.md`);
  const args = [opts.image, opts.json ? 'image-json' : 'image-text'];
  if (opts.langExplicit) args.push(opts.lang);
  // The restricted Windows token permits inherited handles, not new stdio pipes.
  const res = spawnSync(bin, args, { stdio: 'inherit', windowsHide: true, timeout: 30000 });
  if (res.error) fail(res.error.code === 'ETIMEDOUT' ? 'Windows OCR timed out' : res.error.message);
  if (res.status !== 0) process.exit(res.status || 1);
}

function linux(opts) {
  const probe = run('sh', ['-lc', 'command -v tesseract']);
  if (probe.status !== 0 || !probe.stdout.trim()) {
    fail(
      'no OCR engine on this system. Install one:\n' +
        '  Debian/Ubuntu: sudo apt install tesseract-ocr tesseract-ocr-chi-sim\n' +
        '  Fedora:        sudo dnf install tesseract tesseract-langpack-chi_sim\n' +
        '  Arch:          sudo pacman -S tesseract tesseract-data-chi_sim'
    );
  }
  // Map our language tags to tesseract's, which uses ISO 639-2 plus script.
  const map = { 'zh-Hans': 'chi_sim', 'zh-Hant': 'chi_tra', 'en-US': 'eng', 'ja-JP': 'jpn', 'ko-KR': 'kor' };
  const langs = opts.lang.split(',').map((l) => map[l.trim()] || l.trim()).join('+');
  const res = run('tesseract', [opts.image, 'stdout', '-l', langs]);
  if (res.error) fail(res.error.message);
  if (res.status !== 0) {
    if (res.stderr) process.stderr.write(res.stderr);
    fail(`tesseract exited ${res.status}`);
  }
  process.stdout.write(res.stdout);
  if (opts.json) {
    process.stderr.write('ocr: --json is not supported by the tesseract backend; plain text returned\n');
  }
}

const opts = parseArgs(process.argv.slice(2));
if (!fs.existsSync(opts.image)) fail(`no such file: ${opts.image}`);

if (process.platform === 'darwin') macos(opts);
else if (process.platform === 'win32') windows(opts);
else linux(opts);
