'use strict';

/*
 * Release gate for the tree that actually gets packaged.
 *
 * Two failures this must catch:
 *  1. a release-critical file was fixed in one tree but not the other;
 *  2. a module required at startup was silently left out of the public
 *     snapshot (2.3.3 shipped without loose-files.cjs, thread-title.cjs and
 *     turn-log.cjs, so every install exited during startup).
 *
 * The dependency walk starts at src/main.cjs and src/preload.cjs, follows
 * every relative require, and also checks the scripts referenced by
 * src/renderer/index.html. It runs against the public snapshot when this is
 * the private tree, and against itself when run inside the snapshot.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '../..');
const SNAPSHOT = path.join(ROOT, 'CoCode-GitHub');
const PUBLIC = process.env.COCODE_PUBLIC_SNAPSHOT
  || (fs.existsSync(SNAPSHOT) ? SNAPSHOT : ROOT);
const PUBLIC_ROOT = path.resolve(PUBLIC);
const SELF = PUBLIC_ROOT === ROOT;
const FILES = [
  '.oxlintrc.json',
  'scripts/check-sources.cjs',
  'scripts/after-pack.cjs',
  'build/entitlements.mac.plist',
  'scripts/release/notarize-artifacts.cjs',
  'scripts/release/privacy.cjs',
  'src/main/window-dialogs.cjs',
  'test/window-dialogs.test.cjs',
  'src/main/tray-icon.cjs',
  'src/main/tray-menu.cjs',
  'src/shared/voice-language.js',
  'src/shared/voice-range.js'
];
const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const problems = [];

function resolveRequire(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [
    base,
    `${base}.cjs`,
    `${base}.js`,
    `${base}.mjs`,
    path.join(base, 'index.cjs'),
    path.join(base, 'index.js'),
    path.join(base, 'index.mjs')
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch (_) {}
  }
  return null;
}

function walkRequires(root) {
  const seen = new Set();
  const missing = [];
  const queue = [
    path.join(root, 'src/main.cjs'),
    path.join(root, 'src/preload.cjs')
  ];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!fs.existsSync(file)) {
      missing.push(`${path.relative(root, file)} (entry)`);
      continue;
    }
    if (!/\.(cjs|js|mjs)$/.test(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const re = /\brequire\(\s*['"](\.[^'"]+)['"]\s*\)/g;
    let match;
    while ((match = re.exec(text))) {
      const spec = match[1];
      const resolved = resolveRequire(file, spec);
      if (!resolved) missing.push(`${path.relative(root, file)} -> ${spec}`);
      else queue.push(resolved);
    }
  }
  return [...new Set(missing)];
}

function checkRendererScripts(root) {
  const html = path.join(root, 'src/renderer/index.html');
  if (!fs.existsSync(html)) return [`${path.relative(root, html)} (missing)`];
  const text = fs.readFileSync(html, 'utf8');
  const missing = [];
  const re = /<script[^>]+src=["']([^"']+)["']/g;
  let match;
  while ((match = re.exec(text))) {
    const src = match[1].split('?')[0];
    if (/^(?:[a-z]+:)?\/\//i.test(src) || src.startsWith('data:')) continue;
    if (!fs.existsSync(path.join(root, 'src/renderer', src))) missing.push(`index.html -> ${match[1]}`);
  }
  return missing;
}

if (!SELF) {
  for (const rel of FILES) {
    const a = path.join(ROOT, rel);
    const b = path.join(PUBLIC_ROOT, rel);
    if (!fs.existsSync(a)) { problems.push(`private missing ${rel}`); continue; }
    if (!fs.existsSync(b)) { problems.push(`public missing ${rel}`); continue; }
    if (hash(a) !== hash(b)) problems.push(`different ${rel}`);
  }

  try {
    const priv = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const pub = JSON.parse(fs.readFileSync(path.join(PUBLIC_ROOT, 'package.json'), 'utf8'));
    for (const dep of ['electron', 'electron-builder', 'oxlint']) {
      const a = priv.devDependencies?.[dep];
      const b = pub.devDependencies?.[dep];
      if (a !== b) problems.push(`${dep}: private ${a} != public ${b}`);
    }
    const cmp = (a, b) => {
      const x = String(a).split('.').map(Number);
      const y = String(b).split('.').map(Number);
      for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
      return 0;
    };
    // The public snapshot may be ahead while a release is being cut;
    // it must never lag the private tree.
    if (cmp(priv.version, pub.version) > 0) problems.push(`version: private ${priv.version} is ahead of public ${pub.version}`);
    const pm = priv.build?.mac || {};
    const qm = pub.build?.mac || {};
    for (const key of ['hardenedRuntime', 'entitlements', 'entitlementsInherit']) {
      if (JSON.stringify(pm[key]) !== JSON.stringify(qm[key])) problems.push(`build.mac.${key} differs`);
    }
    if (priv.build?.afterAllArtifactBuild !== pub.build?.afterAllArtifactBuild) {
      problems.push('build.afterAllArtifactBuild differs');
    }
  } catch (error) {
    problems.push(`package.json read failed: ${error.message}`);
  }
}

if (!fs.existsSync(PUBLIC_ROOT)) {
  problems.push(`public snapshot missing: ${PUBLIC_ROOT}`);
} else {
  for (const item of walkRequires(PUBLIC_ROOT)) problems.push(`unresolved require: ${item}`);
  for (const item of checkRendererScripts(PUBLIC_ROOT)) problems.push(`missing renderer script: ${item}`);
}

if (problems.length) {
  for (const problem of problems) console.error(`  ${problem}`);
  console.error('release tree is incomplete or out of sync; fix before building');
  process.exit(1);
}
console.log(SELF
  ? 'packaged tree has a complete require graph'
  : 'public snapshot matches private for release-critical files and has a complete require graph');
