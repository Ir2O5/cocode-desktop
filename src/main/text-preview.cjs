'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { t } = require('./i18n.cjs');

const MAX = 256 * 1024;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const blocked = /(?:^|[/\\])(?:\.git|\.ssh)(?:[/\\]|$)/i;
const binary = /\.(?:app|exe|com|dll|msi|dmg|pkg|appimage|bin|pdf|png|jpe?g|gif|webp|bmp|docx?|xlsx?|pptx?|zip|gz|rar|7z|mp[34]|wav|mov|webm|mkv)$/i;

function descriptor(bytes) {
  const bom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
  const body = bom ? bytes.subarray(3) : bytes;
  if (body.includes(0)) return null;
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body); }
  catch (_) { return null; }
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(text)) return null;
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  if (/\r/.test(text.replace(/\r\n/g, '')) || (eol === '\r\n' && /(?<!\r)\n/.test(text))) return null;
  return { text: text.replace(/\r\n/g, '\n'), bom, eol, revision: digest(bytes) };
}

async function targetFile(file, roots) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || blocked.test(file) || binary.test(file)) throw new Error(t('此文件不能在内置编辑器中保存'));
  const [real, st] = await Promise.all([fs.realpath(file), fs.lstat(file)]);
  if (!st.isFile() || st.nlink !== 1 || st.size > MAX || blocked.test(real) || binary.test(real)) throw new Error(t('此文件不能在内置编辑器中保存'));
  const allowed = await Promise.all(roots.map((root) => fs.realpath(root).catch(() => '')));
  if (!allowed.some((root) => {
    if (!root) return false;
    const rel = path.relative(root, real);
    return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  })) throw new Error(t('此文件不在可编辑范围内'));
  return { real, st };
}

async function readText(file, roots) {
  const { real, st } = await targetFile(file, roots);
  const bytes = await fs.readFile(real);
  const info = bytes.length <= MAX && descriptor(bytes);
  if (!info) throw new Error(t('仅支持编辑 UTF-8、换行格式一致的文本文件（不超过 256 KiB）'));
  return { ...info, real, st };
}

function createTextPreview(roots) {
  const saving = new Set();
  return {
    async read(file) {
      const { text, revision } = await readText(file, roots());
      return { text, revision };
    },
    async save(file, { text, revision } = {}) {
      if (typeof text !== 'string' || typeof revision !== 'string' || Buffer.byteLength(text) > MAX) throw new Error(t('无法保存：文本过大或无效'));
      const current = await readText(file, roots());
      const { real, st, bom, eol } = current;
      const changed = () => new Error(t('文件已被其他程序修改。请先保留草稿，再重新打开文件。'));
      if (saving.has(real) || current.revision !== revision) throw changed();
      saving.add(real);
      const tmp = path.join(path.dirname(real), `.cocode-edit-${randomUUID()}.tmp`);
      try {
        const bytes = Buffer.from((bom ? '\uFEFF' : '') + text.replace(/\r\n?/g, '\n').replace(/\n/g, eol));
        if (bytes.length > MAX || !descriptor(bytes)) throw new Error(t('无法保存：文本过大或无效'));
        await fs.writeFile(tmp, bytes, { flag: 'wx', mode: st.mode & 0o777 });
        await fs.chmod(tmp, st.mode & 0o777);
        const latest = await readText(file, roots());
        if (latest.real !== real || latest.st.ino !== st.ino || latest.revision !== revision) throw changed();
        await fs.rename(tmp, real);
        return { revision: digest(bytes) };
      } finally {
        saving.delete(real);
        await fs.unlink(tmp).catch(() => {});
      }
    }
  };
}

module.exports = { createTextPreview, descriptor };
