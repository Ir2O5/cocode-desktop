'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { botHome, SHARED, privateDir } = require('./cobot-files.cjs');

const sharedFile = path.join(path.dirname(SHARED), 'ACTIVITY.md');
const ownFile = (id) => path.join(botHome(id), 'ACTIVITY.md');
const stamp = (key) => createHash('sha256').update(key).digest('hex');
const safe = (value, length = 120) => String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, length);
const md = (s) => safe(s, 540).replace(/([\\`*_{}[\]()<>#!|])/g, '\\$1');
const PROXY_LABELS = Object.freeze({
  workspaceRead: '读取工作文件夹', workspaceEdit: '修改工作文件夹', shell: '在工作文件夹运行命令', mail: '读取或起草邮件'
});
function excerpt(text) {
  if (typeof text !== 'string' || /-----BEGIN [^-]*PRIVATE KEY|(?:password|passwd|secret|api[-_ ]?key|token|令牌|密码|密钥|验证码|口令)\s*[:=：]|bearer\s+\S|(?:sk-|gh[pousr]_|xox[baprs]-)[a-z\d_-]{10}/i.test(text)) return '';
  return safe(text, 320);
}

// The JSON stores remain authoritative. Markdown is an append-only local view:
// retries/restarts fill missing entries, never ingest user-edited Markdown as instructions.
class ActivityJournal {
  constructor(lookup) {
    this.lookup = lookup;
    this.docs = new Map();
    this.recent = new Map();
  }

  doc(file, fn) {
    let fd;
    try {
      privateDir(path.dirname(file));
      const flags = fs.constants;
      fd = fs.openSync(file, flags.O_RDWR | flags.O_APPEND | flags.O_CREAT | (flags.O_NOFOLLOW || 0), 0o600);
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || fs.lstatSync(file).isSymbolicLink()) throw new Error('Invalid activity journal');
      let ids = this.docs.get(file);
      if (!ids) {
        const old = fs.readFileSync(fd, 'utf8');
        ids = new Set([...old.matchAll(/<!-- cobot:([a-f0-9]{64}) -->$/gm)].map((m) => m[1]));
        if (!old) fs.writeSync(fd, file === sharedFile ? '# CoBot 共享行为历史\n\n' : '# 我的行为历史\n\n');
        this.docs.set(file, ids);
      }
      fn?.(fd, ids);
    } catch (err) {
      // A failed derived log must not make a successfully posted message look
      // unsent. The next startup repairs it from the authoritative JSON stores.
      if (!this.writeWarning) console.warn('[cobot] Activity Markdown could not be updated:', err.code || 'invalid file');
      this.writeWarning = true;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  ensure(id) {
    const file = id ? ownFile(id) : sharedFile;
    if (!this.docs.has(file)) this.doc(file);
  }

  name(id) { return safe(this.lookup(id)?.name || id); }

  add({ key, at, actors, action, detail = '' }) {
    if (!key || !Number.isFinite(at) || !action) return;
    const date = new Date(at);
    if (!Number.isFinite(date.getTime())) return;
    const iso = date.toISOString();
    const unique = [...new Set(actors.filter(Boolean))];
    const actor = unique.length ? unique.map((id) => `${this.name(id)} (${safe(id)})`).join('、') : '用户';
    const hash = stamp(key);
    for (const id of [null, ...unique]) {
      const file = id ? ownFile(id) : sharedFile;
      const text = `${actor} · ${action}${id && detail ? ` · ${detail}` : ''}`;
      const rows = this.recent.get(file) || [];
      if (!rows.some((r) => r.hash === hash)) {
        rows.push({ hash, at, text });
        if (rows.length > 80) rows.shift();
        this.recent.set(file, rows);
      }
      if (this.docs.get(file)?.has(hash)) continue;
      const line = `- ${iso} · ${md(text)} <!-- cobot:${hash} -->\n`;
      if (this.batch) {
        if (!this.batch.has(file)) this.batch.set(file, new Map());
        this.batch.get(file).set(hash, line);
      } else this.flush(file, [[hash, line]]);
    }
  }

  query(id) { return (this.recent.get(id ? ownFile(id) : sharedFile) || []).slice(-30).map(({ at, text }) => ({ at, text })); }

  flush(file, lines) {
    this.doc(file, (fd, seen) => {
      const fresh = [...lines].filter(([hash]) => !seen.has(hash));
      if (!fresh.length) return;
      fs.writeFileSync(fd, fresh.map(([, line]) => line).join(''));
      for (const [hash] of fresh) seen.add(hash);
    });
  }

  backfill(records) {
    this.batch = new Map();
    try {
      records.sort((a, b) => (a.at || 0) - (b.at || 0)).forEach((row) => this.add(row));
      for (const [file, lines] of this.batch) this.flush(file, lines);
    } finally { this.batch = null; }
  }

  group(group, m) {
    return { key: `group:${group.id}:${m.id}`, at: m.at, actors: [m.senderId],
      action: `在群「${safe(group.name)}」(${safe(group.id)}) 发言`, detail: excerpt(m.text) };
  }
  groupCreated(g) {
    return { key: `group-created:${g.id}`, at: g.createdAt, actors: g.createdBy ? [g.createdBy] : [],
      action: `创建群「${safe(g.name)}」(${safe(g.id)})` };
  }
  dm(id, m) {
    const action = { assistant: '已回复用户', user: '收到用户私聊', error: '私聊回复未完成' }[m.role];
    return { key: m.id && `dm:${id}:${m.id}`, at: m.at, actors: [id], action };
  }
  peer(chat, end = false) {
    return { key: `peer:${chat.id}:${end ? chat.status : 'start'}`, at: end ? chat.finishedAt : chat.at,
      actors: [chat.from.id, chat.to.id], action: !end ? '发起同事私聊' :
        chat.noReply ? '同事私聊选择不回复' : chat.status === 'completed' ? '同事私聊已结束' : '同事私聊未完成' };
  }
  event(e) {
    const action = { persona: '更新了人设（SOUL.md）', memory: '更新了记忆', rules: '更新了工作规则', compact: '压缩了上下文',
      managementGrant: e.granted ? '用户授予了 CoBot 管理权限' : '用户撤销了 CoBot 管理权限',
      managementChange: `由 CoBot 管理员维护：${safe(e.action)}`,
      groupFailure: `未能在群「${safe(e.groupName)}」完成回复`,
      groupSettings: `更新群「${safe(e.groupName)}」的设置`,
      groupInvitation: `加入群「${safe(e.groupName)}」`,
      taskAssignment: `收到任务指派「${safe(e.name)}」`,
      workAssignment: `管理员「${safe(e.assignerName)}」指派工作（${safe(e.status)}）`,
      proxyApproval: `管理员「${safe(e.adminName)}」代批了「${safe(PROXY_LABELS[e.category] || e.category)}」`,
      proxySetting: `更新指派代批范围`,
      createColleague: `管理员创建了同事「${safe(e.name)}」`,
      task: `创建任务「${safe(e.name)}」`, taskRun: `任务「${safe(e.name)}」：${safe(e.status)}` }[e.kind];
    return { key: `event:${e.id}`, actors: [e.botId, e.managerId], at: e.at, action };
  }
}
module.exports = { ActivityJournal, excerpt, ownFile, sharedFile };
