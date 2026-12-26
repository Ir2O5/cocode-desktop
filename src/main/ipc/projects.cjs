'use strict';

const fs = require('fs');
const path = require('path');
const { t } = require('../i18n.cjs');

function isDirectory(dir) {
  return typeof dir === 'string' && !!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory();
}

function registerProjectIpc({ handle, app, projects, loadSettings, updateSettings, windowDialogs, writeConfig }) {
  handle('projects:list', () => {
    const settings = loadSettings();
    const list = projects.listProjects({ strict: true });
    if (settings.defaultWorkspaceCreated || list.length) return list;

    // Isolated profiles must never create a workspace on the user's Desktop.
    try {
      const base = process.env.CODEX_AGENT_HOME || app.getPath('desktop');
      const dir = projects.firstRunFolder(base, t('Cocode新项目'));
      projects.addProject(dir);
      writeConfig();
    } catch (err) {
      console.error('[projects] could not create default workspace:', err.message);
      return projects.listProjects({ strict: true });
    }
    updateSettings({ defaultWorkspaceCreated: true });
    return projects.listProjects({ strict: true });
  });

  handle('projects:add', async (dir) => {
    let target = dir;
    let more = [];
    if (!target) {
      const res = await windowDialogs.open({
        title: t('选择文件夹，可多选；第一个是主文件夹'),
        properties: ['openDirectory', 'createDirectory', 'multiSelections']
      }, 'projects:add');
      if (res.canceled || !res.filePaths.length) return null;
      [target, ...more] = res.filePaths;
    }
    if (!isDirectory(target)) throw new Error(t('文件夹不存在'));
    const project = projects.addProject(target, more.filter(isDirectory));
    writeConfig();
    return project;
  });

  handle('projects:create', (name) => {
    const clean = String(name || '').trim().replace(/[\\/:*?"<>|]/g, '').slice(0, 60);
    if (!clean) throw new Error(t('请输入文件夹名称'));
    const base = process.env.CODEX_AGENT_HOME || app.getPath('documents');
    const dir = path.join(base, clean);
    fs.mkdirSync(base, { recursive: true });
    try {
      fs.mkdirSync(dir);
    } catch (err) {
      if (err.code === 'EEXIST') throw new Error(t('文稿中已经有同名的文件夹，可以直接选择它'));
      throw err;
    }
    const project = projects.addProject(dir);
    writeConfig();
    return project;
  });

  handle('projects:remove', (id) => projects.removeProject(id));
  handle('projects:set-folders', (id, folders) => projects.setFolders(id, (folders || []).filter(isDirectory)));
  handle('projects:rename', (id, name) => projects.renameProject(id, name));
}

module.exports = { registerProjectIpc };
