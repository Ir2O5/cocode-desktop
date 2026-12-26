'use strict';

// Build-time only. Do not load user settings, memories or credentials, and never
// include matched content in diagnostics.
const fs = process.versions.electron ? require('original-fs') : require('fs');
const path = require('path');
const os = require('os');
const net = require('net');

const PRIVATE_GLOBS = [
  '!**/.DS_Store', '!**/.git/**', '!**/__pycache__/**', '!**/*.bak*',
  '!**/.env', '!**/.env.*', '!**/*.log', '!**/*.key', '!**/*.p12', '!**/*.pfx',
  '!**/auth.json', '!**/account.json', '!**/credentials.json',
  '!**/sticky_store.json', '!**/cache_ledger.json', '!**/model_catalog.json',
  '!**/MEMORY.md', '!**/MEMORY.local.md', '!**/sessions/**'
];
// 'web_user' is Emscripten's placeholder home inside pdf.js's worker, not a person.
// 'shared' is macOS's system-wide /Users/Shared directory, which cannot be a login name.
const genericUsers = new Set(['name', 'me', 'user', 'username', 'yourname', 'example', 'you', 'root', 'runner', 'build', 'web_user', 'shared', '你的名字', '用户名']);

function glob(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      i++;
      if (pattern[i + 1] === '/') { i++; out += '(?:.*/)?'; }
      else out += '.*';
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

function selected(name, patterns = ['**/*']) {
  const positive = patterns.filter((p) => !p.startsWith('!'));
  return (!positive.length || positive.some((p) => glob(p).test(name)))
    && !patterns.filter((p) => p.startsWith('!')).some((p) => glob(p.slice(1)).test(name));
}

function privateName(name) {
  return !selected(name, ['**/*', ...PRIVATE_GLOBS]);
}

function publicAddress(ip) {
  if (net.isIP(ip) !== 4) return false;
  if (/^(?:127\.|0\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/.test(ip)) return false;
  return ip !== '255.255.255.255';
}

function privateTerms(root) {
  const values = [];
  const home = os.homedir();
  const username = path.basename(home);
  if (username.length >= 4 && !genericUsers.has(username.toLowerCase())) values.push(username, home);
  // Project-specific server addresses are private build inputs, not shipped data.
  // Only read this project's collaboration file, never the user's live profile.
  try {
    const text = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    for (const ip of text.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) || []) if (publicAddress(ip)) values.push(ip);
  } catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (process.env.COCODE_RELEASE_PRIVATE_TERMS) {
    const extra = JSON.parse(process.env.COCODE_RELEASE_PRIVATE_TERMS);
    if (!Array.isArray(extra) || extra.some((v) => typeof v !== 'string' || v.length < 4)) {
      throw new Error('COCODE_RELEASE_PRIVATE_TERMS must be a JSON string array (minimum length 4)');
    }
    values.push(...extra);
  }
  return [...new Set(values)];
}

function scanBytes(name, bytes, terms, own = true) {
  const findings = [];
  const location = terms.reduce((value, term) => value.split(term).join('[private]'), name);
  const add = (rule, offset = 0) => findings.push({
    file: location, rule, line: bytes.subarray(0, offset).toString('latin1').split('\n').length
  });
  if (privateName(name)) add('private-runtime-file');
  if (/(?:^|\/)vendor\/voice-runtime\//.test(name)) add('bundled-voice-runtime');
  const text = bytes.toString('latin1');
  for (const term of terms) {
    for (const encoding of ['utf8', 'utf16le']) {
      const at = bytes.indexOf(Buffer.from(term, encoding));
      if (at >= 0) { add('private-build-identifier', at); break; }
    }
  }
  const keys = own
    ? /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]{64,}|\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{24,}|AKIA[A-Z0-9]{16})\b/g
    : /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]{64,}/g;
  for (const m of text.matchAll(keys)) add('credential-material', m.index);
  // Brand marks are SVG path data: long runs of coordinates such as
  // `15.1.27.22` look like IPv4 literals to the scanner below, and nothing in
  // an icon file can carry a build credential or a home path. Keep the private
  // key / API key checks for them, skip the text patterns.
  const iconAsset = /(?:^|\/)src\/renderer\/assets\/models\/[^/]+\.svg$/.test(name);
  // Chromium's license bundle embeds version strings such as `4.1.1.4` that the
  // IPv4 heuristic reads as public addresses. Vendor notices are third-party
  // text, not our configuration: skip the path/address heuristics for them but
  // keep the credential checks below.
  const vendorNotice = /(?:^|\/)(?:LICENSES?\.(?:chromium|electron)(?:\.html)?|THIRD_PARTY_NOTICES[^/]*)$/i.test(name);
  if (own && !iconAsset && !bytes.subarray(0, 4096).includes(0)) {
    const pathText = bytes.toString('utf8');
    if (!vendorNotice) {
      for (const m of pathText.matchAll(/(?<![\w./-])(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)([^/\\\s"'`<>),;]+)/g)) {
        if (!genericUsers.has(m[1].toLowerCase())) add('personal-home-path', Buffer.byteLength(pathText.slice(0, m.index), 'utf8'));
      }
      for (const m of text.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)) {
        if (publicAddress(m[0])) add('server-ip-literal', m.index);
      }
    }
    for (const m of text.matchAll(/\b(?:https?|socks5h?|postgres(?:ql)?|mysql|redis):\/\/[^/\s:@]+:[^/\s@]+@/g)) {
      add('credential-in-url', m.index);
    }
    for (const m of text.matchAll(/\b(?:api[_-]?key|password|passwd|secret|access[_-]?token|auth[_-]?token)\b['"]?\s*[:=]\s*(['"])([^'"\r\n]{4,})\1/gi)) {
      const value = m[2];
      if (!/^(?:test|example|dummy|mock|your|changeme|xxx|not[-_ ]?a|fake|API Key)/i.test(value)
        && !['text', 'password', 'apiKey', 'api_key'].includes(value)
        && !/^[A-Z][A-Z0-9_]+$/.test(value)) add('credential-literal', m.index);
    }
  }
  return findings;
}

function scanFile(file, name, terms, own) {
  const fd = fs.openSync(file, 'r');
  const findings = new Map();
  const chunk = Buffer.alloc(1024 * 1024);
  let carry = Buffer.alloc(0);
  let baseLine = 0;
  let binary = false;
  try {
    let n;
    while ((n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      const bytes = Buffer.concat([carry, chunk.subarray(0, n)]);
      if (!baseLine && !carry.length) binary = bytes.subarray(0, 4096).includes(0);
      for (const f of scanBytes(name, bytes, terms, own && !binary)) {
        f.line += baseLine;
        // A rule/file pair is enough to block the build; keep diagnostics bounded.
        if (!findings.has(f.rule)) findings.set(f.rule, f);
      }
      const keep = Math.min(4096, bytes.length);
      baseLine += bytes.subarray(0, bytes.length - keep).toString('latin1').split('\n').length - 1;
      carry = Buffer.from(bytes.subarray(bytes.length - keep));
    }
    if (!fs.fstatSync(fd).size && privateName(name)) findings.set('private-runtime-file', { file: name, rule: 'private-runtime-file', line: 1 });
  } finally { fs.closeSync(fd); }
  return [...findings.values()];
}

function walk(root, visit, prefix = '') {
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    const rel = prefix + e.name;
    const file = path.join(root, e.name);
    if (e.isDirectory()) walk(file, visit, rel + '/');
    else if (e.isFile()) visit(file, rel);
    else if (e.isSymbolicLink()) {
      // Dependency executables commonly use relative internal links. Absolute or
      // escaping links in our resources must not disclose a developer path.
      const target = fs.readlinkSync(file);
      if (path.isAbsolute(target) || (!rel.includes('node_modules/') && target.split(/[\\/]/).includes('..'))) {
        visit(file, rel, true);
      }
    }
  }
}

function auditSource(root, target = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const terms = privateTerms(root);
  const findings = [];
  let files = 0;
  const check = (file, name, link) => {
    files++;
    if (link) findings.push({ file: name, rule: 'external-resource-link', line: 1 });
    else findings.push(...scanFile(file, name, terms, !name.includes('node_modules/')));
  };
  // The package manifest deliberately includes only src and package.json.
  // Refuse new source roots until they have been added to this audit boundary.
  for (const pattern of pkg.build.files) {
    if (!pattern.startsWith('!') && !['src/**/*', 'package.json'].includes(pattern)) {
      findings.push({ file: 'package.json', rule: 'unaudited-source-root', line: 1 });
    }
  }
  check(path.join(root, 'package.json'), 'package.json');
  walk(path.join(root, 'src'), (file, name, link) => {
    if (selected(`src/${name}`, pkg.build.files)) check(file, `src/${name}`, link);
  });
  for (const entry of pkg.build.extraResources || []) {
    if (typeof entry !== 'object' || !entry.from || !entry.to) throw new Error('Unsupported extraResources entry');
    const from = entry.from.replace('${os}', target.os || '*').replace('${arch}', target.arch || '*');
    const dirs = from.includes('*')
      ? fs.readdirSync(path.join(root, from.split('/')[0])).filter((n) => glob(from).test(from.split('/')[0] + '/' + n)).map((n) => from.split('/')[0] + '/' + n)
      : [from];
    for (const dir of dirs) {
      const base = path.join(root, dir);
      if (!fs.existsSync(base)) throw new Error('Missing release resource directory');
      // extraResources may name a single file (build/icon.png); walking it as a
      // directory failed the source audit before every release.
      if (fs.statSync(base).isFile()) {
        const name = path.basename(dir);
        if (selected(name, entry.filter)) check(base, `${entry.to}/${name}`, false);
        continue;
      }
      walk(base, (file, name, link) => {
        if (selected(name, entry.filter)) check(file, `${entry.to}/${name}`, link);
      });
    }
  }
  return { files, findings };
}

function scanAsar(file, terms) {
  const raw = fs.readFileSync(file);
  if (raw.length < 16 || raw.readUInt32LE(0) !== 4) throw new Error('Invalid release ASAR');
  const header = JSON.parse(raw.subarray(16, 16 + raw.readUInt32LE(12)).toString('utf8'));
  const base = 8 + raw.readUInt32LE(4);
  const findings = [];
  let files = 0;
  function visit(node, prefix = '') {
    for (const [name, entry] of Object.entries(node.files || {})) {
      const rel = prefix + name;
      if (entry.files) visit(entry, rel + '/');
      else if (entry.link) {
        if (path.isAbsolute(entry.link) || entry.link.split('/').includes('..')) findings.push({ file: `app.asar/${rel}`, rule: 'external-resource-link', line: 1 });
      } else if (!entry.unpacked) {
        const start = base + Number(entry.offset);
        if (!Number.isSafeInteger(start) || start < base || start + entry.size > raw.length) throw new Error('Invalid release ASAR offset');
        files++;
        findings.push(...scanBytes(`app.asar/${rel}`, raw.subarray(start, start + entry.size), terms, !rel.includes('node_modules/')));
      }
    }
  }
  visit(header);
  return { files, findings };
}

function auditResources(root, resources) {
  const terms = privateTerms(root);
  const result = { files: 0, findings: [] };
  if (!fs.existsSync(path.join(resources, 'app.asar'))) throw new Error('Release app.asar is missing');
  walk(resources, (file, name, link) => {
    if (link) result.findings.push({ file: name, rule: 'external-resource-link', line: 1 });
    else if (name === 'app.asar') {
      const archive = scanAsar(file, terms);
      result.files += archive.files;
      result.findings.push(...archive.findings);
    } else {
      result.files++;
      result.findings.push(...scanFile(file, name, terms, !name.includes('node_modules/')));
    }
  });
  return result;
}

function enforce(result) {
  if (result.findings.length) {
    const locations = result.findings.slice(0, 20).map((f) => `${f.file}:${f.line} [${f.rule}]`).join('\n');
    throw new Error(`Release privacy check blocked (${result.findings.length} findings):\n${locations}`);
  }
  console.log(`[release-privacy] passed: ${result.files} distributed files checked`);
}

module.exports = { PRIVATE_GLOBS, scanBytes, selected, auditSource, auditResources, enforce };

if (require.main === module) {
  try {
    const root = path.resolve(__dirname, '../..');
    const resources = process.argv[2];
    enforce(resources ? auditResources(root, path.resolve(resources)) : auditSource(root));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
