'use strict';

const fs = require('fs');
const path = require('path');
const { CODEX_HOME } = require('./paths.cjs');
const { stats: hookStats, inspect: hookInspect, pending: hookPending } = require('./hooks.cjs');
const { loadSettings, updateSettings } = require('./settings.cjs');

/*
 * One table that declares every place the agent can be extended, plus collectors
 * that report what is actually loaded.
 *
 * Why this exists: the extension points grew one at a time (MCP servers, skills,
 * hooks, native tools, a second engine), each with its own IPC handler and its own
 * UI. That works, but nobody can answer "what can this agent actually do right now"
 * without reading five files. Adding a surface should mean adding a row here and a
 * collector — not editing five call sites.
 *
 * `reload` says how a change takes effect:
 *   hot      the running engine picks it up
 *   restart  needs the engine process restarted
 *   none     informational only
 */

const SURFACES = [
  {
    id: 'mcp',
    label: 'MCP 连接器',
    where: 'config.toml · [mcp_servers]',
    reload: 'hot',
    hint: '外部工具服务，按需启动'
  },
  {
    id: 'skills',
    label: '技能',
    where: 'CODEX_HOME/skills + 应用内置',
    reload: 'hot',
    hint: '按需加载的说明书，不占常驻上下文'
  },
  {
    id: 'hooks',
    label: '钩子',
    where: 'config.toml · [hooks]',
    reload: 'restart',
    hint: '工具执行前后拦截，可改写模型看到的内容'
  },
  {
    id: 'native',
    label: '原生智能体',
    where: '工具服务下载目录',
    reload: 'none',
    hint: '第三方 Agent 二进制，注入 PATH 后可直接调用'
  },
  {
    id: 'engine',
    label: '引擎',
    where: 'codex 二进制 / Claude 原生引擎 / Gemini 原生工具集',
    reload: 'restart',
    hint: '决定 agent loop 跑在哪个进程里'
  }
];

class Capabilities {
  constructor({ engine, skills, nativeTools, claude, gemini }) {
    this.engine = engine;
    this.skills = skills;
    this.nativeTools = nativeTools;
    this.claude = claude;
    this.gemini = gemini;
  }

  get ready() {
    return Boolean(this.engine && this.engine.state && this.engine.state.status === 'ready');
  }

  /** Every surface with its live contents. Never throws: a broken surface is reported, not fatal. */
  async inventory() {
    const surfaces = [];
    for (const surface of SURFACES) {
      const row = { ...surface, status: 'unknown', count: 0, items: [], detail: '' };
      try {
        const collected = await this[`_${surface.id}`]();
        Object.assign(row, collected);
      } catch (err) {
        row.status = 'error';
        row.detail = err.message;
      }
      row.count = row.items.length;
      surfaces.push(row);
    }
    const total = surfaces.reduce((n, s) => n + s.count, 0);
    const broken = surfaces.filter((s) => s.status === 'error').length;
    return {
      surfaces,
      summary: {
        total,
        surfaces: surfaces.length,
        active: surfaces.filter((s) => s.count > 0).length,
        broken,
        engine: this.engine ? this.engine.state.status : 'stopped'
      }
    };
  }

  // ---- collectors ---------------------------------------------------------

  async _mcp() {
    if (!this.ready) return { status: 'idle', detail: '引擎未运行' };
    const res = await this.engine.request('mcpServerStatus/list', { detail: 'toolsAndAuthOnly', limit: 100 }, 60000);
    const items = (res.data || []).map((s) => ({
      name: s.name,
      status: s.runtimeStatus || 'unknown',
      tools: Object.keys(s.tools || {}).length,
      error: s.toolsError || ''
    }));
    const failed = items.filter((i) => i.error || /fail|error/i.test(i.status)).length;
    return {
      status: failed ? 'degraded' : items.length ? 'ok' : 'off',
      items,
      detail: failed ? `${failed} 个连接器异常` : items.length ? '' : '未配置连接器'
    };
  }

  async _skills() {
    if (!this.ready) return { status: 'idle', detail: '引擎未运行' };
    const list = await this.skills.list([]);
    const items = list.map((s) => ({ name: s.displayName || s.name, status: s.enabled ? 'ok' : 'off', category: s.category }));
    const enabled = items.filter((i) => i.status === 'ok').length;
    return {
      status: enabled ? 'ok' : 'off',
      items,
      detail: `${enabled}/${items.length} 已启用`
    };
  }

  async _hooks() {
    // codex skips hooks it does not trust, silently. `hooks/list` reports the
    // trust status per hook, so that is the source of truth — a declaration in
    // config.toml proves nothing on its own.
    let list = null;
    try {
      list = await hookInspect(this.engine, []);
    } catch (err) {
      return { status: 'error', detail: `读取钩子状态失败：${err.message}` };
    }

    if (!list) {
      // Engine down: report what is declared, and say it is unverified.
      let text = '';
      try {
        text = fs.readFileSync(path.join(CODEX_HOME, 'config.toml'), 'utf-8');
      } catch (_) {
        return { status: 'off', detail: '引擎未运行' };
      }
      return /^\[hooks\]/m.test(text)
        ? { status: 'idle', detail: '已写入配置，引擎启动后才能确认信任状态' }
        : { status: 'off', detail: '未配置钩子' };
    }

    const items = list.entries.map((h) => ({
      name: h.matcher && h.matcher !== '*' ? `${h.eventName} · ${h.matcher}` : h.eventName,
      status: h.trustStatus === 'trusted' || h.trustStatus === 'managed' ? 'ok' : 'off',
      // codex reports per-hook problems here (bad command, timeout, unreadable
      // source). Dropping it would leave "enabled but broken" looking healthy.
      note: h.statusMessage || ''
    }));
    const waiting = hookPending(list).map((h) => ({
      key: h.key,
      hash: h.currentHash,
      event: h.eventName,
      command: h.command || h.handlerType,
      status: h.trustStatus
    }));

    if (waiting.length) {
      return {
        status: 'idle',
        items,
        pending: waiting,
        detail: `${waiting.length} 个钩子待授权——授权前 codex 会跳过它们，而且不会报错`
      };
    }
    if (!items.length) return { status: 'off', detail: '未配置钩子' };

    const allow = loadSettings().hookAllow || [];
    const stats = hookStats();

    // Surface anything codex complained about; silence here is a lie by omission.
    const complaints = [...(list.errors || []).map((e) => e.message), ...(list.warnings || [])].filter(Boolean);
    const broken = items.filter((i) => i.note).length;
    if (complaints.length || broken) {
      return {
        status: 'degraded',
        items,
        allow,
        recent: stats.recent,
        detail: [broken ? `${broken} 个钩子报告异常` : '', ...complaints.slice(0, 2)].filter(Boolean).join('；')
      };
    }

    if (!stats.fired) return { status: 'idle', items, allow, recent: stats.recent, detail: '已授权，但还没有触发记录' };
    const parts = [`已触发 ${stats.fired} 次`];
    if (stats.spilled) parts.push(`落盘 ${stats.spilled}`);
    if (stats.blocked) parts.push(`拦截 ${stats.blocked}`);
    if (stats.last) parts.push(`最近 ${new Date(stats.last).toLocaleString('zh-CN')}`);
    return { status: 'ok', items, allow, recent: stats.recent, detail: parts.join(' · ') };
  }

  async _native() {
    if (!this.nativeTools) return { status: 'off', detail: '不可用' };
    const list = await this.nativeTools.list(false);
    const raw = Array.isArray(list) ? list : (list && list.tools) || [];
    const items = raw.map((t) => ({
      name: t.name || t.id,
      status: t.installed ? 'ok' : 'off',
      version: t.version || ''
    }));
    const installed = items.filter((i) => i.status === 'ok').length;
    return {
      status: installed ? 'ok' : 'off',
      items,
      detail: items.length ? `已安装 ${installed} / 共 ${items.length}` : '未安装'
    };
  }

  async _engine() {
    const state = this.engine ? this.engine.state : { status: 'stopped' };
    const items = [{ name: 'codex', status: state.status === 'ready' ? 'ok' : 'off' }];
    // Only list the second engine when it is actually carrying conversations;
    // otherwise the count reads as "two engines running" when only one is.
    if (this.claude) {
      let claudeThreads = 0;
      try {
        claudeThreads = this.claude.threadCount ? this.claude.threadCount() : 0;
      } catch (_) {}
      if (claudeThreads) items.push({ name: 'claude-native', status: 'ok' });
    }
    if (this.gemini) {
      let geminiThreads = 0;
      try {
        geminiThreads = this.gemini.threadCount ? this.gemini.threadCount() : 0;
      } catch (_) {}
      if (geminiThreads) items.push({ name: 'gemini-native', status: 'ok' });
    }
    return {
      status: state.status === 'ready' ? 'ok' : state.status === 'error' ? 'error' : 'off',
      items,
      detail: state.error ? String(state.error).split('\n')[0] : `状态：${state.status}`
    };
  }

  // ---- reload -------------------------------------------------------------

  /**
   * Apply a change on one surface. Returns what happened, including a before/after
   * count so a reload that silently dropped entries is visible instead of silent.
   */
  async reload(id) {
    const surface = SURFACES.find((s) => s.id === id);
    if (!surface) throw new Error(`未知能力面：${id}`);

    const before = await this.inventory();
    const beforeRow = before.surfaces.find((s) => s.id === id);
    const beforeCount = beforeRow ? beforeRow.count : 0;

    if (surface.reload === 'restart') {
      return {
        ok: false,
        needsRestart: true,
        before: beforeCount,
        message: `${surface.label}的改动需要重启引擎才能生效`
      };
    }

    let message = '';
    if (id === 'mcp') {
      if (!this.ready) return { ok: false, needsRestart: true, before: beforeCount, message: '引擎未运行' };
      await this.engine.request('config/mcpServer/reload', {}, 30000);
      message = '已重新加载连接器';
    } else if (id === 'skills') {
      if (!this.ready) return { ok: false, needsRestart: true, before: beforeCount, message: '引擎未运行' };
      await this.engine.request('skills/list', { cwds: [], forceReload: true }, 20000);
      message = '已重新扫描技能';
    } else {
      message = '该能力面无需重新加载';
    }

    const after = await this.inventory();
    const afterRow = after.surfaces.find((s) => s.id === id);
    const afterCount = afterRow ? afterRow.count : 0;
    const dropped = beforeCount > afterCount;

    return {
      ok: !dropped,
      before: beforeCount,
      after: afterCount,
      message: dropped ? `${message}，但条目从 ${beforeCount} 减到 ${afterCount}，请检查配置` : message,
      surfaces: after.surfaces
    };
  }

  /**
   * Approve exactly the hooks the user was shown. Only hashes that are pending
   * right now get written, so a hook whose command changes later needs a fresh
   * approval instead of inheriting trust from an older version.
   */
  async trustHooks() {
    const list = await hookInspect(this.engine, []);
    if (!list) throw new Error('引擎未运行，无法授权');
    const waiting = hookPending(list);
    if (!waiting.length) return { ok: true, count: 0, message: '没有待授权的钩子' };

    const trust = { ...(loadSettings().hookTrust || {}) };
    for (const h of waiting) trust[h.key] = h.currentHash;
    updateSettings({ hookTrust: trust });
    this.engine.writeConfig();
    await this.engine.restart();
    return { ok: true, count: waiting.length, message: `已授权 ${waiting.length} 个钩子，引擎已重启` };
  }

  /**
   * Add a command prefix to the guard's allowlist. No engine restart: the hook
   * re-reads config.json on every call.
   */
  allowCommand(prefix) {
    const clean = String(prefix || '').trim().replace(/\s+/g, ' ');
    if (!clean) throw new Error('命令不能为空');
    const list = [...(loadSettings().hookAllow || [])];
    if (!list.includes(clean)) list.push(clean);
    updateSettings({ hookAllow: list.slice(0, 100) });
    this.engine.writeConfig();
    return { ok: true, allow: list };
  }

  disallowCommand(prefix) {
    const list = (loadSettings().hookAllow || []).filter((v) => v !== prefix);
    updateSettings({ hookAllow: list });
    this.engine.writeConfig();
    return { ok: true, allow: list };
  }
}

module.exports = { Capabilities, SURFACES };
