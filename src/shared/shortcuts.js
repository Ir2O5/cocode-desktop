'use strict';

/*
 * Keyboard shortcuts: one table, three platforms.
 *
 * Every shortcut is declared once here with a platform-neutral default. The main
 * process renders it into the application menu (display only — `registerAccelerator:
 * false`, so the renderer owns the behaviour and a user's remap takes effect without
 * a menu rebuild race), and the renderer matches keydown against the same table.
 *
 * Defaults follow what people already know from the tools they use every day:
 *   ⌘/Ctrl+N new conversation      ⌘/Ctrl+, settings        ⌘/Ctrl+B sidebar
 *   ⌘/Ctrl+F find in conversation  ⌘/Ctrl+K command palette ⌘/Ctrl+⇧+D changes
 *   ⌘/Ctrl+O add folder            ⌘/Ctrl+/ shortcuts       Esc stop / close
 * macOS uses ⌘ and has no AltGr quirks; Windows and Linux use Ctrl. The table
 * stores modifiers symbolically (`mod`, `shift`, `alt`) so a single definition
 * works everywhere, including the keyboard layout differences between them.
 */

const MOD = 'mod';

/** Actions the app can bind. `id` is stable — it is what settings store. */
const ACTIONS = [
  { id: 'new-thread', label: '新建会话', group: 'session', default: [MOD, 'N'] },
  { id: 'find', label: '在对话中搜索', group: 'session', default: [MOD, 'F'] },
  { id: 'search-threads', label: '搜索会话', group: 'session', default: [MOD, 'K'] },
  { id: 'settings', label: '打开设置', group: 'session', default: [MOD, ','] },
  { id: 'add-project', label: '添加工作文件夹', group: 'session', default: [MOD, 'O'] },
  { id: 'toggle-sidebar', label: '收起 / 展开侧边栏', group: 'view', default: [MOD, 'B'] },
  { id: 'toggle-panel', label: '收起 / 展开右侧面板', group: 'view', default: [MOD, 'alt', 'B'] },
  { id: 'toggle-diff', label: '查看本次改动', group: 'view', default: [MOD, 'shift', 'D'] },
  { id: 'open-outputs', label: '本会话生成的文件', group: 'view', default: [MOD, 'shift', 'O'] },
  { id: 'toggle-think', label: '展开 / 折叠思考过程', group: 'view', default: [MOD, 'shift', 'T'] },
  { id: 'scroll-bottom', label: '跳到最新消息', group: 'view', default: [MOD, 'shift', 'B'] },
  { id: 'stop', label: '停止当前任务', group: 'run', default: [MOD, '.'] },
  { id: 'focus-composer', label: '回到输入框', group: 'run', default: [MOD, 'L'] },
  { id: 'shortcut-help', label: '快捷键一览', group: 'run', default: [MOD, '/'] }
];

const BY_ID = new Map(ACTIONS.map((a) => [a.id, a]));

// Keys that need a name in the UI but are typed differently in a keydown event.
const KEY_LABEL = {
  ',': ',', '.': '.', '/': '/', '\\': '\\', '[': '[', ']': ']', ';': ';', "'": "'",
  '`': '`', '-': '-', '=': '=', ' ': 'Space', Escape: 'Esc', Enter: 'Enter',
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Backspace: '⌫',
  Delete: 'Del', Tab: 'Tab'
};

/** Normalise one binding (array or "mod+shift+d") to an array of lowercase parts. */
function normalizeBinding(value) {
  let parts;
  if (Array.isArray(value)) parts = value.map((v) => String(v).trim()).filter(Boolean);
  else if (typeof value === 'string') parts = value.split('+').map((v) => v.trim()).filter(Boolean);
  else return null;
  if (!parts.length) return null;
  const mods = new Set();
  let key = null;
  for (const raw of parts) {
    const p = raw.toLowerCase();
    if (p === 'mod' || p === 'cmdorctrl' || p === 'cmd' || p === 'meta' || p === 'command') mods.add('mod');
    else if (p === 'ctrl' || p === 'control') mods.add('ctrl');
    else if (p === 'shift') mods.add('shift');
    else if (p === 'alt' || p === 'option') mods.add('alt');
    else key = raw.length === 1 ? raw.toLowerCase() : raw;
  }
  if (!key) return null;
  // `mod` means ⌘ on macOS and Ctrl elsewhere; an explicit `ctrl` is kept apart so
  // ⌘-shortcuts do not collide with a Ctrl binding on macOS.
  const out = [];
  if (mods.has('mod')) out.push('mod');
  if (mods.has('ctrl')) out.push('ctrl');
  if (mods.has('alt')) out.push('alt');
  if (mods.has('shift')) out.push('shift');
  out.push(key);
  return out;
}

/** Stable string used as a map key and for conflict detection. */
function bindingKey(binding) {
  const b = normalizeBinding(binding);
  return b ? b.join('+') : '';
}

/** Bindings for one action: the user's override, else the platform default. */
function bindingFor(actionId, overrides) {
  const action = BY_ID.get(actionId);
  if (!action) return null;
  const custom = overrides && overrides[actionId];
  return normalizeBinding(custom) || normalizeBinding(action.default);
}

/** Every action with its effective binding, in menu order. */
function resolved(overrides) {
  return ACTIONS.map((a) => ({ ...a, binding: bindingFor(a.id, overrides) }));
}

/** Two actions sharing a binding — the settings page warns instead of silently dropping one. */
function conflicts(overrides) {
  const seen = new Map();
  const out = [];
  for (const item of resolved(overrides)) {
    const key = bindingKey(item.binding);
    if (!key) continue;
    if (seen.has(key)) out.push([seen.get(key), item.id]);
    else seen.set(key, item.id);
  }
  return out;
}

/** "⌘⇧D" on macOS, "Ctrl+Shift+D" on Windows and Linux. */
function formatBinding(binding, platform) {
  const b = normalizeBinding(binding);
  if (!b) return '';
  const mac = platform === 'darwin';
  const mods = [];
  for (const p of b.slice(0, -1)) {
    if (p === 'mod') mods.push(mac ? '⌘' : 'Ctrl');
    else if (p === 'ctrl') mods.push(mac ? '⌃' : 'Ctrl');
    else if (p === 'alt') mods.push(mac ? '⌥' : 'Alt');
    else if (p === 'shift') mods.push(mac ? '⇧' : 'Shift');
  }
  const key = b[b.length - 1];
  const label = KEY_LABEL[key] || (key.length === 1 ? key.toUpperCase() : key);
  return mac ? `${mods.join('')}${label}` : [...mods, label].join('+');
}

/** Electron accelerator string, for the application menu. */
function accelerator(binding) {
  const b = normalizeBinding(binding);
  if (!b) return '';
  const parts = b.slice(0, -1).map((p) => (p === 'mod' ? 'CmdOrCtrl' : p === 'ctrl' ? 'Ctrl' : p === 'alt' ? 'Alt' : 'Shift'));
  const key = b[b.length - 1];
  const named = { ' ': 'Space', escape: 'Escape', enter: 'Enter', ',': ',', '.': '.', '/': '/', '\\': '\\' }[key.toLowerCase()] || key;
  return [...parts, key.length === 1 ? named.toUpperCase() : named].join('+');
}

/** Does a keydown event match this binding? */
function matches(event, binding, platform) {
  const b = normalizeBinding(binding);
  if (!b) return false;
  const mac = platform === 'darwin';
  const key = b[b.length - 1];
  const wantShift = b.includes('shift');
  const wantAlt = b.includes('alt');
  const wantMod = b.includes('mod');
  const wantCtrl = b.includes('ctrl');
  // On macOS `mod` is ⌘ and Ctrl is a separate modifier; elsewhere both are Ctrl.
  const primary = mac ? event.metaKey : event.ctrlKey;
  const secondary = mac ? event.ctrlKey : false;
  if (wantMod !== Boolean(primary)) return false;
  if (wantCtrl !== Boolean(secondary)) return false;
  if (wantAlt !== Boolean(event.altKey)) return false;
  if (wantShift !== Boolean(event.shiftKey)) return false;
  const pressed = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const wanted = key.length === 1 ? key.toLowerCase() : key;
  return pressed === wanted || event.code === `Key${wanted.toUpperCase()}` || event.code === `Digit${wanted}`;
}

const API = { ACTIONS, normalizeBinding, bindingKey, bindingFor, resolved, conflicts, formatBinding, accelerator, matches };
// Shared by the main process (require) and the renderer (plain script tag), so a
// remap cannot drift between the menu and the key handler.
if (typeof module !== 'undefined' && module.exports) module.exports = API;
if (typeof window !== 'undefined') window.Shortcuts = API;
