'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { homedir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { expandHome } = require('../shared/file-paths.js');
const { HttpError } = require('./mobile-approvals.cjs');

const CHUNK = 32 * 1024;
const DOWNLOAD_CHUNK = 512 * 1024;
const LIMIT = 8 * 1024 * 1024;
const PREVIEW_LIMIT = 50 * 1024 * 1024;
const TTL = 300_000;
const fileErrors = {
  file_exists: [409, '目标文件已存在，不会覆盖'],
  file_changed: [409, '文件已变更，请重新读取'],
  file_read_only: [403, '电脑处于只读模式，不能上传'],
  file_expired: [410, '上传已失效，请重新上传'],
  file_name: [400, '文件名无效，请换一个较短的名称'],
  file_too_large: [413, '文件不得超过 8 MB'],
  file_busy: [429, '当前传输过多，请稍后再试'],
  file_unavailable: [422, '无法访问这个项目文件或文件夹'],
};
class MobileFileError extends HttpError {
  constructor(code) { super(fileErrors[code][0], code, fileErrors[code][1]); }
}
const isName = (part) => typeof part === 'string' && part.length > 0 && part.length <= 255 &&
  !part.startsWith('.') && !/[\\/:\u0000-\u001f\u007f]/.test(part) && !/[. ]$/.test(part) &&
  !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part);

function inside(root, target) {
  const sub = path.relative(root, target);
  return sub === '' || (!path.isAbsolute(sub) && sub !== '..' && !sub.startsWith(`..${path.sep}`));
}

const projectRoots = (project) => [project.path, ...(project.folders || [])]
  .filter((root) => typeof root === 'string' && path.isAbsolute(root)).map((root) => path.resolve(root));

/** Resolve paths emitted by the desktop, without trusting any mobile-supplied cwd. */
function projectFileLink(raw, cwd, projects) {
  if (typeof raw !== 'string' || !raw || raw.length > 2048 || !cwd) throw new Error('无法识别桌面文件链接');
  let reference = raw.trim().replace(/^\s*<(.+)>\s*$/, '$1')
    .replace(/#L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?$/i, '').replace(/:\d+(?::\d+)?$/, '');
  try {
    reference = /^file:\/\//i.test(reference) ? fileURLToPath(reference) : decodeURIComponent(reference);
  } catch (err) {
    if (!(err instanceof URIError)) throw new Error('这个链接不指向项目内的文件');
  }
  if (!reference || reference.startsWith('//') || reference.startsWith('\\\\') ||
      /^[a-z][-+\w.]*:/i.test(reference) && !/^[a-z]:[\\/]/i.test(reference) ||
      reference.split(/[\\/]/).some((part) => part === '..')) throw new Error('这个链接不指向项目内的文件');
  const base = path.resolve(cwd);
  const owner = projects.flatMap((project) => projectRoots(project).map((root) => ({ project, root })))
    .filter(({ root }) => inside(root, base)).sort((a, b) => b.root.length - a.root.length)[0];
  if (!owner) throw new Error('这个对话不在已登记的项目里');
  const target = path.resolve(base, expandHome(reference, homedir()));
  const roots = projectRoots(owner.project);
  const root = roots.filter((candidate) => inside(candidate, target)).sort((a, b) => b.length - a.length)[0];
  if (!root) throw new Error('这个链接不指向项目内的文件');
  const pieces = path.relative(root, target).split(path.sep);
  if (!pieces.every(isName)) throw new Error('这个链接不指向项目内的文件');
  return { projectId: owner.project.id, ...(root !== roots[0] && { root }), name: pieces.pop(), parts: pieces };
}

async function projectLocation(projects, p) {
  const project = projects().find((entry) => entry.id === p.projectId);
  if (!project?.path) throw new Error('找不到已登记的项目');
  const roots = projectRoots(project);
  const root = p.root === undefined ? roots[0] : p.root;
  if (!roots.includes(root)) throw new Error('找不到已登记的项目文件夹');
  const parts = p.parts ?? [];
  if (!Array.isArray(parts) || parts.length > 32 || !parts.every(isName)) throw new Error('文件路径无效');
  let dir = await fs.realpath(root);
  for (const name of parts) {
    dir = path.join(dir, name);
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('仅支持项目内的普通文件夹');
  }
  return { roots, dir, path: path.join(root, ...parts) };
}

async function listProjectDirectory(location, after) {
  const { dir, roots } = location;
  const items = [];
  const iterator = await fs.opendir(dir);
  for await (const entry of iterator) {
    if (!isName(entry.name) || !entry.isDirectory() && !entry.isFile()) continue;
    items.push({ name: entry.name, directory: entry.isDirectory() });
  }
  const ordered = items.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name) ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const start = after ? ordered.findIndex((row) => row.name === after) + 1 : 0;
  if (after && start === 0) throw new Error('文件夹已变化，请刷新列表');
  let budget = 36_000;
  const page = [];
  let i = start;
  for (; i < ordered.length && i < start + 160; i++) {
    const row = ordered[i];
    const stat = await fs.lstat(path.join(dir, row.name)).catch(() => null);
    if (!stat || !(row.directory ? stat.isDirectory() : stat.isFile())) continue;
    const item = { ...row, size: row.directory ? undefined : stat.size, updatedAt: stat.mtimeMs };
    budget -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (budget < 0) break;
    page.push(item);
  }
  const next = i > start && i < ordered.length ? ordered[i - 1].name : undefined;
  return { items: page, next, roots, limit: LIMIT, previewLimit: PREVIEW_LIMIT, chunk: CHUNK };
}

/** Registered project roots only. No links, hidden paths, overwrite or delete. */
function createMobileFiles({ projects, settings, preview, onUploaded }) {
  const uploads = new Map();
  const location = (p) => projectLocation(projects, p);
  function close(id, entry) {
    uploads.delete(id);
    clearTimeout(entry.timer);
    return fs.unlink(entry.temp).catch(() => {});
  }
  function renew(id, entry) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (entry.busy) renew(id, entry);
      else void close(id, entry);
    }, TTL);
    entry.timer.unref?.();
  }

  async function commit(entry) {
    const { ext, name } = path.parse(entry.target);
    for (let i = 0; i < (entry.keepBoth ? 1000 : 1); i++) {
      let target = entry.target;
      if (i) {
        const suffix = ` (${i})${ext}`;
        const stem = Array.from(name);
        while (stem.length && Buffer.byteLength(stem.join('') + suffix) > 255) stem.pop();
        if (!stem.length) throw new MobileFileError('file_name');
        target = path.join(entry.dir, stem.join('') + suffix);
      }
      try {
        await fs.link(entry.temp, target); // atomic even if another device chose the same name
        return path.basename(target);
      } catch (err) { if (err.code !== 'EEXIST') throw err; }
    }
    throw new MobileFileError('file_exists');
  }

  return async (type, p, client) => {
    try {
      if (['files_list', 'file_stat', 'file_preview', 'file_download', 'file_upload_start'].includes(type)) {
        const loc = await location(p);
        const { dir } = loc;
        if (type === 'files_list') return { ...await listProjectDirectory(loc, typeof p.after === 'string' ? p.after : ''),
          canUpload: settings().permissionMode !== 'readOnly' };
        if (!isName(p.name)) throw new MobileFileError('file_name');
        const target = path.join(dir, p.name);
        if (type !== 'file_upload_start') {
          const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
          try {
            const stat = await handle.stat();
            if (!stat.isFile() || !Number.isSafeInteger(stat.size)) throw new Error('仅支持普通文件');
            const versionOf = (s) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
            const version = versionOf(stat);
            const meta = { name: p.name, size: stat.size, version };
            if (type === 'file_stat') return { ...meta, chunk: DOWNLOAD_CHUNK, previewLimit: PREVIEW_LIMIT };
            if (p.version && p.version !== version) throw new MobileFileError('file_changed');
            if (type === 'file_preview') {
              if (stat.size > PREVIEW_LIMIT) return { kind: 'too-large' };
              if (!preview || !Number.isSafeInteger(p.page) || p.page < 1 || p.page > 10_000) throw new Error('无法预览此文件');
              const data = await preview({ target, ...meta, page: p.page, read: async (max) => {
                if (max === undefined) return handle.readFile();
                const bytes = Buffer.alloc(Math.min(max, stat.size));
                let read = 0;
                while (read < bytes.length) {
                  const { bytesRead } = await handle.read(bytes, read, bytes.length - read, read);
                  if (!bytesRead) break;
                  read += bytesRead;
                }
                return bytes.subarray(0, read);
              } });
              if (versionOf(await handle.stat()) !== version) throw new MobileFileError('file_changed');
              return data;
            }
            if (!Number.isSafeInteger(p.offset) || p.offset < 0) throw new Error('传输位置无效');
            if (p.offset > stat.size || (p.offset > 0 && p.version !== version)) throw new MobileFileError('file_changed');
            const chunk = Number.isSafeInteger(p.chunk) && p.chunk > 0 ? Math.min(p.chunk, DOWNLOAD_CHUNK) : CHUNK;
            const buffer = Buffer.alloc(Math.min(chunk, stat.size - p.offset));
            let read = 0;
            while (read < buffer.length) {
              const { bytesRead } = await handle.read(buffer, read, buffer.length - read, p.offset + read);
              if (!bytesRead) break;
              read += bytesRead;
            }
            if (read !== buffer.length || versionOf(await handle.stat()) !== version) throw new MobileFileError('file_changed');
            return { ...meta, content: buffer.toString('base64'), next: p.offset + read };
          } finally { await handle.close(); }
        }
        if (settings().permissionMode === 'readOnly') throw new MobileFileError('file_read_only');
        if (!Number.isSafeInteger(p.size) || p.size < 0 || p.size > LIMIT) throw new MobileFileError('file_too_large');
        if (p.resumeId !== undefined) {
          const entry = uploads.get(p.resumeId);
          if (!entry || entry.client !== client || entry.projectId !== p.projectId || entry.target !== target ||
              entry.rootPath !== (p.root ?? loc.roots[0]) ||
              entry.size !== p.size || entry.keepBoth !== (p.keepBoth === true)) throw new MobileFileError('file_expired');
          if (entry.busy) throw new MobileFileError('file_busy');
          return { id: p.resumeId, next: entry.offset, chunk: CHUNK, resumable: true };
        }
        if (p.keepBoth !== true && await fs.lstat(target).catch(err => {
          if (err.code !== 'ENOENT') throw err;
        })) throw new MobileFileError('file_exists');
        if (uploads.size >= 8) throw new MobileFileError('file_busy');
        const id = randomUUID();
        const temp = path.join(dir, `.cocode-upload-${id}`);
        await fs.writeFile(temp, Buffer.alloc(0), { flag: 'wx', mode: 0o600 });
        const entry = { client, projectId: p.projectId, root: p.root, parts: p.parts ?? [], temp, target, dir, offset: 0, size: p.size, busy: false };
        entry.keepBoth = p.keepBoth === true;
        entry.rootPath = p.root ?? loc.roots[0];
        renew(id, entry);
        uploads.set(id, entry);
        return { id, next: 0, chunk: CHUNK, resumable: true };
      }
      const entry = uploads.get(p.id);
      if (!entry || entry.client !== client) throw new MobileFileError('file_expired');
      if (entry.busy) throw new Error('正在处理上一段数据');
      entry.busy = true;
      try {
        if (type === 'file_upload_cancel') { await close(p.id, entry); return { ok: true }; }
        if (settings().permissionMode === 'readOnly') throw new MobileFileError('file_read_only');
        if ((await location(entry)).dir !== entry.dir) throw new Error('项目目录已变更，请重新上传');
        if (type === 'file_upload_finish') {
          if (entry.offset !== entry.size) throw new Error('文件没有传完');
          const name = await commit(entry);
          await close(p.id, entry);
          const event = { projectId: entry.projectId, root: entry.rootPath, parts: entry.parts, name,
            size: entry.size, path: path.join(entry.rootPath, ...entry.parts, name) };
          try { onUploaded?.(event); } catch { /* A closed window cannot undo a committed upload. */ }
          return { ok: true, name };
        }
        if (type !== 'file_upload_chunk' || p.offset !== entry.offset || typeof p.content !== 'string' ||
            p.content.length > Math.ceil(CHUNK / 3) * 4) throw new Error('传输数据无效');
        const bytes = Buffer.from(p.content, 'base64');
        if (!bytes.length || bytes.length > CHUNK || bytes.toString('base64') !== p.content ||
            entry.offset + bytes.length > entry.size) throw new Error('传输数据无效');
        const handle = await fs.open(entry.temp, constants.O_WRONLY | (constants.O_NOFOLLOW || 0));
        try {
          const { bytesWritten } = await handle.write(bytes, 0, bytes.length, entry.offset);
          if (bytesWritten !== bytes.length) throw new Error('电脑没有完整写入文件');
          entry.offset += bytesWritten;
          renew(p.id, entry);
        } finally { await handle.close(); }
        return { next: entry.offset };
      } finally { entry.busy = false; }
    } catch (err) {
      // Node filesystem errors embed absolute paths and can reveal host details.
      if (err instanceof MobileFileError) throw err;
      if (err.code) throw new MobileFileError(err.code === 'ENAMETOOLONG' ? 'file_name' : 'file_unavailable');
      throw err;
    }
  };
}

const fileCommands = new Set(['files_list', 'file_stat', 'file_preview', 'file_download', 'file_upload_start', 'file_upload_chunk', 'file_upload_finish', 'file_upload_cancel']);
module.exports = { createMobileFiles, fileCommands, projectFileLink, projectLocation, listProjectDirectory, PREVIEW_LIMIT, MobileFileError };
