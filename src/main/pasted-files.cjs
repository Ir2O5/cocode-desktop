'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_BYTES = 25 * 1024 * 1024;

function savePastedFile(dir, name, bytes) {
  const data = Buffer.from(bytes || []);
  if (!data.length || data.length > MAX_BYTES) throw new Error('粘贴的文件为空或超过 25 MB');
  const safeName = path.basename(String(name || 'pasted-file').replace(/\\/g, '/'))
    .replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').slice(-180) || 'pasted-file';
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${crypto.randomUUID()}-${safeName}`);
  fs.writeFileSync(target, data, { mode: 0o600, flag: 'wx' });
  return target;
}

module.exports = { MAX_BYTES, savePastedFile };
