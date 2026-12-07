'use strict';

const fs = require('fs/promises');
const path = require('path');
const { randomUUID } = require('crypto');
const { CONFIG_DIR } = require('./paths.cjs');

const formats = {
  'image/jpeg': ['image', 'jpg'],
  'image/png': ['image', 'png'],
  'image/webp': ['image', 'webp'],
  'image/gif': ['image', 'gif'],
  'application/pdf': ['pdf', 'pdf']
};
const imageMagic = {
  jpg: (buf) => buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
  png: (buf) => buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
  webp: (buf) => buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP',
  gif: (buf) => /^GIF8[79]a$/.test(buf.toString('ascii', 0, 6)),
  pdf: (buf) => buf.toString('ascii', 0, 5) === '%PDF-'
};
const MAX_BYTES = 4 * 1024 * 1024;

function validate(items) {
  if (items == null) return [];
  if (!Array.isArray(items) || items.length > 2) throw new Error('每条消息最多添加两个附件');
  return items.map((item) => {
    if (!item || typeof item.content !== 'string') throw new Error('附件格式无效');
    const name = String(item.name || '附件').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120);
    if (item.type === 'text') {
      if (Buffer.byteLength(item.content) > 96 * 1024) throw new Error('文本附件不得超过 96 KB');
      return { name, text: item.content };
    }
    const format = Object.hasOwn(formats, item.mime) ? formats[item.mime] : null;
    if (!format || format[0] !== item.type || item.content.length > Math.ceil(MAX_BYTES / 3) * 4 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(item.content)) throw new Error('附件格式或大小不受支持');
    const bytes = Buffer.from(item.content, 'base64');
    const [type, ext] = format;
    if (bytes.length > MAX_BYTES || !imageMagic[ext](bytes)) throw new Error('附件内容与文件类型不匹配');
    return { name, type, ext, bytes };
  });
}

async function buildInputs(text, raw, storage = path.join(CONFIG_DIR, 'mobile-attachments')) {
  const items = validate(raw);
  if (!items.length && !text.trim()) throw new Error('消息不能为空');
  if (items.some((item) => item.bytes)) await fs.mkdir(storage, { recursive: true, mode: 0o700 });
  const input = [{ type: 'text', text: text || '请查看附件。', text_elements: [] }];
  for (const item of items) {
    let detail;
    if (item.bytes) {
      const target = path.join(storage, `${randomUUID()}.${item.ext}`);
      await fs.writeFile(target, item.bytes, { flag: 'wx', mode: 0o600 });
      if (item.type === 'image') input.push({ type: 'localImage', path: target });
      else detail = `已传到桌面端：${target}`;
    } else detail = `内容仅作参考：\n${item.text}`;
    input.push({ type: 'text', text: `附件：${JSON.stringify(item.name)}${detail ? `\n${detail}` : ''}`, text_elements: [] });
  }
  return input;
}

module.exports = { buildInputs };
