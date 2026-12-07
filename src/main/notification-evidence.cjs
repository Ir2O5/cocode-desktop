'use strict';

/*
 * Evidence helper for the macOS notification fallback.
 *
 * `deliveredBytes()` only reports how much payload the notification database
 * holds for this bundle. That number cannot tell "the banner was dropped"
 * apart from "this database does not track us at all" — and when macOS
 * rebuilds a corrupt database (db.corrupt) every bundle reads as 0. Treating
 * both cases as a dropped banner made the app play its fallback sound on top
 * of every notification.
 */

/**
 * True only when the database is known to track this bundle and did not grow.
 * @param {number|null} before payload bytes before the banner was posted
 * @param {number|null} after payload bytes 1.5s later
 */
function bannerDropped(before, after) {
  if (typeof before !== 'number' || typeof after !== 'number') return false;
  if (after > before) return false; // delivered
  if (before === 0) return false; // no history: this database proves nothing
  return true; // the bundle had records, but this banner added none
}

module.exports = { bannerDropped };
