'use strict';

/*
 * Spoken shortcuts that are safe to run without a model. Kept out of
 * screen-control.cjs so the driver path never contains an `open` launcher
 * (the component test guards that), while voice can still open a short,
 * reviewed app list.
 */

const { execFile, spawn } = require('child_process');
const fs = require('node:fs');
const path = require('node:path');
const { frontWindow } = require('./mcp/screen-scope.cjs');

// Deliberately excludes password managers, wallets, banking apps and Terminal.
const OPEN_APPS = [
  { re: /(?:google )?chrome|谷歌浏览器/i, name: 'Google Chrome', label: 'Chrome', aliases: ['chrome', 'google-chrome', 'google-chrome-stable'] },
  { re: /(?:mozilla )?firefox|火狐(?:浏览器)?/i, name: 'Firefox', label: 'Firefox', aliases: ['firefox-esr', 'org.mozilla.firefox'] },
  { re: /(?:microsoft )?edge(?:浏览器)?/i, name: 'Microsoft Edge', label: 'Edge', aliases: ['msedge', 'microsoft-edge', 'microsoft-edge-stable'] },
  { re: /safari/i, name: 'Safari', label: 'Safari' },
  { re: /微信|wechat/i, name: 'WeChat', label: '微信', aliases: ['Weixin', 'com.tencent.WeChat'] },
  { re: /finder|访达/i, name: 'Finder', label: 'Finder' },
  { re: /vs ?code|visual studio code/i, name: 'Visual Studio Code', label: 'VS Code', aliases: ['Code'] },
  { re: /(?:文件)?资源管理器|文件管理器|file (?:explorer|manager)/i, name: 'File Manager', label: '文件管理器',
    aliases: ['explorer', 'nautilus', 'org.gnome.Nautilus', 'dolphin', 'org.kde.dolphin', 'thunar'], mac: 'Finder' },
  { re: /计算器|calculator/i, name: 'Calculator', label: '计算器',
    aliases: ['calc', 'CalculatorApp', 'gnome-calculator', 'org.gnome.Calculator', 'kcalc'] },
  { re: /记事本|notepad/i, name: 'Notepad', label: '记事本', aliases: ['gedit', 'gnome-text-editor', 'org.gnome.TextEditor', 'kate'], mac: 'TextEdit' },
  { re: /备忘录|notes/i, name: 'Notes', label: '备忘录' },
  { re: /日历|calendar/i, name: 'Calendar', label: '日历' }
];

// Whole-utterance match only: a polite prefix, one open/switch verb, a
// whitelisted app alias and optional trailing filler. Anything else ("打开微信
// 搜索消息") keeps its extra words and falls through to a normal transcript.
const OPEN_VERB = '(?:切换到|切到|打开一下|去一下|回一下|看一下|回到|返回|打开|看看|看下|看|去|到|回)';
const OPEN_PREFIX = '(?:(?:请帮我|帮我|请|麻烦)\\s*)?';
const OPEN_TAIL = '(?:吧|一下|下|页面|窗口|看看|呀|啊|呢|呗)*';
const OPEN_PATTERN = new RegExp(`^(?:${OPEN_PREFIX}${OPEN_VERB}\\s*|(?:please\\s+)?(?:open|switch to)\\s+)(.+)$`, 'i');
const OPEN_WHOLE = OPEN_APPS.map((entry) => new RegExp(`^(?:${entry.re.source})\\s*${OPEN_TAIL}$`, 'i'));

function openAppCommand(text) {
  const m = OPEN_PATTERN.exec(String(text || '').trim());
  if (!m) return null;
  const target = m[1].trim();
  if (!target) return null;
  const index = OPEN_WHOLE.findIndex((re) => re.test(target));
  if (index < 0) return null;
  const app = OPEN_APPS[index];
  return { tool: 'open_app', app: app.name, action: `打开 ${app.label}` };
}

/** A strict phrase -> action map; everything else must stay a transcript. */
function parseQuickCommand(text) {
  const raw = String(text || '').trim().replace(/[。！？!?,，.\s]+$/g, '');
  if (!raw || raw.length > 40) return null;
  const open = openAppCommand(raw);
  if (open) return open;
  const t = raw.toLowerCase().replace(/^(?:请帮我|帮我|请|麻烦|please\s+)\s*/, '');
  // Keep the count inside a single targeted driver action. A small adjustment
  // must not send PageDown and move an entire screen away from the target.
  const scroll = /^再?(?:(?:向|往)?([上下])(?:滚动?|滑动?|翻)(?:([一二两三123])页|一下|(一点点?|一小点))?|([上下])一页)$/.exec(t);
  const english = /^(?:scroll|page)\s+(up|down)(?:\s+(?:([123])\s+pages?|a (little|bit)))?$/.exec(t);
  if (scroll || english) {
    const direction = (scroll ? (scroll[1] || scroll[4]) === '下' : english[1] === 'down') ? 'down' : 'up';
    const count = scroll?.[2] || english?.[2];
    const amount = ({ 一: 1, 二: 2, 两: 2, 三: 3 })[count] || Number(count) || 1;
    const by = scroll?.[3] || english?.[3] ? 'line' : 'page';
    const action = direction === 'down' ? '向下滚动' : '向上滚动';
    return { tool: 'scroll', args: { direction, by, amount }, action: amount > 1 ? `${action} ${amount} 页` : action };
  }
  if (/^(?:(?:按|敲|press)\s*)?(?:回车键?|enter|return)$/.test(t)) {
    return { tool: 'press_key', args: { key: 'return' }, action: '回车' };
  }
  if (/^(?:(切换|切到下一个|下一个)(窗口|应用)|switch (window|app)|cmd[+ -]?tab)$/.test(t)) {
    return { tool: 'press_key', args: { key: 'tab', modifiers: ['command'] }, action: '切换窗口', macOnly: true };
  }
  if (/^(?:最小化(?:当前窗口)?|minimize)$/.test(t)) {
    return { tool: 'press_key', args: { key: 'm', modifiers: ['command'] }, action: '最小化', macOnly: true };
  }
  if (/^(?:全屏|fullscreen)$/.test(t)) {
    return { tool: 'press_key', args: { key: 'f', modifiers: ['control', 'command'] }, action: '全屏', macOnly: true };
  }
  if (/^(?:(?:按|敲|press)\s*)?(?:esc|escape|退出键)$/.test(t)) {
    return { tool: 'press_key', args: { key: 'escape' }, action: 'Esc' };
  }
  if (/^(?:(?:按|敲|press)\s*)?(?:tab|制表键)$/.test(t)) {
    return { tool: 'press_key', args: { key: 'tab' }, action: 'Tab' };
  }
  if (/^(?:(?:按|敲|press)\s*)?(?:空格键?|space)$/.test(t)) {
    return { tool: 'press_key', args: { key: 'space' }, action: '空格' };
  }
  // Editing shortcuts. `primary` is Command on macOS and Control elsewhere,
  // resolved by the caller so this stays a pure phrase -> action map.
  const edit = [
    [/^(复制|拷贝|copy)$/i, 'c', '复制'],
    [/^(粘贴|paste)$/i, 'v', '粘贴'],
    [/^(剪切|cut)$/i, 'x', '剪切'],
    [/^(撤销|undo)$/i, 'z', '撤销'],
    [/^(重做|redo)$/i, 'z', '重做', ['shift']],
    [/^(全选|select all)$/i, 'a', '全选'],
    [/^(保存|save)$/i, 's', '保存'],
    [/^(查找|搜索|find)$/i, 'f', '查找']
  ];
  for (const [re, key, action, extra] of edit) {
    if (re.test(t)) {
      return { tool: 'press_key', args: { key, modifiers: ['primary', ...(extra || [])] }, action };
    }
  }
  if (/^(新建标签页|新标签页|new tab)$/i.test(t)) {
    return { tool: 'press_key', args: { key: 't', modifiers: ['primary'] }, action: '新建标签页' };
  }
  if (/^(关闭标签页|关闭窗口|close( tab| window)?)$/i.test(t)) {
    return { tool: 'press_key', args: { key: 'w', modifiers: ['primary'] }, action: '关闭标签页' };
  }
  const arrow = /^(?:(?:按|敲)?([上下左右])方向键|arrow\s*(up|down|left|right))$/.exec(t);
  if (arrow) {
    const map = { 上: 'up', 下: 'down', 左: 'left', 右: 'right', up: 'up', down: 'down', left: 'left', right: 'right' };
    const key = map[arrow[1] || arrow[2]];
    return { tool: 'press_key', args: { key }, action: `${key} 方向键` };
  }
  return null;
}

// Never search the project directory or pass spoken words to a shell.
// Missing apps and nonstandard installations stay on the model path.
const WINDOWS_APPS = {
  'File Manager': ['SystemRoot/explorer.exe'],
  Calculator: ['SystemRoot/System32/calc.exe'],
  Notepad: ['SystemRoot/System32/notepad.exe'],
  'Google Chrome': ['ProgramFiles/Google/Chrome/Application/chrome.exe', 'LOCALAPPDATA/Google/Chrome/Application/chrome.exe'],
  'Microsoft Edge': ['ProgramFiles(x86)/Microsoft/Edge/Application/msedge.exe', 'ProgramFiles/Microsoft/Edge/Application/msedge.exe'],
  Firefox: ['ProgramFiles/Mozilla Firefox/firefox.exe'],
  'Visual Studio Code': ['LOCALAPPDATA/Programs/Microsoft VS Code/Code.exe', 'ProgramFiles/Microsoft VS Code/Code.exe'],
  WeChat: ['ProgramFiles/Tencent/Weixin/Weixin.exe', 'ProgramFiles(x86)/Tencent/WeChat/WeChat.exe']
};
const LINUX_APPS = {
  'File Manager': ['nautilus', 'dolphin', 'thunar'],
  Calculator: ['gnome-calculator', 'kcalc'],
  Notepad: ['gnome-text-editor', 'gedit', 'kate'],
  'Google Chrome': ['google-chrome-stable', 'google-chrome'],
  'Microsoft Edge': ['microsoft-edge-stable', 'microsoft-edge'],
  Firefox: ['firefox', 'firefox-esr'],
  'Visual Studio Code': ['code'],
  WeChat: ['wechat', 'weixin']
};

function appPaths(name, platform, env) {
  if (!OPEN_APPS.some((entry) => entry.name === name)) return [];
  if (platform === 'linux') return (LINUX_APPS[name] || []).map((exe) => '/usr/bin/' + exe);
  if (platform !== 'win32') return [];
  return (WINDOWS_APPS[name] || []).flatMap((entry) => {
    const [key, ...parts] = entry.split('/');
    const base = env[key];
    return base && /^[a-z]:[\\/]/i.test(base) ? [path.win32.join(base, ...parts)] : [];
  });
}

async function openApp(name, { platform = process.platform, current = () => true, allowed = () => true } = {}) {
  const app = OPEN_APPS.find((entry) => entry.name === name);
  if (!app) return false;
  if (platform === 'darwin') {
    const target = app.mac || app.name;
    if (!current() || !allowed(target)) throw new Error('Unavailable target');
    return new Promise((resolve, reject) => {
      execFile('/usr/bin/open', ['-a', target], { timeout: 3000, windowsHide: true }, (err) => (err ? reject(err) : resolve(true)));
    });
  }
  for (const exe of appPaths(name, platform, process.env)) {
    const file = await fs.promises.stat(exe).catch(() => null);
    if (!file?.isFile()) continue;
    if (!current() || !allowed(exe)) throw new Error('Unavailable target');
    return new Promise((resolve, reject) => {
      const child = spawn(exe, [], { cwd: path.dirname(exe), stdio: 'ignore', detached: true });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(true); });
    });
  }
  return false;
}

// Keep context-dependent keys (especially Return, Space and paste) on the
// model path. A foreground app may have a confirmation dialog or a chat open.
const NAVIGATION = new Set(['up', 'down', 'left', 'right', 'tab']);

function createExecutor({ snapshot, ready, call, allowed, launch = openApp, platform = process.platform }) {
  return async (cmd) => {
    const fallback = { handled: false };
    const blocked = { handled: false, blocked: true };
    const current = () => {
      const s = snapshot();
      return s.mode === 'takeover' && s.state === 'running' && s.revision === cmd.revision;
    };
    if (!current()) return blocked;
    if (cmd.tool === 'open_app') {
      const app = OPEN_APPS.find((entry) => entry.name === cmd.app);
      if (!app || !allowed(app.name) || !allowed(app.label)) return blocked;
      try {
        if (platform !== 'darwin' && ready()) {
          const list = await call('list_windows', { on_screen_only: true });
          if (!current()) return blocked;
          const windows = list?.structuredContent?.windows ?? list?.windows;
          if (list?.isError || !Array.isArray(windows)) return fallback;
          const names = [app.name, app.label, ...(app.aliases || [])].map((s) => s.toLowerCase());
          const matches = windows.filter((w) => w?.is_on_screen && w.kind !== 'window_sharing_indicator' &&
            names.includes(String(w.app_name || '').trim().replace(/\.(?:exe|desktop)$/i, '').toLowerCase()));
          if (matches.length) {
            const target = frontWindow(matches);
            if (!target || !allowed(target.app_name)) return blocked;
            const { pid, window_id } = target;
            const result = await call('bring_to_front', { pid, window_id });
            const state = result?.structuredContent ?? result;
            if (!current() || !state || result.isError || state.code || state.interrupted || state.effect === 'refused' ||
                state.landed_on_target === false || (state.window_id != null && state.window_id !== window_id) ||
                !(state.landed_on_target || state.window_id === window_id || state.effect === 'confirmed')) return blocked;
            return { handled: true, action: cmd.action };
          }
        }
        if (await launch(cmd.app, { platform, current, allowed }) === false) return fallback;
        if (!current()) return blocked;
        return { handled: true, action: cmd.action };
      } catch (_) { return blocked; }
    }
    if (cmd.tool === 'press_key' && (!NAVIGATION.has(cmd.args.key) || cmd.args.modifiers)) return fallback;
    if (!ready()) return fallback;
    const list = await call('list_windows', { on_screen_only: true });
    if (!current()) return blocked;
    const windows = list?.structuredContent?.windows ?? list?.windows;
    if (list?.isError || !Array.isArray(windows)) return fallback;
    const target = frontWindow(windows);
    if (!target || !allowed(target.app_name)) return blocked;
    const args = { ...cmd.args, pid: target.pid, window_id: target.window_id, delivery_mode: 'foreground' };
    if (platform === 'darwin') args.post_action_wait = 'none';
    // The driver may already have delivered the input when its reply is lost.
    // Never replay an uncertain write through a second route.
    const result = await call(cmd.tool, args);
    const state = result?.structuredContent ?? result;
    // 0.73.7 publishes effect/route/delivery in place of the old path field.
    // The HUD reports dispatch only, never an unverified change to the page.
    if (!current() || !state || result.isError || state.interrupted || state.dispatched === false ||
        state.code || state.error || state.delivery?.delivered_count === 0 ||
        (state.effect && !['confirmed', 'unverifiable'].includes(state.effect)) ||
        !(state.path || state.dispatched || state.verified || state.effect === 'confirmed' ||
          (state.effect === 'unverifiable' && state.delivery?.mode === 'foreground'))) return blocked;
    return { handled: true, action: cmd.action, app: target.app_name };
  };
}

module.exports = { OPEN_APPS, openAppCommand, parseQuickCommand, openApp, appPaths, createExecutor };
