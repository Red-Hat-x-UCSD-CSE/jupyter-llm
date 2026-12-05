// Run: node test/staleReads.test.mjs (after tsc).
import assert from 'node:assert/strict';
import { namesRead, namesMade, staleReadWarning } from '../lib/staleReads.js';

// Reads: names used, not text in strings or comments, not attributes.
assert.deepEqual([...namesRead("print(cell_result)  # average")].sort(), ['cell_result', 'print']);
assert.ok(!namesRead("print('average is', x)").has('average'));
assert.ok(namesRead('print(f"mean = {average:.1f}")').has('average'));
assert.ok(!namesRead('df.average').has('average'));

// Made: declared outputs plus names the code assigns at the start of a line.
assert.deepEqual([...namesMade('above, below = 1, 2\ncell_result = "x"\nif cell_result == "y":\n    pass', ['above_average_students'])].sort(),
  ['above', 'above_average_students', 'below', 'cell_result']);
assert.ok(!namesMade('x == 1', []).has('x'));

// The real case: step 2 reran, step 3 needs a run, and the user's print reads step 3's result.
const steps = [
  { number: '①', title: 'Load Data', code: 'scores = [1, 2]', outputs: ['scores'], stale: false },
  { number: '②', title: 'Compute Average', code: 'average = sum(scores) / len(scores)', outputs: ['average'], stale: false },
  { number: '③', title: 'Filter Above Average', code: "above = [s for s in scores if s >= average]\ncell_result = 'Students: ' + str(above)", outputs: ['above'], stale: true }
];
assert.equal(staleReadWarning('print (cell_result)', steps),
  'cell_result comes from ③ Filter Above Average, which needs a run, so this output may be outdated.');

// Nothing outdated read: no warning.
assert.equal(staleReadWarning('print(average)', steps), null);
assert.equal(staleReadWarning('print(cell_result)', steps.map(step => ({ ...step, stale: false }))), null);

// Several names, several steps.
const twoStale = steps.map(step => ({ ...step, stale: step.number !== '①' }));
assert.equal(staleReadWarning('print(average, above, cell_result)', twoStale),
  'average comes from ② Compute Average and above, cell_result come from ③ Filter Above Average, which need a run, so this output may be outdated.');

// A name a later step reassigns counts for the last step that makes it.
const remade = [...steps.slice(0, 2), { ...steps[2], code: 'average = 0', outputs: [], stale: true }];
assert.match(staleReadWarning('print(average)', remade), /from ③/);

console.log('staleReads: all passed');
