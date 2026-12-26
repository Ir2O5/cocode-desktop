'use strict';

/* Runs the model picker's real, DOM-free code from app.js for the unit tests. */

const { appSource } = require('./renderer-source.cjs');

const APP = appSource();

function pickerSource() {
  const start = APP.indexOf('  /* model-families:start */');
  const end = APP.indexOf('  function modelMenu(', start);
  if (start < 0 || end < 0) throw new Error('model picker source not found in app.js');
  return APP.slice(start, end);
}

/** `storage` is a Map standing in for localStorage; `threadPrefs` seeds first-run recents. */
function loadPicker({ storage = new Map(), threadPrefs = {}, lang = 'zh' } = {}) {
  const tr = (s, args) => String(s).replace(/\{(\d+)\}/g, (_, i) => args[i]);
  const localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
  return new Function('tr', 'window', 'localStorage', 'loadThreadPrefs', `${pickerSource()}
    return { modelFamily, modelMatchesQuery, isMediaModel, sortPickerModels, pickerGroups, shortPrice, priceColumns,
      modelNote, modelTags, discountLabel, modelAccent, modelSections, loadRecentModels, rememberRecentModel, MODEL_SECTIONS, MODEL_ACCENTS };`)(
    tr, { I18N: { lang } }, localStorage, () => threadPrefs);
}

/** The list for one state, flattened to ids: `families` maps family name → ids. */
function listOf(models, options = {}) {
  const groups = loadPicker().pickerGroups({ models, ...options });
  const flat = groups.filter((g) => g.models);
  const folded = groups.find((g) => g.families);
  return {
    titles: groups.map((g) => g.title),
    rows: flat.flatMap((g) => g.models.map((m) => m.id)),
    familyNames: folded ? folded.families.map((f) => f.family.name) : [],
    families: Object.fromEntries((folded ? folded.families : []).map((f) => [f.family.name, f.models.map((m) => m.id)]))
  };
}

module.exports = { APP, loadPicker, listOf };
