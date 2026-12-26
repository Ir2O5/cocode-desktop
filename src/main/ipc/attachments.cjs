'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { t } = require('../i18n.cjs');
const { savePastedFile } = require('../pasted-files.cjs');

function registerAttachmentIpc({ handle, app, clipboard, windowDialogs }) {
  handle('fs:stat-paths', async (paths) => {
    const items = Array.isArray(paths) ? paths.slice(0, 50) : [];
    return Promise.all(items.map(async (p) => {
      try {
        const st = await fs.stat(p);
        return { path: p, isDir: st.isDirectory(), size: st.size };
      } catch (_) {
        return { path: p, missing: true };
      }
    }));
  });

  handle('clipboard:save-file', (name, bytes) =>
    savePastedFile(path.join(app.getPath('userData'), 'pasted-files'), name, bytes));
  handle('clipboard:write', (text) => clipboard.writeText(String(text || '')));

  handle('dialog:pick-folders', async () => {
    const res = await windowDialogs.open({ title: t('选择要添加的文件夹'), properties: ['openDirectory', 'multiSelections'] }, 'dialog:pick-folders');
    return res.canceled ? [] : res.filePaths;
  });

  handle('dialog:pick-folder', async () => {
    const res = await windowDialogs.open({ title: t('选择一个文件夹，智能体可以一起访问它'), properties: ['openDirectory'] }, 'dialog:pick-folder');
    return res.canceled || !res.filePaths.length ? null : res.filePaths[0];
  });

  // The SQLite connector's database file.
  handle('dialog:pick-database', async () => {
    const res = await windowDialogs.open({
      title: t('选择 SQLite 数据库文件'),
      properties: ['openFile'],
      filters: [
        { name: t('SQLite 数据库'), extensions: ['db', 'sqlite', 'sqlite3', 'db3'] },
        { name: t('所有文件'), extensions: ['*'] }
      ]
    }, 'dialog:pick-database');
    return res.canceled || !res.filePaths.length ? null : res.filePaths[0];
  });

  handle('dialog:pick-images', async () => {
    const res = await windowDialogs.open({
      title: t('添加文件或图片'),
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: t('所有文件'), extensions: ['*'] },
        { name: t('图片'), extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }
      ]
    }, 'dialog:pick-images');
    return res.canceled ? [] : res.filePaths;
  });

  handle('image:save', async (dataUrl) => {
    const raw = String(dataUrl || '');
    const m = /^data:image\/(png|jpe?g|gif|webp|avif);base64,(.+)$/is.exec(raw);
    if (!m && !/^file:\/\/.+/i.test(raw)) throw new Error('not an image');
    let source;
    if (!m) {
      const url = new URL(raw);
      if (url.hostname) throw new Error('not an image');
      source = fileURLToPath(url);
    }
    const ext = m ? m[1].toLowerCase().replace('jpeg', 'jpg') : path.extname(source).slice(1).toLowerCase() || 'png';
    const res = await windowDialogs.save({
      title: t('保存图片'),
      defaultPath: path.join(app.getPath('downloads'), `cocode-${Date.now()}.${ext}`),
      filters: [{ name: t('图片'), extensions: [ext] }]
    }, 'image:save');
    if (res.canceled || !res.filePath) return null;
    if (m) await fs.writeFile(res.filePath, Buffer.from(m[2].replace(/\s+/g, ''), 'base64'));
    else await fs.copyFile(source, res.filePath);
    return res.filePath;
  });
}

module.exports = { registerAttachmentIpc };
