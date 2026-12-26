'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { log: recordEvent } = require('../event-log.cjs');
const { createFileApps, isLaunchable } = require('../file-apps.cjs');
const { t } = require('../i18n.cjs');
const looseFiles = require('../loose-files.cjs');
const { projectLocation, listProjectDirectory } = require('../mobile-files.cjs');
const { resourceDir } = require('../paths.cjs');
const { readPreviewPdf } = require('../pdf-preview.cjs');
const previewAnnotations = require('../preview-annotations.cjs');
const { createTextPreview } = require('../text-preview.cjs');
const filePaths = require('../../shared/file-paths.js');

function localPath(file, home) {
  if (typeof file !== 'string') return '';
  const expanded = filePaths.expandHome(filePaths.toPlatformPath(file, '', home), home);
  return path.isAbsolute(expanded) ? path.normalize(expanded) : '';
}

const missing = (err) => err.code === 'ENOENT' || err.code === 'ENOTDIR';

// Only the main frame calls these handlers. Detached windows reuse the same
// services through their own bridge, scoped to the file each window opened.
function registerFileIpc({ handle, app, dialog, shell, getMainWindow, projects, outputs, localPreviewServer }) {
  const home = app.getPath('home');
  const officeRuntime = resourceDir(app, 'office-runtime');
  // Files linked from a conversation may also be in the home or temp folder.
  // Missing links are recovered only from project folders and home.
  const previewRoots = (roots = projects.projectRoots()) => [...roots, home, os.tmpdir(), '/tmp', '/private/tmp'];
  const textPreview = createTextPreview(previewRoots);
  const fileApps = createFileApps({ app, shell, dialog, roots: previewRoots });

  async function recover(target, roots, action) {
    if (!outputs.isInside(target, roots)) return '';
    const hits = await looseFiles.findAll(target, roots);
    const found = hits.length === 1;
    recordEvent('files', action + (found ? '-recovered' : '-missing'), { path: target, matches: hits.length });
    return found ? hits[0] : '';
  }

  async function browserPreview(file) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.(html?|svg)$/i.test(file)) throw new Error(t('无效的预览文件'));
    const roots = projects.projectRoots();
    if (!outputs.isInside(file, previewRoots(roots))) throw new Error(t('无效的预览文件'));
    const root = roots.filter((r) => path.resolve(r) !== home && outputs.isInside(file, [r]))
      .sort((a, b) => b.length - a.length)[0] || path.dirname(file);
    if (path.resolve(root) === home) throw new Error('请将 HTML 或 SVG 放在独立项目目录内再运行');
    return localPreviewServer.open(file, root);
  }

  handle('outputs:preview', async (file) => {
    const target = localPath(file, home);
    const roots = projects.projectRoots();
    const allowed = previewRoots(roots);
    try {
      return await outputs.preview(target, allowed, officeRuntime);
    } catch (err) {
      // Never replace the requested file on an error inside an Office reader.
      if (!missing(err) || err.path !== target) throw err;
      const match = await recover(target, [...roots, home], 'preview');
      if (!match) throw err;
      return outputs.preview(match, allowed, officeRuntime);
    }
  });
  handle('outputs:browser-preview', browserPreview);
  handle('outputs:pdf-data', (file) => readPreviewPdf(file, previewRoots(), outputs.isInside));
  handle('preview:text', (file) => textPreview.read(file));
  handle('preview:save-text', (file, draft) => textPreview.save(file, draft));
  handle('preview:apps', (file) => fileApps.list(file));
  handle('preview:open-app', (file, id) => fileApps.open(file, id));
  handle('preview:choose-app', (file) => fileApps.choose(file, getMainWindow()));
  handle('projects:files', async ({ projectId, root, parts, after }) => {
    const location = await projectLocation(projects.listProjects, { projectId, root, parts });
    const page = await listProjectDirectory(location, typeof after === 'string' ? after : '');
    return { ...page, items: page.items.map((entry) => ({ ...entry, path: path.join(location.path, entry.name) })) };
  });

  // Ctrl+drag captures only the preview in our own window's compositor.
  handle('preview:capture', async (rect, opts = {}) => {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) throw new Error('窗口不可用，无法截图');
    const bounds = win.getContentBounds();
    const area = previewAnnotations.clampRect(rect, { width: bounds.width, height: bounds.height }, opts?.pad);
    // A covered or freshly reloaded window can still have a stale frame.
    win.webContents.invalidate();
    await new Promise((resolve) => setTimeout(resolve, 80));
    if (win.isDestroyed() || win !== getMainWindow()) throw new Error('窗口不可用，无法截图');
    const image = await win.webContents.capturePage(area);
    if (!image || image.isEmpty()) throw new Error('截取预览区域失败，请确认窗口没有被最小化');
    const size = image.getSize();
    return previewAnnotations.saveCapture(image.toPNG(), {
      threadId: typeof opts?.threadId === 'string' ? opts.threadId : '',
      width: size.width,
      height: size.height,
      file: typeof opts?.file === 'string' ? opts.file.slice(0, 500) : ''
    });
  });

  async function shellTarget(file, action) {
    const target = localPath(file, home);
    if (!target) return null;
    try {
      return { target, stat: await fs.stat(target) };
    } catch (err) {
      if (!missing(err)) throw err;
      const match = await recover(target, [...projects.projectRoots(), home], action);
      if (!match) throw new Error(action === 'reveal' ? t('本地未找到该文件') : t('文件不存在'));
      return { target: match, stat: await fs.stat(match) };
    }
  }

  handle('shell:show-in-folder', async (file) => {
    const found = await shellTarget(file, 'reveal');
    if (found) shell.showItemInFolder(found.target);
  });
  handle('shell:open-path', async (file) => {
    const found = await shellTarget(file, 'open');
    if (!found) return '';
    // Paths can come from agent output. Reveal scripts and programs without running them.
    if (isLaunchable(found.target, found.stat)) {
      shell.showItemInFolder(found.target);
      return '';
    }
    return shell.openPath(found.target);
  });

  return { previewRoots, browserPreview, textPreview, fileApps };
}

module.exports = { registerFileIpc };
