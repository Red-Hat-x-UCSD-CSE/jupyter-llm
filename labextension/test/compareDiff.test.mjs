// Run: node test/compareDiff.test.mjs (after tsc).
import assert from 'node:assert/strict';
import { differingLines } from '../lib/compareDiff.js';

const mean = '# Load\nscores = [1, 2]\n\n# Average\naverage = sum(scores) / len(scores)\n\n# Filter\nabove = [s for s in scores if s >= average]';
const median = '# Load\nscores = [1, 2]\n\n# Average\nimport numpy as np\naverage = np.median(scores)\n\n# Filter\nabove = [s for s in scores if s >= average]';
const [left, right] = differingLines(mean, median);
assert.deepEqual([...left], [4]);
assert.deepEqual([...right].sort(), [4, 5]);
assert.deepEqual(differingLines(mean, mean).map(set => set.size), [0, 0]);
// A line present elsewhere in the other side but out of order still counts as different.
const [l2, r2] = differingLines('a\nb\nc', 'c\nb\na');
assert.ok(l2.size >= 2 && r2.size >= 2);
console.log('compareDiff: all passed');
