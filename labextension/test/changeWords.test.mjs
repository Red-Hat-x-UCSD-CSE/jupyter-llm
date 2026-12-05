// Run: node test/changeWords.test.mjs (after tsc).
import assert from 'node:assert/strict';
import { CHANGE_LABELS, adaptHint, effectLines, impactBadge, impactReason } from '../lib/changeWords.js';

const names = { a: '① Load', b: '② Clean', c: '③ Group', d: '④ Plot', e: '⑤ Old' };
const lines = effectLines({
  generate: ['b'], remove: ['e'], keep: ['a', 'c', 'd'], rerun: ['c', 'd'],
  reasons: { b: 'its job changed', c: 'uses the result of ② Clean, which gets new code', d: 'uses the result of ③ Group, which needs a run' }
}, id => names[id]);
assert.deepEqual(lines.map(line => line.text), [
  'New code: ② Clean (its job changed)',
  'Needs run: ③ Group (uses the result of ② Clean, which gets new code)',
  'Needs run: ④ Plot (uses the result of ③ Group, which needs a run)',
  'Removes cell: ⑤ Old',
  'No change: ① Load'
]);

// Effects from an older kernel without rerun/reasons still read sensibly.
assert.deepEqual(effectLines({ generate: [], remove: [], keep: ['a'] }, id => names[id]).map(line => line.text), ['No change: ① Load']);

// The impact page uses the same words as the planner card and the Steps panel.
assert.equal(impactBadge('changed'), CHANGE_LABELS.newCode);
assert.equal(impactBadge('affected'), 'NEEDS RUN');
assert.equal(impactBadge('unaffected'), CHANGE_LABELS.noChange);
assert.equal(impactReason(['df'], true), 'uses df, which changed');
assert.equal(impactReason([], true), 'may use what changed');
assert.equal(impactReason([], false), "doesn't use anything that changed");
// After a planner change: point at the ⚠ only when one exists, naming the step and the button.
assert.equal(adaptHint([]), '');
assert.equal(adaptHint([{ step: '③ Split train and test data', upstream: '② Define target and features' }]),
  '③ Split train and test data was written for the old ② Define target and features. In the Steps panel, its ⚠ ASK AI TO ADAPT IT checks whether its code still fits.');
assert.equal(adaptHint([{ step: '③ Split', upstream: '② Define' }, { step: '④ Prepare', upstream: '② Define' }]),
  '③ Split and ④ Prepare were written for the old ② Define. In the Steps panel, their ⚠ ASK AI TO ADAPT IT checks whether their code still fits.');
console.log('changeWords ok');
