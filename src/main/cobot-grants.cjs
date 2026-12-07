'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { CONFIG_DIR, ensureAppDirs, writeFileAtomic } = require('./paths.cjs');
const { t } = require('./i18n.cjs');

const STORE = path.join(CONFIG_DIR, 'cobot-grants.json');
const LABELS = Object.freeze({
  workspaceRead: '读取文件与目录', workspaceWrite: '修改文件', shell: '在目录中运行命令',
  network: '访问网络', externalDirectory: '访问外部目录', botRead: '查阅 CoBot 资料',
  botState: '管理 CoBot 的资料或任务', communication: '在此范围内通信', desktopObserve: '查看应用窗口状态',
  desktopView: '查看应用界面与截图', desktopClick: '点击、滚动或打开应用', desktopType: '在应用中输入文字与按键',
  desktopSubmit: '在应用中发送、提交或确认', desktopForeground: '允许应用短暂切到前台',
  desktopBrowserAttach: '连接当前浏览器个人资料',
  calendarRead: '读取日历日程', calendarWrite: '在日历中新建日程', remindersRead: '读取提醒事项', remindersWrite: '新建提醒事项',
  contactsRead: '按姓名查找通讯录联系人', contactsWrite: '新建通讯录联系人',
  mailRead: '搜索或读取邮件', mailDraft: '创建邮件草稿',
  messagesRead: '读取指定号码或地址的信息历史', messagesSend: '发送一条信息'
});
const SINGLE_USE = new Set(['desktopForeground', 'desktopBrowserAttach', 'messagesSend']);
const NON_PERSISTABLE = new Set(['desktopSubmit', ...SINGLE_USE]);

function cleanTarget(target) {
  return typeof target === 'string' && target.length <= 1024 && target.trim() &&
    !/[\p{Cc}\p{Cf}]/u.test(target) ? target : null;
}

function describe(capability, target) {
  const name = LABELS[capability];
  return { capability, target, summary: t('是否允许此 CoBot {0}？', [t(name)]) };
}

function scope(capability, target, persistable = true, preview) {
  const value = cleanTarget(target);
  return value && Object.hasOwn(LABELS, capability) ? {
    capability, target: value, persistable: persistable && !NON_PERSISTABLE.has(capability),
    ...(SINGLE_USE.has(capability) ? { singleUse: true } : {}),
    ...(typeof preview === 'string' ? { preview } : {})
  } : null;
}

function key(botId, { capability, target }) { return JSON.stringify([botId, capability, target]); }

function within(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function canonicalPath(value, cwd) {
  if (!cleanTarget(value) || !cwd || /[*?[\]{}]/.test(value)) return null;
  let current = path.resolve(cwd, value);
  const suffix = [];
  for (;;) {
    try { return path.join(fs.realpathSync(current), ...suffix); }
    catch (err) {
      if (err.code !== 'ENOENT' || fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
      const parent = path.dirname(current);
      if (parent === current) return null;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

function directoryScope(capability, value, cwd, directory = false) {
  try {
    const resolved = canonicalPath(value, cwd);
    if (!resolved) return null;
    const target = directory || fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory() ? resolved : path.dirname(resolved);
    return scope(capability, within(cwd, target) ? cwd : target);
  } catch (_) { return null; }
}

function scopeDigest(id) {
  return createHash('sha256').update(id).digest('hex');
}

function acpScope(tool, authority) {
  if (!tool || typeof tool !== 'object') return null;
  const { cwd, scopeDir } = authority;
  const id = typeof tool.toolCallId === 'string' && tool.toolCallId.length < 512 ? tool.toolCallId : '';
  const input = tool.rawInput && typeof tool.rawInput === 'object' ? tool.rawInput : {};
  const permission = input.permission || tool.kind;
  const source = input.filePath || input.file_path || input.path || tool.locations?.[0]?.path;
  if (permission === 'bash' || permission === 'execute') {
    if (scopeDir && id) {
      try {
        const target = fs.readFileSync(path.join(scopeDir, scopeDigest(id)), 'utf8');
        const result = directoryScope('shell', target, cwd, true);
        if (result) return result;
      } catch (_) {}
    }
    return (id && authority.toolScopes?.get(id)) ||
      directoryScope('shell', input.workdir, cwd, true) || scope('shell', t('本次工作可用的目录'), false);
  }
  if (permission === 'external_directory' || (permission === 'other' && Array.isArray(input.directories))) {
    const pattern = input.directories?.length === 1 ? input.directories[0]
      : (!input.directories && ((input.patterns?.length === 1 && input.patterns[0]) || source));
    if (typeof pattern !== 'string') return null;
    const result = directoryScope(typeof input.command === 'string' ? 'shell' : 'externalDirectory',
      pattern.replace(/[\\/]\*+$/, ''), cwd, true);
    if (id && result?.capability === 'shell') authority.toolScopes?.set(id, result);
    return result;
  }
  if (['edit', 'write', 'apply_patch', 'delete', 'move'].includes(permission)) {
    return directoryScope('workspaceWrite', source, cwd) || scope('workspaceWrite', t('本次工作可编辑的文件与目录'), false);
  }
  if (['read', 'glob', 'grep', 'list', 'search'].includes(permission)) {
    return directoryScope('workspaceRead', source, cwd) || scope('workspaceRead', t('本次工作可读取的文件与目录'), false);
  }
  if (permission === 'websearch') return scope('network', t('公开网页搜索'), false);
  if (permission === 'webfetch' || permission === 'fetch') {
    try {
      const url = new URL(input.url || (input.patterns?.length === 1 && input.patterns[0]));
      if (['http:', 'https:'].includes(url.protocol)) return scope('network', url.origin);
    } catch (_) {}
  }
  return null;
}

function botScope(capability, name, args, options) {
  if (name === 'cobot_user_message') return scope(capability, t('与用户的私聊'), false);
  if (name === 'cobot_group_create') {
    const ids = Array.isArray(args.botIds) && [...new Set(args.botIds)].sort();
    return Array.isArray(ids) && ids.length <= 5 && ids.length > 0 && ids.every((id) => typeof id === 'string' && /^[\w-]{1,80}$/.test(id))
      ? scope(capability, t('与这些 CoBot 创建群聊：{0}', [ids.join(', ')]), false) : null;
  }
  const target = args.groupId || args.botId || options.groupId || options.botId;
  return typeof target === 'string' && /^[\w-]{1,80}$/.test(target) ? scope(capability, target) : null;
}

class CoBotGrants {
  constructor(file = STORE) {
    this.file = file;
    this.entries = new Map();
    try {
      const stored = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const item of Array.isArray(stored) ? stored.slice(0, 1024) : []) {
        if (item && /^[\w-]{1,80}$/.test(item.botId) && /^[\w-]{1,80}$/.test(item.id) &&
          Number.isFinite(item.at) && scope(item.capability, item.target)?.persistable) this.entries.set(key(item.botId, item), item);
      }
    } catch (_) { /* Corrupt or missing grants never authorize anything. */ }
  }

  has(botId, value) { return this.entries.has(key(botId, value)); }

  list(botId) {
    return [...this.entries.values()].filter((item) => item.botId === botId).sort((a, b) => b.at - a.at)
      .map(({ id, at, capability, target }) => ({ id, at, ...describe(capability, target) }));
  }

  allow(botId, value) {
    if (value.persistable === false || !scope(value.capability, value.target)?.persistable) throw new Error(t('此范围只支持本次工作授权'));
    const k = key(botId, value);
    if (this.entries.has(k)) return;
    if (this.entries.size >= 1024) throw new Error(t('CoBot 长期授权已满，请先撤销不用的授权'));
    const next = new Map(this.entries);
    next.set(k, { id: randomUUID(), botId, ...value, at: Date.now() });
    this.write(next);
  }

  revoke(botId, id) {
    const found = [...this.entries].find(([, item]) => item.botId === botId && item.id === id);
    if (!found) return null;
    const next = new Map(this.entries);
    next.delete(found[0]);
    this.write(next);
    return found[0];
  }

  write(next) {
    ensureAppDirs();
    writeFileAtomic(this.file, JSON.stringify([...next.values()], null, 2), 0o600);
    this.entries = next;
  }
}

module.exports = { CoBotGrants, scope, describe, key, acpScope, botScope };
