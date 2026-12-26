'use strict';

const fs = require('fs');
const path = require('path');
const { execFile, spawnSync } = require('child_process');

/*
 * macOS ties Screen Recording, Accessibility, Microphone and the CoBot data
 * grants to the app's code signature. An ad-hoc build (no Developer ID) changes
 * its cdhash on every release, so installing an update can silently drop those
 * grants — the app still opens, but capture or automation stops working with no
 * hint why. Compare the grants before the update with this launch and hand the
 * lost ones to an in-app guide (renderer/features/permission-guide.js).
 *
 * The guide never acts on its own: a TCC record is reset and a system prompt is
 * raised only for the one permission the user just clicked. Progress is stored,
 * so a restart (ours, or macOS's own "Quit & Reopen") continues where it was
 * and checks that the new grants really work.
 *
 * The state file is deliberately tiny and contains no personal data: app
 * version/build identity, permission states, guide progress, and the snapshot
 * taken before an update replaces the bundle.
 */

const STATE_SCHEMA = 2;
const CORE_KEYS = ['screen', 'accessibility', 'microphone'];
const EXTRA_KEYS = ['calendar', 'reminders', 'contacts'];
const KEYS = [...CORE_KEYS, ...EXTRA_KEYS];
// A running process keeps using the answer it got for these at launch.
const RELAUNCH_KEYS = ['screen', 'accessibility'];
const ITEM_STATES = ['pending', 'requested', 'confirmed', 'granted', 'failed', 'skipped'];

const PANELS = {
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  calendar: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars',
  reminders: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Reminders',
  contacts: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Contacts'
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

// Screen Recording and Accessibility as a brand-new process sees them. The
// status APIs inside a long-running process can keep the answer from launch,
// which reads as "granted" right after a reset. TCC attributes the child to
// CoCode. Microphone is absent on purpose: osascript reports its own status.
const LIVE_PROBE = `
ObjC.import('CoreGraphics');
ObjC.import('ApplicationServices');
ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]);
ObjC.bindFunction('AXIsProcessTrusted', ['bool', []]);
JSON.stringify({
  screen: Boolean($.CGPreflightScreenCaptureAccess()),
  accessibility: Boolean($.AXIsProcessTrusted())
});
`;

function probeLivePermissions() {
  return new Promise((resolve) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', LIVE_PROBE],
      { timeout: 5000, maxBuffer: 64 * 1024 }, (err, stdout) => {
        if (err) return resolve({});
        try {
          const parsed = JSON.parse(String(stdout || '').trim());
          const out = {};
          for (const key of RELAUNCH_KEYS) if (typeof parsed[key] === 'boolean') out[key] = parsed[key];
          resolve(out);
        } catch (_) {
          resolve({});
        }
      });
  });
}

function isGranted(key, value) {
  if (key === 'calendar' || key === 'reminders') return value === 3;
  if (key === 'contacts') return value === 3 || value === 4;
  return value === 'granted' || value === true;
}

function isMissing(key, value) {
  if (value === undefined || value === null || value === 'unknown') return false;
  return !isGranted(key, value);
}

/** macOS has not asked yet, so there is no old record to clear first. */
function neverAsked(value) {
  return value === 'not-determined' || value === 0;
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

/** The signing identity of the running .app: a fixed Team ID, or ad-hoc/unsigned. */
function detectSigning(app, platform = process.platform) {
  if (platform !== 'darwin' || !app || app.isPackaged !== true) return null;
  try {
    const exe = app.getPath('exe');
    const idx = exe.indexOf('.app/');
    const bundle = idx === -1 ? exe : exe.slice(0, idx + 4);
    const result = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=4', bundle], { encoding: 'utf8', timeout: 5000 });
    const out = `${result.stdout || ''}\n${result.stderr || ''}`;
    const hash = /CDHash=([0-9a-f]+)/i.exec(out);
    const team = /TeamIdentifier=(\S+)/.exec(out);
    const teamId = team && team[1] !== 'not' && team[1] !== 'set' ? team[1] : null;
    return {
      buildId: hash ? hash[1].toLowerCase() : null,
      teamId,
      adhoc: /Signature=adhoc/i.test(out) || !teamId
    };
  } catch (_) {
    return null;
  }
}

function normalizeSigning(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    if (value === 'adhoc') return { adhoc: true, teamId: null };
    if (value === 'developer-id') return { adhoc: false, teamId: null };
    return null;
  }
  if (typeof value !== 'object') return null;
  return { adhoc: Boolean(value.adhoc), teamId: value.teamId || null };
}

function createPermissionHealth({
  app, systemPreferences, shell, configDir,
  now = Date.now, platform = process.platform,
  buildId,
  signature,
  probeExtras = probeExtraPermissions,
  probeLive = probeLivePermissions,
  onChange = () => {},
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
  const detected = buildId === undefined || signature === undefined ? detectSigning(app, platform) : null;
  const build = buildId === undefined ? ((detected && detected.buildId) || detectBuildId(app, platform)) : (buildId || null);
  const signing = signature !== undefined ? normalizeSigning(signature) : detected;
  const adhoc = Boolean(signing && signing.adhoc);
  const signatureTag = signing ? (signing.adhoc ? 'adhoc' : `team:${signing.teamId || ''}`) : null;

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
      fs.writeFileSync(tmp, JSON.stringify({ ...value, guide: savedGuide() }, null, 2));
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
      signature: typeof raw.signature === 'string' ? raw.signature : null,
      current,
      known,
      pending: raw.pending && raw.pending.state && typeof raw.pending.state === 'object' ? raw.pending : null,
      guide: raw.guide && Array.isArray(raw.guide.items) ? raw.guide : null,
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
      // macOS can keep a TCC row in the "allowed" state while its stored code
      // requirement still points at the previous build's cdhash. Status APIs
      // then keep reporting granted/true even though the new binary is denied
      // (verified on macOS 26 with 2.3.4 -> 2.3.5). For an ad-hoc build every
      // rebuild is a new code identity, so a previous grant must be re-issued
      // instead of trusted on the API's word.
      const adhocChanged = adhoc || Boolean(raw && raw.signature === 'adhoc');
      for (const key of KEYS) {
        if (adhocChanged && known[key]) {
          needs.push(key);
          continue;
        }
        if (!isMissing(key, state[key])) continue;
        if (key === 'screen' || key === 'accessibility') {
          // Screen Recording / Accessibility belong to screen control, which is
          // on by default. Only a grant the app previously saw is a regression:
          // a fresh profile (nothing granted yet) is never nagged at startup —
          // authorization starts from the screen-control page or composer button.
          if (known[key]) needs.push(key);
        } else if (known[key] || expectedNow[key]) {
          needs.push(key);
        }
      }
    }
    write({
      schema: STATE_SCHEMA,
      version,
      buildId: build,
      signature: signatureTag,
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
      signature: signatureTag,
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
      signature: raw ? (raw.signature || signatureTag) : signatureTag,
      current: raw ? raw.current : state,
      known: raw ? raw.known : {},
      pending: {
        version: String(app.getVersion()),
        buildId: build,
        signature: signatureTag,
        state,
        expected: expectedState(),
        at: now()
      },
      checkedAt: raw ? raw.checkedAt : 0
    });
    return true;
  }

  function parentGone(parent) {
    return Boolean(parent && typeof parent.isDestroyed === 'function' && parent.isDestroyed());
  }

  /**
   * A check marks this build as handled, so it must not run for a window the
   * user cannot see yet. Wait until it is actually shown (or skip when it
   * closes) so the result always reaches the user.
   */
  function waitForParent(parent) {
    if (!parent || typeof parent.isVisible !== 'function' || parent.isVisible()) return Promise.resolve(true);
    if (parentGone(parent)) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      let poll = null;
      const finish = (visible) => {
        if (settled) return;
        settled = true;
        if (poll) clearInterval(poll);
        try {
          parent.removeListener?.('show', onShow);
          parent.removeListener?.('closed', onClosed);
        } catch (_) {}
        resolve(visible);
      };
      const onShow = () => finish(!parentGone(parent));
      const onClosed = () => finish(false);
      try {
        parent.once('show', onShow);
        parent.once('closed', onClosed);
      } catch (_) { finish(false); return; }
      poll = setInterval(() => {
        if (parentGone(parent)) finish(false);
        else if (parent.isVisible()) finish(true);
      }, 250);
      poll.unref?.();
    });
  }

  // ---- guide ------------------------------------------------------------------
  // { mode: 'update' | 'repair' | 'setup' | 'takeover', open, items: [{ key, state, touched, auto, stalled }] }
  // `touched`: requested by this process, so a RELAUNCH_KEYS grant needs a restart.
  // `auto`: the old record is verifiably gone, so a "granted" reading is new.
  let guide = null;
  let notice = null;
  let resumeChecked = false;
  let timer = null;
  let deadline = null;
  let polling = false;
  const requesting = new Set();

  function savedGuide() {
    if (!guide) return null;
    return {
      mode: guide.mode,
      version: String(app.getVersion()),
      buildId: build,
      items: guide.items.map(({ key, state }) => ({ key, state }))
    };
  }

  function guideState() {
    if (!guide) return { open: false, notice, mode: null, items: [], needsRestart: false };
    return {
      open: guide.open,
      notice,
      mode: guide.mode,
      items: guide.items.map(({ key, state, auto, stalled }) => ({
        key, state, auto: auto !== false, stalled: Boolean(stalled), viaSettings: RELAUNCH_KEYS.includes(key)
      })),
      needsRestart: guide.items.some((item) => item.touched && RELAUNCH_KEYS.includes(item.key) &&
        (item.state === 'granted' || item.state === 'confirmed'))
    };
  }

  function publish() {
    const state = guideState();
    try { onChange(state); } catch (_) {}
    return state;
  }

  function persistGuide() {
    const raw = normalize(read());
    if (raw) write(raw);
  }

  function commit() {
    persistGuide();
    return publish();
  }

  /** Current answers, preferring a fresh process over this one's cached view. */
  async function live({ extras = true } = {}) {
    const state = (await current({ extras })) || {};
    try { Object.assign(state, await probeLive()); } catch (_) {}
    return state;
  }

  const wantsExtras = () => Boolean(guide && guide.items.some((item) => EXTRA_KEYS.includes(item.key)));
  const findItem = (key) => (guide ? guide.items.find((item) => item.key === key) : null);

  function stopPolling() {
    if (timer) clearInterval(timer);
    if (deadline) clearTimeout(deadline);
    timer = null;
    deadline = null;
  }

  const awaiting = () => (guide && guide.open
    ? guide.items.filter((item) => item.state === 'requested' && item.auto && !requesting.has(item.key))
    : []);

  async function poll() {
    if (polling) return;
    if (!awaiting().length) { if (!requesting.size) stopPolling(); return; }
    polling = true;
    try {
      const state = await live({ extras: wantsExtras() });
      let changed = false;
      for (const item of awaiting()) {
        if (!isGranted(item.key, state[item.key])) continue;
        item.state = 'granted';
        item.stalled = false;
        changed = true;
      }
      if (changed) commit();
    } finally {
      polling = false;
    }
  }

  function startPolling() {
    stopPolling();
    timer = setInterval(() => { poll().catch(() => {}); }, Math.max(1, pollMs));
    deadline = setTimeout(() => {
      stopPolling();
      const waiting = awaiting();
      for (const item of waiting) item.stalled = true;
      if (waiting.length) publish();
    }, Math.max(1, pollTimeoutMs));
    timer.unref?.();
    deadline.unref?.();
  }

  function openGuide(mode, items) {
    stopPolling();
    notice = null;
    guide = { mode, open: true, items };
    return commit();
  }

  /** Clear the stale record and ask macOS again, for this one permission only. */
  async function authorize(key) {
    const item = findItem(key);
    if (!item || !guide.open || requesting.has(key)) return guideState();
    requesting.add(key);
    item.state = 'requested';
    item.touched = true;
    item.auto = true;
    item.stalled = false;
    commit();
    try {
      const extras = EXTRA_KEYS.includes(key);
      const before = await live({ extras });
      if (!neverAsked(before[key])) {
        try { await resetTcc(key); } catch (_) {}
      }
      const after = await live({ extras });
      // Still "granted" after the reset: the reading is stale, so it must not
      // tick the item off. The user confirms and the next launch verifies.
      item.auto = !isGranted(key, after[key]);
      try { requestPermission(key); } catch (_) {}
    } finally {
      requesting.delete(key);
    }
    if (guide && guide.open) startPolling();
    return publish();
  }

  async function openSettings(key) {
    if (!PANELS[key]) return guideState();
    try { await shell.openExternal(PANELS[key]); } catch (_) {}
    const item = findItem(key);
    if (item && item.state === 'requested') {
      item.stalled = false;
      startPolling();
    }
    return publish();
  }

  /** "I turned it on": accept it now, verify after the restart. */
  async function confirm(key) {
    const item = findItem(key);
    if (!item || item.state !== 'requested') return guideState();
    const state = await live({ extras: EXTRA_KEYS.includes(key) });
    if (item.state === 'requested') {
      item.state = item.auto && isGranted(key, state[key]) ? 'granted' : 'confirmed';
      item.stalled = false;
    }
    return commit();
  }

  function skip(key) {
    const item = findItem(key);
    if (!item) return guideState();
    item.state = 'skipped';
    item.touched = false;
    return commit();
  }

  /**
   * Close the guide. Items requested in this session stay on record so the next
   * launch can verify them; everything else is dropped and not asked again.
   */
  function dismiss() {
    stopPolling();
    notice = null;
    if (guide && guide.items.some((item) => item.touched)) {
      guide.open = false;
      for (const item of guide.items) if (!item.touched) item.state = 'skipped';
    } else {
      guide = null;
    }
    return commit();
  }

  async function restartNow() {
    persistGuide();
    if (typeof restart === 'function') await restart();
    return true;
  }

  /** Continue a guide interrupted by a restart and verify what was granted. */
  async function resume(saved) {
    const items = saved.items
      .filter((item) => item && KEYS.includes(item.key) && ITEM_STATES.includes(item.state))
      .map(({ key, state }) => ({ key, state, touched: false }));
    if (!items.length) return false;
    const state = await live({ extras: items.some((item) => EXTRA_KEYS.includes(item.key)) });
    for (const item of items) {
      if (item.state === 'pending' || item.state === 'skipped') continue;
      if (isGranted(item.key, state[item.key])) item.state = 'granted';
      else if (isMissing(item.key, state[item.key])) item.state = 'failed';
      else if (item.state !== 'granted') item.state = 'pending';
    }
    if (items.some((item) => item.state === 'pending' || item.state === 'failed')) {
      openGuide(saved.mode, items);
      return true;
    }
    if (items.some((item) => item.state === 'granted')) notice = 'restored';
    commit();
    return false;
  }

  let activeCheck = null;
  /** Startup check. Only opens the in-app guide; touches no system permission. */
  function promptIfNeeded({ parent } = {}) {
    if (activeCheck) return activeCheck;
    activeCheck = (async () => {
      if (!(await waitForParent(parent))) return false;
      if (guide) return guide.open;
      const raw = normalize(read());
      const saved = !resumeChecked && raw && raw.guide &&
        raw.guide.version === String(app.getVersion()) && (raw.guide.buildId || null) === build ? raw.guide : null;
      resumeChecked = true;
      const { needs } = await inspect();
      if (needs.length) {
        openGuide('update', needs.map((key) => ({ key, state: 'pending', touched: false })));
        return true;
      }
      return saved ? resume(saved) : false;
    })().finally(() => { activeCheck = null; });
    return activeCheck;
  }

  /**
   * User-initiated guide: the repair menu item (every relevant permission) or
   * screen control's first authorization (`keys`). Granted items are listed as
   * such, and can still be re-granted: after an ad-hoc update the status can say
   * "granted" while macOS denies the new binary.
   */
  async function start({ mode = 'repair', keys } = {}) {
    if (platform !== 'darwin' || !systemPreferences) return null;
    if (guide && guide.open) return publish();
    const state = await live();
    if (guide && guide.open) return publish();
    const raw = normalize(read());
    const list = Array.isArray(keys)
      ? KEYS.filter((key) => keys.includes(key))
      : KEYS.filter((key) => CORE_KEYS.includes(key) || (raw && raw.known[key]) || isGranted(key, state[key]));
    // Grants made earlier in this session still wait for their restart.
    const earlier = new Map((guide ? guide.items : []).filter((item) => item.touched).map((item) => [item.key, item]));
    if (!raw) await syncCurrent();
    openGuide(mode, list.map((key) => earlier.get(key) ||
      { key, state: isGranted(key, state[key]) ? 'granted' : 'pending', touched: false }));
    if (awaiting().length) startPolling();
    return guideState();
  }

  return {
    inspect, promptIfNeeded, current, snapshotForUpdate,
    start, guideState, authorize, openSettings, confirm, skip, dismiss, restart: restartNow
  };
}

module.exports = { createPermissionHealth, detectSigning, PANELS, BUNDLE_ID, TCC_SERVICES, resetTccService, requestOsPermission };
