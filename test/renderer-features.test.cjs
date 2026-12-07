'use strict';

/*
 * Feature modules (src/renderer/features/*.js) get their dependencies as
 * parameters. A name from app.js used inside a module but not passed in would
 * only fail at runtime (ReferenceError), so check it here; also check every
 * module is loaded before app.js and wired up exactly once.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const R = path.join(__dirname, '..', 'src', 'renderer');
const APP = fs.readFileSync(path.join(R, 'app.js'), 'utf-8');
const HTML = fs.readFileSync(path.join(R, 'index.html'), 'utf-8');
const files = fs.readdirSync(path.join(R, 'features')).filter((f) => f.endsWith('.js'));

let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
};

/** Names declared at the top level of the app.js closure (two-space indent). */
function topLevelNames(src) {
  const out = new Set();
  for (const line of src.split('\n')) {
    let m = /^ {2}(?:async )?function (\w+)/.exec(line) || /^ {2}(?:const|let|var) (\w+)/.exec(line);
    if (m) out.add(m[1]);
    m = /^ {2}const \{([^}]*)\}/.exec(line);
    if (m) for (const part of m[1].split(',')) out.add(part.split(':').pop().trim());
  }
  out.delete('');
  return out;
}

const stripStrings = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/[^\n]*/g, '')
  .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g, "''")
  // Template literals: keep the `${…}` expressions (they are code) but drop the
  // interpolation marker itself — `$` is an app.js helper, not a variable here.
  .replace(/`(?:\\.|[^`\\])*`/g, (t) => t.replace(/[^$]\{|^[^$]*|\}[^`$]*/g, ' '))
  // Nested template literals defeat the pattern above; every remaining `${` is
  // an interpolation marker (never the app.js `$` helper), so neutralise it.
  .replace(/\$\{/g, '{');

const appNames = topLevelNames(APP);

for (const file of files) {
  const src = fs.readFileSync(path.join(R, 'features', file), 'utf-8');
  const factory = /features\.(\w+) = function \(\{([^}]*)\}\)/.exec(src);

  test(`${file}: is a factory with explicit dependencies`, () => {
    assert.ok(factory, 'features.<name> = function ({ deps })');
    assert.doesNotThrow(() => new vm.Script(src, { filename: file }), 'parses');
  });
  if (!factory) continue;
  const [, name, depList] = factory;
  const deps = new Set(depList.split(',').map((d) => d.trim()).filter(Boolean));

  test(`${file}: every app.js name it uses is passed in`, () => {
    const body = stripStrings(src);
    const own = new Set();
    for (const m of body.matchAll(/\b(?:function|const|let|var)\s+(\w+)/g)) own.add(m[1]);
    const missing = [...appNames].filter((n) => !deps.has(n) && !own.has(n) && new RegExp(`(?<![\\w.$])${n.replace('$', '\\$')}(?![\\w$])(?!\\s*:(?!:))`).test(body)); // `icon: 'x'` is a key, not a use
    assert.deepStrictEqual(missing, [], `used but not passed in: ${missing.join(', ')}`);
  });

  test(`${file}: loaded before app.js and wired once`, () => {
    const at = HTML.indexOf(`src="features/${file}"`);
    assert.ok(at >= 0, 'script tag in index.html');
    assert.ok(at < HTML.indexOf('src="app.js"'), 'before app.js');
    assert.strictEqual(APP.split(`window.Features.${name}(`).length - 1, 1);
  });
}

console.log(`\n${files.length * 3 - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
