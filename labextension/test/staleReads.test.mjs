// Run: node test/staleReads.test.mjs (after tsc).
import assert from 'node:assert/strict';
import { namesRead, namesMade, externalReads, staleReadWarning } from '../lib/staleReads.js';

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

// Review cases (L6). Made by a step: def, class, for, import, annotated and bracketed targets, with … as.
const made = namesMade([
  'def helper(x):', '    total = x + 1', '    return total',
  'class Model:', '    size = 3',
  'for student, score in rows:', '    seen = student',
  'import numpy as np', 'from math import sqrt, pi as PI', 'import os.path',
  'result: list = []', '(lo, hi) = 1, 2', '[a, b] = 3, 4',
  'with open(f) as handle:', '    text = handle.read()'
].join('\n'), []);
for (const name of ['helper', 'Model', 'student', 'score', 'seen', 'np', 'sqrt', 'PI', 'os', 'result', 'lo', 'hi', 'a', 'b', 'handle', 'text']) {
  assert.ok(made.has(name), `${name} should count as made`);
}
// Names local to a function body are not the step's values.
assert.ok(!made.has('total') && !made.has('x') && !made.has('size'));

// Reads from outside the user's cell: not keyword-argument names, not deleted names,
// not names the cell set itself before reading them.
assert.deepEqual([...externalReads('f(average=3)')].sort(), ['f']);
assert.ok(!externalReads('del average').has('average'));
assert.ok(!externalReads('average = 5\nprint(average)').has('average'));
assert.ok(externalReads('print(average)\naverage = 5').has('average'));
assert.ok(externalReads('average += 1').has('average'));
assert.ok(externalReads('print(f"{value:{width}}")').has('width'));

const shadowed = staleReadWarning('cell_result = "mine"\nprint(cell_result)', steps);
assert.equal(shadowed, null);
const viaDef = [{ number: '①', title: 'Helpers', code: 'def helper(x):\n    return x * 2', outputs: [], stale: true }];
assert.match(staleReadWarning('print(helper(3))', viaDef), /helper comes from ① Helpers/);

console.log('staleReads: all passed');
