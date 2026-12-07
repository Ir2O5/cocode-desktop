'use strict';

function createMicrophonePermission(platform, systemPreferences) {
  let pending;
  let requested = false;
  return async () => {
    if (platform !== 'darwin') return true;
    if (pending) return pending;
    const status = systemPreferences.getMediaAccessStatus('microphone');
    if (status === 'granted') return true;
    if (status !== 'not-determined' || requested) return false;
    requested = true;
    pending = Promise.resolve().then(() => systemPreferences.askForMediaAccess('microphone'))
      .then((allowed) => allowed && systemPreferences.getMediaAccessStatus('microphone') === 'granted');
    try { return await pending; }
    finally { pending = null; }
  };
}

module.exports = { createMicrophonePermission };
