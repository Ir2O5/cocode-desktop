'use strict';

/*
 * Turn the driver's error text into a machine-readable recovery hint.
 *
 * Skydive exposes structured codes (userIntervened, screenLocked, …). The
 * Cocode-cua driver mostly returns prose; a model then often retries the same
 * call or stops. This module appends one short line to the tool result:
 *
 *   [cocode-recovery] code=stale_element retryable=yes next=...
 *
 * It never changes permissions or the error itself, only tells the model what
 * to do next. Unknown errors pass through untouched.
 */

const RULES = [
  {
    code: 'driver_restarted',
    retryable: true,
    re: /screen driver (?:restarted while|did not answer)/i,
    next: 're-read the screen first: the action may already have happened. Old element tokens and capture ids are gone; repeat the action only if the new read shows it did not take effect'
  },
  {
    code: 'driver_unavailable',
    retryable: false,
    re: /screen driver could not be started/i,
    next: 'try the read once more; if it fails again, tell the user screen control is not running and ask them to restart CoCode'
  },
  {
    code: 'stale_element',
    retryable: true,
    re: /element_token .*older read|stale element|invalid element token/i,
    next: 're-read get_window_state (fresh snapshot) and use the new token'
  },
  {
    code: 'window_gone',
    retryable: true,
    re: /window_id_not_found|window .*not found|window_owner_pid_mismatch/i,
    next: 'list_windows again and pick an on-screen window'
  },
  {
    code: 'window_resized',
    retryable: true,
    re: /in the screenshot these pixels come from|the window changed size/i,
    next: 'the window has another size now, so its layout moved: take a new get_window_state screenshot and read the coordinates again'
  },
  {
    code: 'point_outside_window',
    retryable: true,
    re: /lies outside window \d+'s/i,
    next: 'take a new get_window_state screenshot; x,y are pixels of that picture, not screen coordinates'
  },
  {
    code: 'point_covered',
    retryable: true,
    re: /point_covered:/i,
    next: 're-read the window and target the control by element_token. Reuse pixel input only after checking the spot is visible'
  },
  {
    code: 'background_uipi_blocked',
    retryable: false,
    re: /background_uipi_blocked|\bUIPI\b|higher-integrity (?:window|target)/i,
    next: 'Windows privilege isolation can block this input. Do not retry or elevate CoCode. Ask the user to handle the protected step, then verify the result'
  },
  {
    code: 'background_occluded',
    retryable: false,
    re: /background_occluded|occluded by another window/i,
    next: 'check the target window for partial effects first. If the action is still needed, use a UIA element_token instead of the covered point. Do not raise the window'
  },
  {
    code: 'screen_control_stopped',
    retryable: false,
    re: /the user stopped screen control/i,
    next: 'stop here, do not retry; say what was done so far and wait for the user'
  },
  {
    code: 'input_busy',
    retryable: true,
    re: /a previous call's input is still finishing/i,
    next: 'another action is still running: re-read the screen, then decide again'
  },
  {
    code: 'app_not_running',
    retryable: true,
    re: /appNotRunning|runningApplicationNotFound|app(?:lication)? is not running|no such application/i,
    next: 'launch_app or bring_to_front, then re-read',
    nextWindow: 'check list_windows for the target. If it is closed, ask the user to open it'
  },
  {
    code: 'ax_tree_empty',
    retryable: true,
    re: /ax_tree_empty|no actionable elements|non-AX surface|canvas\/WebGL\/custom-drawn/i,
    next: 'use include_accessibility_tree:false and act by pixel coordinates from the screenshot; if the window cannot be driven at all, get_desktop_state shows what is in the way'
  },
  {
    code: 'screen_locked',
    retryable: false,
    re: /screen_locked|screen is locked|lock screen/i,
    next: 'ask the user to unlock the session, then re-read'
  },
  {
    code: 'app_unresponsive',
    retryable: true,
    re: /app_unresponsive|main thread is not answering|app is not responding|app_lookup_timeout/i,
    next: 'wait a moment and re-read; input cannot reach a blocked main thread'
  },
  {
    code: 'portal_denied',
    retryable: false,
    re: /xdg-desktop-portal Screenshot denied|portal ScreenCast start was refused|portal start response error \(user denied\?\)/i,
    next: 'stop the capture or input attempt. Let the user handle the desktop portal prompt. Do not retry a dismissed request'
  },
  {
    code: 'keyboard_layout_unavailable',
    retryable: false,
    re: /the active keyboard layout has no key for/i,
    next: 'read the field first. For a full replacement use set_value on an editable element and verify the value. For insertion, ask the user if no targeted input is available'
  },
  {
    code: 'permissions',
    retryable: false,
    re: /permissionsNotGranted|permissionsPending|not authorized|accessibility.*(?:denied|not granted)|screen recording.*(?:denied|not granted)|TCC/i,
    next: 'stop and let the user handle the system permission request',
    nextMac: 'ask the user to grant Accessibility and Screen Recording to CoCode, then restart it'
  },
  {
    code: 'user_interrupted',
    retryable: false,
    re: /user_interrupted|user took control|user took over|userIntervened|interrupted:?\s*"?user_input|user is using the (?:mouse|keyboard)/i,
    next: 'the user physically took control; stop this turn’s screen actions now, do not retry the same click or key, tell the user what you were doing and wait for their next instruction',
    nextWindow: 'the user is using the computer; this does not end your task: re-read the window and continue in the background from the step that did not run. Window-level work is not a takeover yield.'
  },
  {
    code: 'unsupported_display_selection',
    retryable: false,
    re: /display_id and overview are only available on macOS/i,
    next: 'omit display_id and overview for a supported desktop capture. Use list_windows and get_window_state to locate a window on another display',
    nextWindow: 'locate the target with list_windows and use get_window_state for that window'
  },
  {
    code: 'unknown_display',
    retryable: true,
    re: /unknown_display_id|display .* not found|no such display/i,
    next: 'use list_windows and get_window_state for the target window. Use a fresh window capture for coordinates',
    nextMac: 'if list_displays is available, use a current display_id. Otherwise locate the window with list_windows',
    nextWindow: 'locate the target with list_windows and take a fresh get_window_state capture'
  },
  {
    code: 'missing_capture',
    retryable: true,
    re: /display_id_requires_capture|display_id.*capture|capture_id.*required/i,
    next: 'read the same target again and use its capture_id. Use get_window_state for windows and get_desktop_state for desktop actions',
    nextWindow: 'call get_window_state for the same window and use its new capture_id'
  },
  {
    code: 'background_unavailable',
    retryable: false,
    re: /background_unavailable|background (?:input|pixel click|scroll|wheel|pointer|keyboard|delivery)[^.]{0,80}(?:not available|unavailable|unsupported|not supported)|does not support background|no focus-free input backend|no libei input backend/i,
    next: 'ignore foreground retry advice and check for partial effects. Use element_token or set_value for field replacement in the same window. If unavailable, report the limitation and never take the pointer or keyboard from the user'
  },
  {
    code: 'stale_frame',
    retryable: true,
    re: /stale input context|pointer changed displays|DisplayFrameFence|frame .*stale|wait for a fresh picture/i,
    next: 're-read the target display and use the new capture_id'
  },
  {
    code: 'desktop_scope_disabled',
    retryable: true,
    re: /desktop_scope_disabled|screen-absolute clicks require desktop scope/i,
    next: 'pass pid and window_id with x,y read from that window\'s screenshot; scope:"desktop" input is available in 接管 only'
  }
];

function hint(rule, { mode, platform = process.platform } = {}) {
  if (!rule) return null;
  const { code } = rule;
  const retryable = rule.retryable || (mode === 'window' && code === 'user_interrupted');
  const next = (mode === 'window' && rule.nextWindow) || (platform === 'darwin' && rule.nextMac) || rule.next;
  return { code, retryable, next, line: `[cocode-recovery] code=${code} retryable=${retryable ? 'yes' : 'no'} next=${next}` };
}

/** The first matching recovery hint for an error text, or null. */
function annotate(text, opts) {
  const source = String(text || '');
  return hint(RULES.find((rule) => rule.re.test(source)), opts);
}

/**
 * Append the hint to the first text block of a tools/call result. Returns the
 * matched {code, retryable}, or null when nothing was added. Idempotent: a
 * second call does nothing (and reports null).
 */
function annotateResult(result, opts = {}) {
  if (!result || typeof result !== 'object') return null;
  const content = Array.isArray(result.content) ? result.content : [];
  const block = content.find((c) => c && c.type === 'text' && typeof c.text === 'string');
  if (!block || block.text.includes('[cocode-recovery]')) return null;
  // Structured refusals name their code directly; prefer it over prose so the
  // hint cannot be lost to wording changes in the driver's message.
  const sc = result.structuredContent && typeof result.structuredContent === 'object' ? result.structuredContent : null;
  const byCode = sc
    ? RULES.find((rule) => typeof sc.code === 'string' && rule.code === sc.code)
      || (sc.interrupted === 'user_input' ? RULES.find((rule) => rule.code === 'user_interrupted') : null)
    : null;
  const hit = byCode ? hint(byCode, opts) : annotate(block.text, opts);
  if (!hit) return null;
  // Native drivers attach a foreground recommendation even for UIPI and
  // Wayland refusals. Keep the diagnostic and remove the unusable shortcut.
  if (sc?.escalation?.recommended === 'foreground' && (opts.mode === 'window' || hit.code === 'background_uipi_blocked')) {
    delete sc.escalation;
    sc.suggestion = hit.next;
  }
  block.text = `${block.text.replace(/\s+$/, '')}\n${hit.line}`;
  return { code: hit.code, retryable: hit.retryable };
}

module.exports = { annotate, annotateResult, RULES };
