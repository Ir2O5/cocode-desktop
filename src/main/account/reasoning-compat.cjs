'use strict';

// A confirmed missing item identifies an incompatible unencrypted history.
function removeMissingReasoning(buffer, errorText) {
  if (!buffer || !buffer.length) return null;
  let error;
  try {
    error = JSON.parse(errorText);
  } catch (_) {
    return null;
  }
  const message = error && error.error && error.error.message;
  const match = typeof message === 'string' &&
    message.match(/Item with id ['"](rs_[A-Za-z0-9_-]+)['"] not found/i);
  if (!match) return null;
  let body;
  try {
    body = JSON.parse(buffer.toString('utf8'));
  } catch (_) {
    return null;
  }
  if (!body || body.store !== false || !Array.isArray(body.input)) return null;
  const removable = (item) => item && typeof item === 'object' &&
    ((item.type === 'item_reference' && typeof item.id === 'string' && item.id.startsWith('rs_')) ||
     (item.type === 'reasoning' && typeof item.id === 'string' &&
      item.id.startsWith('rs_') &&
      !(typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0)));
  if (!body.input.some((item) => item && item.id === match[1] && removable(item))) return null;
  const original = body.input.length;
  body.input = body.input.filter((item) => !removable(item));
  if (body.input.length === original) return null;
  return Buffer.from(JSON.stringify(body), 'utf8');
}

module.exports = { removeMissingReasoning };
