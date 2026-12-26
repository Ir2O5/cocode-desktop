'use strict';

// Cloud voice is a registered-account feature. API Key mode is deliberately
// excluded: those users keep the local SenseVoice model.
function voiceAvailable({ authMode, loggedIn } = {}) {
  return authMode === 'account' && Boolean(loggedIn);
}

module.exports = { voiceAvailable };
