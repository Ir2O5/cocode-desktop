'use strict';

(function (root) {
  function describeDeviceEnvironment(device) {
    const ua = String((device && device.userAgent) || '').trim();
    if (!ua) return '';
    if (/CoCodeAdmin\//i.test(ua)) return 'CoCodeAdmin iOS';
    if (/Electron\//i.test(ua)) {
      if (/Macintosh|Mac OS X/i.test(ua)) return 'macOS';
      if (/Windows/i.test(ua)) return 'Windows';
      if (/Linux/i.test(ua)) return 'Linux';
      return '';
    }
    let osLabel = '';
    if (/iPhone/i.test(ua)) osLabel = 'iPhone';
    else if (/iPad/i.test(ua)) osLabel = 'iPad';
    else if (/Android/i.test(ua)) osLabel = 'Android';
    else if (/Macintosh|Mac OS X/i.test(ua)) osLabel = 'macOS';
    else if (/Windows/i.test(ua)) osLabel = 'Windows';
    else if (/Linux/i.test(ua)) osLabel = 'Linux';

    let browser = '';
    if (/Edg\//i.test(ua)) browser = 'Edge';
    else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
    else if (/Firefox\//i.test(ua)) browser = 'Firefox';
    else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';

    if (osLabel && browser) return `${osLabel} ${browser}`;
    return osLabel || browser;
  }

  function sessionTimestamp(device) {
    const raw = Number((device && (device.lastUsedAt || device.createdAt)) || 0);
    return Number.isFinite(raw) ? raw : 0;
  }

  function dedupeKey(device) {
    const client = String((device && device.client) || 'unknown');
    const devId = String((device && device.deviceId) || '').trim();
    if (devId) return `dev:${client}:${devId}`;

    const ua = String((device && device.userAgent) || '').trim();
    const env = describeDeviceEnvironment(device);
    if (client === 'admin') {
      // Admin web sessions only live in sessionStorage per tab and often rotate IPs/browser patch versions.
      if (env) return `admin-env:${env}`;
      if (ua) return `admin-ua:${ua}`;
      return `admin-ip:${String((device && device.ip) || '')}`;
    }
    if (ua) return `ua:${client}:${ua}`;
    return `ip:${client}:${String((device && device.ip) || device?.id || '')}`;
  }

  /**
   * Collapse repeated historical sessions from the same client/browser/device so
   * stale sign-ins do not flood the signed-in devices list, while keeping each
   * underlying session accessible for inspection and revocation.
   */
  function groupAccountDevices(devices) {
    const list = Array.isArray(devices) ? devices.slice() : [];
    list.sort((a, b) => {
      if (Boolean(a?.isCurrent) !== Boolean(b?.isCurrent)) return a?.isCurrent ? -1 : 1;
      return sessionTimestamp(b) - sessionTimestamp(a);
    });

    const groups = [];
    const byKey = new Map();

    for (const device of list) {
      if (!device || !device.id) continue;
      if (device.isCurrent) {
        groups.push({ primary: device, duplicates: [], env: describeDeviceEnvironment(device) });
        continue;
      }
      const key = dedupeKey(device);
      const existing = byKey.get(key);
      if (!existing) {
        const entry = { primary: device, duplicates: [], env: describeDeviceEnvironment(device) };
        byKey.set(key, entry);
        groups.push(entry);
      } else {
        existing.duplicates.push(device);
      }
    }
    return groups;
  }

  const api = { describeDeviceEnvironment, groupAccountDevices };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AccountSessions = api;
})(typeof window !== 'undefined' ? window : globalThis);
