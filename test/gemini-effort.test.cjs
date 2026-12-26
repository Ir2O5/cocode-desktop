'use strict';

const assert = require('node:assert/strict');
const { setRoutes, acpModel } = require('../src/main/gemini-effort.cjs');
const { catalogFor, nativeLevelsFor } = require('../src/main/model-profiles.cjs');
const { matchModelId } = require('../src/renderer/public-text.js');

const anti = 'Gemini-4-Hydrogen';
const official = 'Official-Gemini-4-Hydrogen';
const helium = 'Gemini-4-helium';
const legacyHelium = 'Official-Gemini-Helium';
const old = [{ id: 'Gemini-4-Hydrogen' }];
setRoutes([
  { id: anti, geminiEffortRouting: true, reasoningEfforts: ['high', 'low'] },
  { id: official, geminiEffortRouting: true, reasoningEfforts: ['xhigh', 'medium', 'not-an-effort'], defaultReasoningEffort: 'medium' },
  { id: helium, geminiEffortRouting: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium' },
  { id: legacyHelium, geminiEffortRouting: true, reasoningEfforts: ['low', 'medium'], defaultReasoningEffort: 'low' },
  { id: 'Gemini-4-Carbon', reasoningEfforts: ['xhigh'] }
]);

assert.deepEqual(nativeLevelsFor(anti).map((item) => item.effort), ['low', 'high']);
assert.deepEqual(catalogFor(official).supported_reasoning_levels.map((item) => item.effort), ['medium', 'xhigh']);
assert.equal(catalogFor(official).default_reasoning_level, 'medium');
assert.equal(acpModel(official, 'xhigh'), `${official}--cocode-effort-xhigh`);
assert.equal(acpModel(official, 'medium'), `${official}--cocode-effort-medium`);
assert.equal(acpModel(anti, 'xhigh'), `${anti}--cocode-effort-high`);
assert.deepEqual(nativeLevelsFor(helium).map((item) => item.effort), ['low', 'medium', 'high', 'xhigh']);
assert.equal(catalogFor(helium).default_reasoning_level, 'medium');
assert.equal(acpModel(helium, 'xhigh'), `${helium}--cocode-effort-xhigh`);
assert.equal(acpModel(legacyHelium, 'xhigh'), `${legacyHelium}--cocode-effort-low`);
assert.equal(acpModel('Gemini-4-Carbon', 'xhigh'), 'Gemini-4-Carbon');
assert.equal(matchModelId('official/gemini-4-hydrogen-xhigh', [...old, { id: official }]), official);
assert.equal(matchModelId('official/gemini-4-hydrogen-xhigh', old), 'official/gemini-4-hydrogen-xhigh');
assert.equal(matchModelId('gemini-4-hydrogen-low', old), anti);

setRoutes([]);
assert.equal(acpModel(official, 'xhigh'), official);
console.log('Gemini effort picker, catalog and ACP transport: passed');
