// Run: node test/planStatus.test.mjs (after tsc).
import assert from 'node:assert/strict';
import { computeStepStatuses } from '../lib/planStatus.js';

const steps = [{ id: 'load', depends_on: [] }, { id: 'avg', depends_on: ['load'] }, { id: 'filter', depends_on: ['avg'] }];
const cell = (stepId) => ({ id: `c-${stepId}`, stepId, source: stepId });
const ran = (stepId, order) => [`c-${stepId}`, { source: stepId, order, ok: true }];

// All ran in order: all current.
assert.deepEqual(computeStepStatuses(steps, ['load', 'avg', 'filter'].map(cell), new Map([ran('load', 1), ran('avg', 2), ran('filter', 3)])),
  { load: 'current', avg: 'current', filter: 'current' });

// The reviewed bug: on W2, step 3 ran (with W1's leftover values) but its input step 2 has no cell yet.
assert.deepEqual(computeStepStatuses(steps, ['load', 'filter'].map(cell), new Map([ran('load', 1), ran('filter', 3)])),
  { load: 'current', avg: 'missing', filter: 'stale' });

// A user's own cell running in between changes nothing.
const runs = new Map([ran('load', 1), ran('avg', 2), ['mine', { source: 'print(x)', order: 3, ok: true }], ran('filter', 4)]);
assert.equal(computeStepStatuses(steps, ['load', 'avg', 'filter'].map(cell), runs).filter, 'current');

console.log('planStatus: all passed');
