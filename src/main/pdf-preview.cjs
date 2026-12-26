'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_BYTES = 200 * 1024 * 1024;
const CHUNK_BYTES = 512 * 1024;
const OUTSIDE = '只能预览工作区、家目录或临时目录中的文件';

async function readPreviewPdf(file, roots, isInside) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('无效的 PDF 路径');
  if (!isInside(file, roots)) throw new Error(OUTSIDE);

  // Resolve both sides so aliases such as macOS /tmp remain valid.
  const real = await fs.realpath(file);
  const allowed = await Promise.all(roots.map((root) => fs.realpath(root).catch(() => null)));
  if (!isInside(real, allowed.filter(Boolean))) throw new Error(OUTSIDE);

  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const handle = await fs.open(real, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error('不是文件');
    if (st.size > MAX_BYTES) throw new Error('PDF 文件过大（超过 200 MB）');

    // Never read past the initial size or return unfilled bytes after truncation.
    const bytes = Buffer.allocUnsafeSlow(st.size);
    let offset = 0;
    while (offset < bytes.length) {
      const length = Math.min(CHUNK_BYTES, bytes.length - offset);
      const { bytesRead } = await handle.read(bytes, offset, length, offset);
      if (!bytesRead) throw new Error('PDF 文件读取不完整');
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

module.exports = { readPreviewPdf };
