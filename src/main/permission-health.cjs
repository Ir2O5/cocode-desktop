'use strict';

const fs = require('fs');
const path = require('path');
const { execFile, spawnSync } = require('child_process');

/*
 * macOS ties Screen Recording, Accessibility, Microphone and the CoBot data
 * grants to the app's code signature. An ad-hoc build (no Developer ID) changes
 * its cdhash on every release, so installing an update can silently drop those
 * grants — the app still opens, but capture or automation stops working with no
 * hint why. Compare the grants before the update with this launch and walk the
 * user back through System Settings instead of failing quietly.
 *
 * The state file is deliberately tiny and contains no personal data: app
 * version/build identity, permission states, and the snapshot taken before an
 * update replaces the bundle.
 */

const STATE_SCHEMA = 2;
const CORE_KEYS = ['screen', 'accessibility', 'microphone'];
const EXTRA_KEYS = ['calendar', 'reminders', 'contacts'];
const KEYS = [...CORE_KEYS, ...EXTRA_KEYS];

const PANELS = {
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  calendar: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars',
  reminders: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Reminders',
  contacts: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Contacts'
};

const LABELS = {
  screen: '屏幕录制',
  accessibility: '辅助功能',
  microphone: '麦克风',
  calendar: '日历',
  reminders: '提醒事项',
  contacts: '通讯录'
};

// TCC service names accepted by `tccutil reset`. An ad-hoc update changes the
// app's cdhash, but macOS keeps the previous entry (still marked allowed) for
// the bundle id. The stored requirement no longer matches the new binary, and
// toggling the switch in System Settings only flips the allowed bit without
// rewriting the requirement — the permission stays broken until the stale
// record is removed and the app asks again.
const BUNDLE_ID = 'com.cocode.desktop';
const TCC_SERVICES = {
  screen: 'ScreenCapture',
  accessibility: 'Accessibility',
  microphone: 'Microphone',
  calendar: 'Calendar',
  reminders: 'Reminders',
  contacts: 'AddressBook'
};

// Requests the system prompt for a permission that was just reset. Calendar,
// reminders and contacts are requested through JXA so EventKit/Contacts attach
// the prompt to CoCode (the responsible process for its child osascript).
const EXTRA_REQUESTS = {
  calendar: `
ObjC.import('EventKit');
(() => {
  const store = $.EKEventStore.alloc.init;
  let done = false;
  store.requestFullAccessToEventsWithCompletion(() => { done = true; });
  const until = Date.now() + 100000;
  while (!done && Date.now() < until) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
})();
`,
  reminders: `
ObjC.import('EventKit');
(() => {
  const store = $.EKEventStore.alloc.init;
  let done = false;
  store.requestFullAccessToRemindersWithCompletion(() => { done = true; });
  const until = Date.now() + 100000;
  while (!done && Date.now() < until) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
})();
`,
  contacts: `
ObjC.import('Contacts');
(() => {
  const store = $.CNContactStore.alloc.init;
  let done = false;
  store.requestAccessForEntityTypeCompletionHandler(0, () => { done = true; });
  const until = Date.now() + 100000;
  while (!done && Date.now() < until) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
})();
`
};

function detectBundleId(app, platform = process.platform) {
  if (platform !== 'darwin' || !app || app.isPackaged !== true) return null;
  try {
    const exe = app.getPath('exe');
    const idx = exe.indexOf('.app/');
    const bundle = idx === -1 ? exe : exe.slice(0, idx + 4);
    const result = spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier',
      path.join(bundle, 'Contents', 'Info.plist')], { encoding: 'utf8', timeout: 5000 });
    const id = String(result.stdout || '').trim();
    return /^[A-Za-z0-9.-]+$/.test(id) ? id : null;
  } catch (_) {
    return null;
  }
}

function resetTccService(key, bundleId = BUNDLE_ID) {
  const service = TCC_SERVICES[key];
  if (!service) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile('/usr/bin/tccutil', ['reset', service, bundleId], { timeout: 5000 }, (err, stdout, stderr) => {
      const out = `${stdout || ''}${stderr || ''}`;
      resolve(!err && !/Failed to reset/i.test(out));
    });
  });
}

function requestOsPermission(key, systemPreferences) {
  if (!systemPreferences) return;
  try {
    if (key === 'accessibility') {
      systemPreferences.isTrustedAccessibilityClient(true);
      return;
    }
    if (key === 'microphone') {
      Promise.resolve(systemPreferences.askForMediaAccess('microphone')).catch(() => {});
      return;
    }
  } catch (_) {}
  if (key === 'screen') {
    try {
      const { desktopCapturer } = require('electron');
      desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => {});
    } catch (_) {}
    return;
  }
  const script = EXTRA_REQUESTS[key];
  if (script) {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 120000 }, () => {});
  }
}

// Passive status query: never prompts, only reads the current TCC answers.
const EXTRA_PROBE = `
ObjC.import('EventKit');
ObjC.import('Contacts');
JSON.stringify({
  calendar: Number($.EKEventStore.authorizationStatusForEntityType(0)),
  reminders: Number($.EKEventStore.authorizationStatusForEntityType(1)),
  contacts: Number($.CNContactStore.authorizationStatusForEntityType(0))
});
`;

function isGranted(key, value) {
  if (key === 'calendar' || key === 'reminders') return value === 3;
  if (key === 'contacts') return value === 3 || value === 4;
  return value === 'granted' || value === true;
}

function isMissing(key, value) {
  if (value === undefined || value === null || value === 'unknown') return false;
  return !isGranted(key, value);
}

function probeExtraPermissions() {
  return new Promise((resolve) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', EXTRA_PROBE],
      { timeout: 5000, maxBuffer: 64 * 1024 }, (err, stdout) => {
        if (err) return resolve({});
        try {
          const parsed = JSON.parse(String(stdout || '').trim());
          const out = {};
          for (const key of EXTRA_KEYS) {
            const n = Number(parsed && parsed[key]);
            if (Number.isFinite(n)) out[key] = n;
          }
          resolve(out);
        } catch (_) {
          resolve({});
        }
      });
  });
}

/** The CDHash of the running .app; changes on the same version after a reinstall. */
function detectBuildId(app, platform = process.platform) {
  if (platform !== 'darwin' || !app || app.isPackaged !== true) return null;
  try {
    const exe = app.getPath('exe');
    const idx = exe.indexOf('.app/');
    const bundle = idx === -1 ? exe : exe.slice(0, idx + 4);
    const result = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=4', bundle], { encoding: 'utf8', timeout: 5000 });
    const match = /CDHash=([0-9a-f]+)/i.exec(`${result.stdout || ''}\n${result.stderr || ''}`);
    return match ? match[1].toLowerCase() : null;
  } catch (_) {
    return null;
  }
}

function createPermissionHealth({
  app, systemPreferences, shell, dialog, t, configDir,
  now = Date.now, platform = process.platform,
  buildId,
  probeExtras = probeExtraPermissions,
  expected,
  restart,
  bundleId,
  // An unpackaged dev run must not clear the installed app's TCC records.
  resetTcc = (key) => {
    const id = bundleId || detectBundleId(app, platform);
    return id ? resetTccService(key, id) : Promise.resolve(false);
  },
  requestPermission = (key) => requestOsPermission(key, systemPreferences),
  pollMs = 2000,
  pollTimeoutMs = 5 * 60 * 1000
}) {
  const file = path.join(configDir, 'permission-state.json');
  const build = buildId === undefined ? detectBuildId(app, platform) : (buildId || null);

  function read() {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      return value && typeof value === 'object' ? value : null;
    } catch (_) {
      return null;
    }
  }

  function write(value) {
    try {
      fs.mkdirSync(configDir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
      fs.renameSync(tmp, file);
    } catch (_) {}
  }

  function normalize(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.version !== 'string' || !raw.version) return null;
    const legacy = raw.schema !== STATE_SCHEMA || !raw.current || typeof raw.current !== 'object';
    const current = legacy
      ? {
        screen: raw.screen === undefined ? 'unknown' : raw.screen,
        microphone: raw.microphone === undefined ? 'unknown' : raw.microphone,
        accessibility: raw.accessibility === undefined ? null : raw.accessibility
      }
      : { ...raw.current };
    const known = {};
    for (const key of KEYS) {
      known[key] = Boolean(raw.known && raw.known[key] === true) || isGranted(key, current[key]);
    }
    return {
      schema: STATE_SCHEMA,
      version: raw.version,
      buildId: raw.buildId || null,
      current,
      known,
      pending: raw.pending && raw.pending.state && typeof raw.pending.state === 'object' ? raw.pending : null,
      checkedAt: Number(raw.checkedAt) || 0
    };
  }

  function expectedState() {
    const value = typeof expected === 'function' ? expected() : expected;
    const out = {};
    for (const key of KEYS) out[key] = Boolean(value && value[key] === true);
    return out;
  }

  async function current({ extras = true } = {}) {
    if (platform !== 'darwin' || !systemPreferences) return null;
    let screen = 'unknown';
    let microphone = 'unknown';
    let accessibility = null;
    try { screen = systemPreferences.getMediaAccessStatus('screen') || 'unknown'; } catch (_) {}
    try { microphone = systemPreferences.getMediaAccessStatus('microphone') || 'unknown'; } catch (_) {}
    try { accessibility = systemPreferences.isTrustedAccessibilityClient(false); } catch (_) {}
    const state = { screen, microphone, accessibility };
    if (extras) {
      try {
        const extra = await probeExtras();
        if (extra && typeof extra === 'object') {
          for (const key of EXTRA_KEYS) {
            if (extra[key] !== undefined && extra[key] !== null) state[key] = extra[key];
          }
        }
      } catch (_) {}
    }
    return state;
  }

  /**
   * Compare this launch with the previous one (or with the snapshot taken just
   * before an update replaced the bundle), then remember the current state.
   * `known` remembers permissions that were granted at any point, so clicking
   * "Later" or an ignored dialog never erases the fact that an update lost them.
   */
  async function inspect() {
    const state = await current();
    if (!state) return { needs: [] };
    const raw = normalize(read());
    const pending = raw && raw.pending;
    const previous = pending ? { ...pending.state } : (raw ? { ...raw.current } : {});
    const prevVersion = pending ? String(pending.version || '') : (raw ? raw.version : '');
    const prevBuild = pending ? (pending.buildId || null) : (raw ? raw.buildId : null);
    const version = String(app.getVersion());
    const known = {};
    for (const key of KEYS) {
      known[key] = Boolean((raw && raw.known[key]) || isGranted(key, previous[key]) || isGranted(key, state[key]));
    }
    const expectedNow = expectedState();
    if (pending && pending.expected) {
      for (const key of KEYS) expectedNow[key] = expectedNow[key] || pending.expected[key] === true;
    }
    const changed = !raw
      ? true
      : prevVersion !== version || Boolean(prevBuild && build && prevBuild !== build);
    const needs = [];
    if (changed) {
      for (const key of KEYS) {
        if (!isMissing(key, state[key])) continue;
        if (key === 'screen' || key === 'accessibility') {
          // Screen Recording / Accessibility are used by screen control. When
          // that feature is on, a missing grant after an update is a regression,
          // even when the previous version predates this health check.
          if (expectedNow[key]) needs.push(key);
        } else if (known[key] || expectedNow[key]) {
          needs.push(key);
        }
      }
    }
    write({
      schema: STATE_SCHEMA,
      version,
      buildId: build,
      current: state,
      known,
      pending: null,
      checkedAt: now()
    });
    return { needs, previous };
  }

  /** Refresh current/known without changing which version recorded them. */
  async function syncCurrent({ extras = true } = {}) {
    const state = await current({ extras });
    if (!state) return null;
    const raw = normalize(read());
    const known = {};
    for (const key of KEYS) {
      known[key] = Boolean((raw && raw.known[key]) || isGranted(key, state[key]));
    }
    write({
      schema: STATE_SCHEMA,
      version: String(app.getVersion()),
      buildId: build,
      current: state,
      known,
      pending: null,
      checkedAt: now()
    });
    return state;
  }

  /**
   * Called by the updater right before it hands over to the replacement helper.
   * A grant made during this session (without a relaunch) still becomes the
   * baseline the new version compares against after it starts.
   */
  async function snapshotForUpdate() {
    const state = await current();
    if (!state) return false;
    const raw = normalize(read());
    write({
      schema: STATE_SCHEMA,
      version: raw ? raw.version : String(app.getVersion()),
      buildId: raw ? raw.buildId : build,
      current: raw ? raw.current : state,
      known: raw ? raw.known : {},
      pending: {
        version: String(app.getVersion()),
        buildId: build,
        state,
        expected: expectedState(),
        at: now()
      },
      checkedAt: raw ? raw.checkedAt : 0
    });
    return true;
  }

  function ask(parent, options) {
    return parent && !parent.isDestroyed?.()
      ? dialog.showMessageBox(parent, options)
      : dialog.showMessageBox(options);
  }

  function parentGone(parent) {
    return Boolean(parent && typeof parent.isDestroyed === 'function' && parent.isDestroyed());
  }

  /**
   * A native sheet attached to a window that is still hidden is never shown,
   * yet inspect() below has already recorded this build as checked. Wait for
   * the real first paint (or the timeout on a headless start) before asking.
   */
  function waitForParent(parent, timeoutMs = 30000) {
    if (!parent || typeof parent.isVisible !== 'function' || parent.isVisible()) return Promise.resolve();
    if (parentGone(parent)) return Promise.resolve();
    return new Promise((resolve) => {
      let timer = null;
      const finish = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        try { parent.removeListener?.('show', finish); } catch (_) {}
        resolve();
      };
      try { parent.once('show', finish); } catch (_) { finish(); return; }
      timer = setTimeout(finish, Math.max(1, timeoutMs));
      timer.unref?.();
    });
  }

  async function openPanel(key) {
    try { await shell.openExternal(PANELS[key]); } catch (_) {}
  }

  /**
   * Clear the previous build's TCC record, ask macOS for a fresh grant (which
   * re-registers this exact binary in the privacy list), then open the pane.
   */
  async function begin(key) {
    try { await resetTcc(key); } catch (_) {}
    try { requestPermission(key); } catch (_) {}
    await openPanel(key);
  }

  /** Open the missing panes one at a time; restore all before suggesting a restart. */
  async function guide(needs, { parent } = {}) {
    const queue = needs.slice();
    let active = queue.shift() || null;
    if (!active) return false;
    await begin(active);

    const restored = await new Promise((resolve) => {
      let busy = false;
      let stopped = false;
      let timer = null;
      let deadline = null;
      const cleanup = () => {
        if (timer) clearInterval(timer);
        if (deadline) clearTimeout(deadline);
        timer = null;
        deadline = null;
      };
      const finish = (value) => {
        if (stopped) return;
        stopped = true;
        cleanup();
        resolve(value);
      };
      const tick = async () => {
        if (stopped || busy) return;
        if (parentGone(parent)) { finish(false); return; }
        busy = true;
        try {
          const state = await current({ extras: !CORE_KEYS.includes(active) });
          if (!state || stopped) return;
          while (active && isGranted(active, state[active])) {
            active = queue.shift() || null;
            if (active) await begin(active);
          }
          if (!active) finish(true);
        } catch (_) {
        } finally {
          busy = false;
        }
      };
      timer = setInterval(() => { tick().catch(() => {}); }, Math.max(1, pollMs));
      deadline = setTimeout(() => { finish(false); }, Math.max(1, pollTimeoutMs));
    });

    await syncCurrent().catch(() => {});
    if (!restored || parentGone(parent)) return restored;

    let response = 1;
    try {
      const result = await ask(parent, {
        type: 'info',
        title: 'CoCode',
        message: t('系统权限已恢复，需要重启 CoCode 才能生效'),
        detail: t('立即重启即可使用全部功能；选择「稍后」后也可以在下次启动时生效。'),
        buttons: [t('立即重启'), t('稍后')],
        defaultId: 0,
        cancelId: 1,
        noLink: true
      });
      response = result.response;
    } catch (_) {}
    if (response === 0) {
      if (typeof restart === 'function') await restart();
      else if (app && typeof app.relaunch === 'function') {
        app.relaunch();
        app.exit?.(0);
      }
    }
    return true;
  }

  async function promptIfNeeded({ parent } = {}) {
    await waitForParent(parent);
    const { needs } = await inspect();
    if (!needs.length) return false;
    const detail = needs.map((key) => `· ${t(LABELS[key])}`).join('\n');
    const { response } = await ask(parent, {
      type: 'warning',
      title: 'CoCode',
      message: t('新版本需要重新授权系统权限'),
      detail: t('这次更新后，以下权限需要重新授权：\n\n{0}\n\n系统会先清除旧版本留下的失效授权记录，再打开对应面板。请在弹出的系统提示里允许 CoCode，或在系统设置里打开 CoCode 的开关。\n\n授权完成后会提示重启 CoCode。', [detail]),
      buttons: [t('打开系统设置'), t('稍后')],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    });
    if (response !== 0) return true;
    await guide(needs, { parent });
    return true;
  }

  return { inspect, promptIfNeeded, current, snapshotForUpdate };
}

module.exports = { createPermissionHealth, PANELS, BUNDLE_ID, TCC_SERVICES, resetTccService, requestOsPermission };
