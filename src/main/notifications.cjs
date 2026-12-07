'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { EventEmitter } = require('events');
const { Notification, app, shell } = require('electron');
const { CONFIG_DIR, ensureDir, writeFileAtomic } = require('./paths.cjs');
const { t } = require('./i18n.cjs');
const { bannerDropped } = require('./notification-evidence.cjs');

/**
 * Bytes of notification payload macOS has stored for this bundle, or null when
 * the database cannot be read.
 *
 * This is the only evidence about delivery the app can get. The previous version
 * of this file guessed from the code signature instead: it assumed an ad-hoc
 * signed build never gets banners and skipped `Notification` entirely. On this
 * machine that guess was simply wrong — banners appear fine — so the app played a
 * sound and posted nothing, which is exactly the "only the sound" bug.
 */
function deliveredBytes() {
  if (process.platform !== 'darwin') return null;
  const id = bundleId();
  if (!/^[\w.-]+$/.test(id)) return null;
  const db = path.join(os.homedir(), 'Library/Group Containers/group.com.apple.usernoted/db2/db');
  try {
    const out = execFileSync('/usr/bin/sqlite3', ['-readonly', db,
      `select coalesce(length((select d.list from delivered d join app a on a.app_id=d.app_id where a.identifier='${id}')),0);`
    ], { encoding: 'utf-8', timeout: 3000 }).trim();
    return Number(out) || 0;
  } catch (_) {
    return null;
  }
}

/*
 * Notification centre: one history shared by the bell in the title bar and the
 * macOS/Windows system notifications. Entries are persisted so they survive a
 * restart; the system banner is only used when the window is not in front, which
 * keeps a visible app from double-notifying.
 */

const STORE_FILE = path.join(CONFIG_DIR, 'notifications.json');
const MAX_ENTRIES = 200;
// How long the scripted fallback is trusted after one confirmed miss. A
// permanent switch meant a single bad reading silenced real banners forever
// (and kept the extra afplay for the rest of the session); five minutes is
// not enough for a long task, hence ten.
const SCRIPTED_TTL_MS = 10 * 60 * 1000;
const KINDS = new Set(['success', 'error', 'approval', 'info', 'automation']);

/** Bundle id macOS files notifications under: the running bundle's own id. */
let bundleIdCache = null;
function bundleId() {
  if (bundleIdCache) return bundleIdCache;
  try {
    const exe = app.getPath('exe');
    const plist = path.resolve(path.dirname(exe), '..', 'Info.plist');
    const id = execFileSync('defaults', ['read', plist, 'CFBundleIdentifier'], { encoding: 'utf-8', timeout: 3000 }).trim();
    if (id) {
      bundleIdCache = id;
      return id;
    }
  } catch (_) {}
  try {
    bundleIdCache = require('../../package.json').build.appId || 'com.cocode.desktop';
  } catch (_) {
    bundleIdCache = 'com.cocode.desktop';
  }
  return bundleIdCache;
}

const KIND_SETTING = {
  success: 'onComplete',
  error: 'onError',
  approval: 'onApproval',
  automation: 'onAutomation',
  info: null
};

class Notifications extends EventEmitter {
  /**
   * @param {{getSettings: () => object, isFocused: () => boolean, onClick?: (threadId: string|null) => void}} opts
   */
  constructor({ getSettings, isFocused, onClick }) {
    super();
    this.getSettings = getSettings;
    this.isFocused = isFocused;
    this.onClick = onClick || (() => {});
    this.readMark = 0;
    this.entries = this._read();
    this.accountEntries = [];
    this.seq = 0;
    // Until the database proves a banner was dropped, use the system path.
    this._scriptedUntil = 0;
    // Persist the new shape right away: until it is written, `readMark` lives
    // only in memory and a crash would leave the old array in place.
    this._write();
  }

  _read() {
    try {
      const raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf-8'));
      // The file used to be a bare array; it now also carries `readMark`, the
      // timestamp everything up to which has been read. Reading both shapes means
      // an existing profile keeps its history instead of starting empty.
      const list = Array.isArray(raw) ? raw : Array.isArray(raw && raw.entries) ? raw.entries : [];
      this.readMark = Number(raw && raw.readMark) || 0;
      // An entry that carries no `read` flag predates the flag and is older than
      // the mark, so it counts as read. Entries that do carry one are taken at
      // their word — the mark is a fallback for old files, not an override, so a
      // notification the user has not opened cannot be swallowed by it.
      const mark = Number(this.readMark) || 0;
      return list
        .filter((e) => e && typeof e.id === 'string')
        .map((e) => (e.read === undefined && mark && (e.createdAt || 0) <= mark ? { ...e, read: true } : e))
        .slice(0, MAX_ENTRIES);
    } catch (_) {
      return [];
    }
  }

  _write() {
    try {
      ensureDir(CONFIG_DIR);
      const payload = { readMark: this.readMark || 0, entries: this.entries.slice(0, MAX_ENTRIES) };
      writeFileAtomic(STORE_FILE, JSON.stringify(payload, null, 2), 0o600);
    } catch (err) {
      console.error('[notifications] could not save:', err.message);
    }
    this._badge();
  }

  _badge() {
    try {
      if (process.platform === 'darwin') app.setBadgeCount(this.unread());
    } catch (_) {}
  }

  _settings() {
    const s = this.getSettings() || {};
    return { ...defaults(), ...(s.notifications || {}) };
  }

  list() {
    return this.accountEntries.length
      ? [...this.accountEntries, ...this.entries].sort((a, b) => b.createdAt - a.createdAt)
      : this.entries;
  }

  setAccountEntries(entries) {
    this.accountEntries = entries;
    this._badge();
    this.emit('changed', this.list());
  }

  unread() {
    return this.list().filter((e) => !e.read).length;
  }

  /**
   * Record a notification and, when allowed, show the system banner.
   * @param {{kind?: string, title: string, body?: string, threadId?: string|null, system?: boolean, silent?: boolean}} input
   */
  push(input) {
    const cfg = this._settings();
    const kind = KINDS.has(input.kind) ? input.kind : 'info';
    const entry = {
      id: `${Date.now().toString(36)}-${(this.seq++).toString(36)}`,
      kind,
      title: String(input.title || ''),
      body: String(input.body || ''),
      threadId: input.threadId || null,
      // Optional anchor inside the conversation (a turn id). Kept on the entry so
      // clicking an old notification still lands on the message that caused it.
      turnId: input.turnId ? String(input.turnId) : null,
      createdAt: Date.now(),
      read: false
    };
    if (!entry.title) return null;
    // The same event must never produce a second unread entry.
    //
    // A 4-second window was not enough: resuming a conversation after a restart
    // replays `turn/completed`, which pushed a brand-new "任务已完成" for a turn
    // the user had already read — the old notification appeared to come back, and
    // the bell lit up again on every launch. A turn id identifies the event for
    // good, so it dedupes regardless of age; title+body still covers entries that
    // carry no turn.
    const sameTurn = entry.turnId
      && this.entries.find((e) => e.turnId === entry.turnId && e.threadId === entry.threadId);
    if (sameTurn) return sameTurn;
    const dup = this.entries.find((e) => e.title === entry.title && e.body === entry.body && entry.createdAt - e.createdAt < 4000);
    if (dup) return dup;
    this.entries.unshift(entry);
    if (this.entries.length > MAX_ENTRIES) this.entries.length = MAX_ENTRIES;
    this._write();
    this.emit('new', entry);
    if (input.system !== false && this._wantsSystem(kind, cfg, input)) this._system(entry, cfg);
    return entry;
  }

  _wantsSystem(kind, cfg, input = {}) {
    if (cfg.system === false && !input.force) return false;
    if (input.silent === true) return false;
    const key = KIND_SETTING[kind];
    if (key && cfg[key] === false && !input.force) return false;
    if (cfg.onlyWhenUnfocused !== false && this.isFocused() && !input.force) return false;
    return Notification.isSupported();
  }

  /**
   * Whether macOS/Windows will actually show a banner. There is no Electron API
   * for this. On macOS the notification database is the reliable source (the old
   * com.apple.ncprefs plist is no longer updated on recent releases):
   *   - no row for the bundle id  → never asked, the first banner triggers the prompt
   *   - a delivered row           → banners have gone through
   *   - a row but nothing delivered → registered, delivery unknown
   */
  permission() {
    const info = {
      supported: Notification.isSupported(),
      platform: process.platform,
      bundleId: bundleId(),
      appName: app.getName(),
      status: 'unknown'
    };
    if (!info.supported) {
      info.status = 'unsupported';
      return info;
    }
    if (process.platform !== 'darwin') return info;

    const id = bundleId();
    if (!/^[\w.-]+$/.test(id)) return info;
    const db = path.join(os.homedir(), 'Library/Group Containers/group.com.apple.usernoted/db2/db');
    try {
      const out = execFileSync('/usr/bin/sqlite3', ['-readonly', db,
        `select coalesce(length((select d.list from delivered d join app a on a.app_id=d.app_id where a.identifier='${id}')),0),`
        + ` (select count(*) from app where identifier='${id}');`
      ], { encoding: 'utf-8', timeout: 4000 }).trim();
      const [bytes, registered] = out.split('|').map((n) => Number(n) || 0);
      info.registered = registered > 0;
      info.delivered = bytes > 0;
      // A row without a delivered payload means "registered, nothing proven yet" —
      // most often simply because no notification was ever posted. Calling that
      // "blocked" made the app skip banners forever and warn about a problem that
      // did not exist.
      info.status = !info.registered ? 'not-determined' : info.delivered ? 'granted' : 'unknown';
      return info;
    } catch (err) {
      info.error = err.message;
    }

    // Older macOS keeps the flags in this plist; use it when the database is unreadable.
    try {
      const dump = execFileSync('defaults', ['read', 'com.apple.ncprefs'], { encoding: 'utf-8', timeout: 4000 });
      const at = dump.indexOf(`"bundle-id" = "${id}";`);
      if (at < 0) {
        info.status = 'not-determined';
        return info;
      }
      const block = dump.slice(Math.max(0, at - 400), at + 400);
      const flags = Number((block.match(/flags = (\d+);/) || [])[1] || 0);
      info.flags = flags;
      info.status = (flags & 0x2000) !== 0 ? 'granted' : 'denied';
    } catch (_) {}
    return info;
  }

  /** Open the system pane where notification permission can be changed. */
  openSystemSettings() {
    if (process.platform === 'win32') {
      return shell.openExternal('ms-settings:notifications').then(() => true).catch(() => false);
    }
    if (process.platform !== 'darwin') return false;
    shell.openExternal('x-apple.systempreferences:com.apple.Notifications-Settings.extension')
      .catch(() => shell.openExternal('x-apple.systempreferences:com.apple.preference.notifications').catch(() => {}));
    return true;
  }

  /**
   * Send a banner regardless of focus and per-event switches. This is also what
   * makes macOS ask for permission the first time.
   */
  test() {
    this._scriptedUntil = 0;
    return this.push({
      kind: 'info',
      title: t('测试通知'),
      body: t('看到这条通知，说明系统通知已经正常工作。'),
      system: true,
      force: true
    });
  }

  /**
   * Post the banner. Always — the system decides whether to show it, and a
   * signature-based guess is not evidence. Sound and the Dock bounce are added
   * because they work even when banners are suppressed; a scripted notification
   * is only used once we have proof that ours was dropped.
   */
  _system(entry, cfg) {
    if (this._scriptedUntil && Date.now() < this._scriptedUntil) {
      this._fallback(entry, cfg);
      return;
    }
    this._scriptedUntil = 0;
    const before = deliveredBytes();
    // Windows toast sound follows the system's per-app notification settings and
    // is silent when Focus Assist hides the banner. Play the system beep from
    // the main process instead, and make the toast itself silent, so the sound
    // toggle still means something when Windows suppresses the toast.
    const windowsBeep = process.platform === 'win32' && cfg.sound !== false;
    try {
      const n = new Notification({
        title: entry.title,
        body: entry.body,
        silent: cfg.sound === false || windowsBeep
      });
      n.on('click', () => this.onClick(entry.threadId));
      n.show();
      if (windowsBeep) {
        try { shell.beep(); } catch (_) {}
      }
    } catch (err) {
      console.error('[notifications] system banner failed:', err.message);
      this._fallback(entry, cfg);
      return;
    }
    // The banner carries its own sound (`silent: false`), which also respects
    // Focus — playing afplay here as well would double it and ignore Do Not
    // Disturb. The manual sound only exists in the fallback path below.
    // Permission can be granted and the banner still be dropped (Focus, an
    // unsigned build on some releases, "style: none"). The notification database
    // is only evidence when it already tracks this bundle: a rebuilt or empty
    // database reports 0 for everything, which used to read as "dropped" and
    // added the fallback sound to every single notification.
    if (before === null) return;
    const timer = setTimeout(() => {
      const after = deliveredBytes();
      if (!bannerDropped(before, after)) return;
      this._scriptedUntil = Date.now() + SCRIPTED_TTL_MS;
      console.warn(`[notifications] banner dropped (${before} -> ${after} bytes); `
        + 'using the scripted fallback for a while');
      this._fallback(entry, cfg);
    }, 1500);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  _sound() {
    try {
      const child = spawn('/usr/bin/afplay', ['/System/Library/Sounds/Glass.aiff'], { detached: true, stdio: 'ignore' });
      child.unref();
    } catch (_) {}
  }

  _bounce() {
    try {
      if (app.dock && typeof app.dock.bounce === 'function') app.dock.bounce('informational');
    } catch (_) {}
  }

  /**
   * macOS only delivers banners for apps it trusts (Developer ID signature).
   * A locally signed build gets nothing, so ask for attention the ways that
   * still work: a scripted notification (rides Script Editor's trusted
   * identity), the Dock icon and a system sound.
   */
  _fallback(entry, cfg, { sound = true, bounce = true } = {}) {
    if (sound && cfg.sound !== false) this._sound();
    try {
      // osascript posts under Script Editor's identity, which macOS does trust,
      // so the text actually reaches the user even for an ad-hoc signed build.
      // Trade-off: the banner carries Script Editor's icon and a click cannot
      // deep-link back into the thread.
      const quote = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').slice(0, 300);
      const script = `display notification "${quote(entry.body)}" with title "${quote(entry.title)}"`;
      const child = spawn('/usr/bin/osascript', ['-e', script], { detached: true, stdio: 'ignore' });
      child.unref();
    } catch (_) {}
    if (bounce) this._bounce();
    this.emit('fallback', entry);
  }

  markRead(ids) {
    const set = new Set((Array.isArray(ids) ? ids : [ids]).filter(Boolean).map(String));
    let changed = false;
    for (const e of this.entries) {
      if ((set.size === 0 || set.has(e.id)) && !e.read) {
        e.read = true;
        changed = true;
      }
    }
    if (changed) {
      this._write();
      this.emit('changed', this.list());
    }
    return this.list();
  }

  /** Opening a conversation clears the notifications that conversation produced. */
  markThreadRead(threadId) {
    if (!threadId) return this.list();
    const ids = this.entries.filter((e) => e.threadId === threadId && !e.read).map((e) => e.id);
    // markRead([]) is documented as "mark everything", so never let an empty
    // list reach it — opening a quiet thread must not clear the whole centre.
    if (!ids.length) return this.list();
    return this.markRead(ids);
  }

  markAllRead() {
    let changed = false;
    let newest = 0;
    for (const e of this.entries) {
      newest = Math.max(newest, e.createdAt || 0);
      if (!e.read) {
        e.read = true;
        changed = true;
      }
    }
    if (newest) {
      this.readMark = Math.max(this.readMark || 0, newest);
      changed = true;
    }
    if (changed) {
      this._write();
      this.emit('changed', this.list());
    }
    return this.list();
  }

  clear() {
    this.entries = [];
    this._write();
    this.emit('changed', this.list());
    return this.list();
  }

  /** Legacy (title, body, threadId) signature used by the automations runner. */
  notify(title, body, threadId) {
    return this.push({ kind: 'automation', title, body, threadId });
  }

  /** Engine-level failures that deserve a banner. */
  engineError(message) {
    return this.push({ kind: 'error', title: t('引擎异常'), body: String(message || '').split('\n')[0] });
  }
}

function defaults() {
  return {
    system: true,
    sound: true,
    onlyWhenUnfocused: true,
    onComplete: true,
    onError: true,
    onApproval: true,
    onAutomation: true
  };
}

module.exports = { Notifications, NOTIFICATION_DEFAULTS: defaults() };
