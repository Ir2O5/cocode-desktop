'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { CONFIG_DIR, writeFileAtomic } = require('./paths.cjs');

const ROOT = path.join(CONFIG_DIR, 'cobot');
const SHARED = path.join(ROOT, 'shared', 'CONTACTS.md');
const fileMap = { persona: 'SOUL.md', memory: 'MEMORY.md', guidance: 'RULES.md' };
const limits = { persona: 8000, memory: 24000, guidance: 8000 };
const MEMORY_VERSIONS = 20;
const memorySources = new Set(['initial', 'user', 'bot', 'manager', 'file', 'restore']);
const memoryHistoryLimit = MEMORY_VERSIONS * (12 * limits.memory + 2048);
const validBotId = (id) => typeof id === 'string' && /^[\w-]{1,80}$/.test(id);
const revisionId = (id) => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);

function botHome(id) {
  if (!validBotId(id)) throw new Error('Invalid CoBot id');
  return path.join(ROOT, 'bots', id);
}
function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.realpathSync(dir) !== path.join(fs.realpathSync(CONFIG_DIR), path.relative(CONFIG_DIR, dir))) {
    throw new Error('Invalid CoBot storage directory');
  }
}
function read(file, limit) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > limit * 4 + 4) throw new Error('Invalid CoBot Markdown file');
    const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    if (text.length > limit) throw new Error('CoBot Markdown file exceeds its size limit');
    return text;
  } catch (err) { if (err.code !== 'ENOENT') throw err; return null; }
}
function materialize(bot, hydrate = false) {
  const dir = botHome(bot.id);
  privateDir(dir);
  for (const [key, name] of Object.entries(fileMap)) {
    const file = path.join(dir, name);
    const fromDisk = read(file, limits[key]);
    const fromBot = key === 'guidance' ? (bot.guidance || []).join('\n') : String(bot[key] || '');
    if (fromDisk === fromBot) continue;
    if (hydrate && fromDisk !== null) {
      if (key === 'guidance') bot.guidance = fromDisk.split('\n').filter(Boolean);
      else {
        bot[key] = fromDisk;
        if (key === 'memory') bot.memoryEntries = fromDisk.split('\n').filter(Boolean);
      }
    } else writeFileAtomic(file, fromBot, 0o600);
  }
  const card = path.join(dir, 'PROFILE.md');
  const previous = read(card, 16000);
  const heading = `# ${String(bot.name).replace(/[\r\n]/g, ' ')}\n\nBot ID: ${bot.id}\n`;
  // Keep any user-authored public responsibilities and recent-work notes when
  // the bot is renamed. Private notes are not copied into the public card.
  const content = previous === null ? `${heading}\n## 职责\n\n## 近况\n` :
    previous.replace(/^# [^\n]*\n\nBot ID: [\w-]+\n/, heading);
  if (previous !== content) writeFileAtomic(card, content, 0o600);
  return dir;
}

function memorySnapshot(bot) {
  const memory = typeof bot.memory === 'string' ? bot.memory : '';
  const entries = Array.isArray(bot.memoryEntries) ? bot.memoryEntries : memory.split(/\r?\n/).filter(Boolean);
  return { memory, entries };
}

function sameMemory(one, two) {
  return one?.memory === two?.memory && JSON.stringify(one?.entries) === JSON.stringify(two?.entries);
}

function validVersion(row) {
  return row && revisionId(row.id) && Number.isSafeInteger(row.at) && row.at >= 0 && memorySources.has(row.source) &&
    (row.actorId === undefined || validBotId(row.actorId)) && (row.restoredFrom === undefined || revisionId(row.restoredFrom)) &&
    typeof row.memory === 'string' && row.memory.length <= limits.memory &&
    Array.isArray(row.entries) && row.entries.length <= limits.memory && row.entries.every((entry) => typeof entry === 'string') &&
    row.entries.join('\n').length <= limits.memory;
}

function memoryVersions(id) {
  const dir = botHome(id);
  try {
    privateDir(dir);
    const file = path.join(dir, 'MEMORY_HISTORY.json');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > memoryHistoryLimit) return [];
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data?.botId !== id || !Array.isArray(data.versions)) return [];
    const seen = new Set();
    return data.versions.slice(0, MEMORY_VERSIONS).flatMap((row) => {
      if (!validVersion(row) || seen.has(row.id)) return [];
      seen.add(row.id);
      const { id, at, source, memory, entries, actorId, restoredFrom } = row;
      return [{ id, at, source, memory, entries, actorId, restoredFrom }];
    });
  } catch (_) { return []; }
}

function writeMemoryHistory(dir, data) {
  const file = path.join(dir, 'MEMORY_HISTORY.json');
  const temp = path.join(dir, `.memory-history-${randomUUID()}.tmp`);
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(data)); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

function recordMemory(bot, { before, source = 'initial', actorId, restoredFrom, reconcile = false } = {}) {
  const versions = memoryVersions(bot.id);
  const after = memorySnapshot(bot);
  if (sameMemory(versions[0], after) && source !== 'restore') return versions;
  if (reconcile && !versions.length && sameMemory(before, after)) return versions;
  // With a file edit, the last recorded version may be newer than the stale settings JSON.
  if (before && (!reconcile || !versions.length) && !sameMemory(before, versions[0]) && !sameMemory(before, after)) {
    versions.unshift({ ...before, id: randomUUID(), at: Date.now(), source: 'initial' });
  }
  versions.unshift({ ...after, id: randomUUID(), at: Date.now(), source,
    ...(actorId ? { actorId } : {}), ...(restoredFrom ? { restoredFrom } : {}) });
  const recent = versions.filter(validVersion).slice(0, MEMORY_VERSIONS);
  const dir = botHome(bot.id);
  try {
    privateDir(dir);
    writeMemoryHistory(dir, { botId: bot.id, versions: recent });
  } catch (err) {
    // History is supplementary: its failure must never interrupt use of the current profile.
    console.warn('[CoBot] could not write memory history:', err.code || 'storage unavailable');
    return [];
  }
  return recent;
}

function directory(bots, groups = []) {
  privateDir(path.dirname(SHARED));
  const safeName = (name) => String(name).replace(/[\r\n\t|`]/g, ' ');
  const lines = [...bots].map(({ name, id }) => `| ${safeName(name)} | ${safeName(id)} | [PROFILE.md](../bots/${id}/PROFILE.md) |`);
  const content = ['# CoBot 通讯录', '', '| 名称 | Bot ID | 公开档案 |', '| --- | --- | --- |', ...lines,
    '', '## 群聊', '', '| 名称 | Group ID |', '| --- | --- |',
    ...groups.map(({ id, name }) => `| ${safeName(name)} | ${safeName(id)} |`), ''].join('\n');
  if (read(SHARED, Math.max(content.length, 1024 * 1024)) !== content) writeFileAtomic(SHARED, content, 0o600);
}
function profileDocument(id, file) {
  const allowed = { 'PROFILE.md': 16000, 'SOUL.md': limits.persona, 'MEMORY.md': limits.memory, 'RULES.md': limits.guidance };
  if (!Object.hasOwn(allowed, file)) throw new Error('Unsupported CoBot document');
  const home = botHome(id);
  privateDir(home);
  const content = read(path.join(home, file), allowed[file]) || '';
  return content.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, '[redacted]')
    .split('\n').filter((line) => !/(?:密码|口令|验证码|密钥|令牌|bearer\s|password|passwd|api[_ -]?key|access[_ -]?token|client[_ -]?secret|private[_ -]?key)/i.test(line))
    .join('\n').slice(0, 8000);
}
module.exports = { botHome, materialize, directory, profileDocument, privateDir, SHARED,
  memorySnapshot, sameMemory, recordMemory };
