'use strict';

// Build-time only: compare actual packed code and exercise it without Electron,
// profile imports or filesystem access from the request guard.
const fs = process.versions.electron ? require('original-fs') : require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const MODULES = ['src/main/account/request-guard.cjs', 'src/main/account/gateway-proxy.cjs'];
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function blocked(message) {
  throw new Error(`Release cache integrity check blocked: ${message}`);
}

function readEntries(file, names) {
  const raw = fs.readFileSync(file);
  if (raw.length < 16 || raw.readUInt32LE(0) !== 4) blocked('invalid ASAR');
  const length = raw.readUInt32LE(12);
  const base = 8 + raw.readUInt32LE(4);
  if (16 + length > base || base > raw.length) blocked('invalid ASAR header');
  const header = JSON.parse(raw.subarray(16, 16 + length).toString('utf8'));
  const entries = new Map();
  for (const name of names) {
    let entry = header;
    for (const part of name.split('/')) entry = entry && entry.files && entry.files[part];
    if (!entry || entry.link || entry.unpacked || entry.files) blocked(`missing packed entry: ${name}`);
    const start = base + Number(entry.offset);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(entry.size)
      || entry.size < 0 || start < base || start + entry.size > raw.length) blocked('invalid ASAR entry');
    entries.set(name, raw.subarray(start, start + entry.size));
  }
  return entries;
}

function checkBehavior(source) {
  const noIO = () => { throw new Error('Filesystem access is disabled in the cache contract'); };
  const modules = {
    crypto, path,
    os: Object.freeze({ tmpdir: () => '/cache-contract' }),
    fs: Object.freeze({ mkdirSync: noIO, existsSync: noIO, writeFileSync: noIO })
  };
  const context = vm.createContext({
    module: { exports: {} }, Buffer,
    require: (name) => {
      if (!Object.hasOwn(modules, name)) throw new Error('Unsupported cache-contract dependency');
      return modules[name];
    }
  }, { codeGeneration: { strings: false, wasm: false } });
  new vm.Script(source.toString('utf8'), { filename: MODULES[0] })
    .runInContext(context, { timeout: 5000 });
  new vm.Script(`
    const guard = module.exports;
    const check = (ok, message) => { if (!ok) throw new Error(message); };
    check(typeof guard.shrinkRequest === 'function', 'missing request guard');
    const count = guard.KEEP_IMAGES;
    const limit = guard.HARD_LIMIT_BYTES;
    check(Number.isInteger(count) && count > 0 && count <= 128, 'invalid legacy image limit');
    check(Number.isInteger(limit) && limit > 0 && limit <= 32 * 1024 * 1024, 'invalid legacy byte limit');
    const models = ['codex/gpt-6-astra', 'deepseek-v4.1-flash', 'gemini-3.8-pro',
      'claude-opus-5-5', 'glm-5.3', 'kimi-k3'];
    const image = 'data:image/png;base64,aW1hZ2U=';
    const make = (n) => Array.from({ length: n }, (_, i) => ({
      role: 'user', content: [{ type: 'text', text: 'shot ' + i },
        { type: 'image_url', image_url: { url: image } }]
    }));
    for (const model of models) {
      for (const field of ['input', 'messages']) {
        const before = { model, [field]: make(count) };
        const after = { model, [field]: make(count + 1) };
        const apply = (body) => JSON.parse(guard.shrinkRequest(
          Buffer.from(JSON.stringify(body)), 'application/json').buffer.toString('utf8'));
        const oldRequest = apply(before);
        const newRequest = apply(after);
        check(JSON.stringify(newRequest[field].slice(0, count)) === JSON.stringify(oldRequest[field]),
          'historical image prefix rewritten: ' + model);
        check(guard.collectImages(newRequest).length === count + 1, 'historical image removed: ' + model);
      }
    }
    const output = 'x'.repeat(limit + 8192);
    for (const field of ['input', 'messages']) {
      const item = field === 'input' ? { type: 'function_call_output', call_id: 'call', output }
        : { role: 'tool', tool_call_id: 'call', content: output };
      const raw = Buffer.from(JSON.stringify({ model: models[0], [field]: [item] }));
      const result = guard.shrinkRequest(raw, 'application/json');
      check(result.buffer.equals(raw), 'historical tool output rewritten');
    }
  `).runInContext(context, { timeout: 5000 });
}

function enforceCacheIntegrity(root, resources) {
  const entries = readEntries(path.join(resources, 'app.asar'), ['package.json', ...MODULES]);
  const sourcePackage = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const packedPackage = JSON.parse(entries.get('package.json').toString('utf8'));
  if (typeof sourcePackage.version !== 'string' || packedPackage.version !== sourcePackage.version) {
    blocked('packed version differs from release source');
  }
  for (const name of MODULES) {
    if (digest(entries.get(name)) !== digest(fs.readFileSync(path.join(root, name)))) {
      blocked(`packed module differs from release source: ${name}`);
    }
  }
  try { checkBehavior(entries.get(MODULES[0])); }
  catch (err) { blocked(err.message); }
  console.log('[release-cache] passed: packed modules match source; historical content preserved');
}

module.exports = { enforceCacheIntegrity, checkBehavior };

if (require.main === module) {
  try {
    if (!process.argv[2]) throw new Error('Usage: node cache-integrity.cjs <resources> [project-root]');
    enforceCacheIntegrity(path.resolve(process.argv[3] || process.cwd()), path.resolve(process.argv[2]));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
