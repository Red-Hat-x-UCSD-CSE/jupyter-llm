// Run: node test/cellOrder.test.mjs (after tsc). Uses the real shared notebook model.
import assert from 'node:assert/strict';
import { YNotebook } from '@jupyter/ydoc';
import { placeCells } from '../lib/cellOrder.js';

const notebook = (keys) => {
  const model = new YNotebook();
  keys.forEach((key, i) => model.insertCell(i, key.startsWith('hand')
    ? { cell_type: 'markdown', source: key }
    : { cell_type: 'code', source: 'code_' + key, metadata: { aif: { id: key } } }));
  return model;
};
const managed = model => () => model.cells.map((cell, index) => ({ key: cell.getMetadata?.('aif')?.id, index })).filter(item => item.key);
const sources = model => model.cells.map(cell => cell.getSource());

// Non-adjacent swap: was [a, d, c, c] (b lost, c duplicated).
let model = notebook(['a', 'b', 'c', 'd']);
placeCells(model, managed(model), ['a', 'd', 'b', 'c']);
assert.deepEqual(sources(model), ['code_a', 'code_d', 'code_b', 'code_c']);

// Reverse order.
model = notebook(['a', 'b', 'c', 'd']);
placeCells(model, managed(model), ['d', 'c', 'b', 'a']);
assert.deepEqual(sources(model), ['code_d', 'code_c', 'code_b', 'code_a']);

// Hand-written cells keep their places.
model = notebook(['hand1', 'a', 'b', 'hand2', 'c']);
placeCells(model, managed(model), ['c', 'a', 'b']);
assert.deepEqual(sources(model), ['hand1', 'code_c', 'code_a', 'hand2', 'code_b']);

// Already in order: nothing moves.
model = notebook(['a', 'b']);
placeCells(model, managed(model), ['a', 'b']);
assert.deepEqual(sources(model), ['code_a', 'code_b']);
console.log('cellOrder: 4 passed');

// Copy-paste / duplicate / split: a second cell with the same step tag becomes the user's own cell.
{
  const { untagDuplicateSteps } = await import('../lib/cellOrder.js');
  const nb = new YNotebook();
  nb.insertCell(0, { cell_type: 'code', source: 'load', metadata: { aif: { id: 'load' } } });
  nb.insertCell(1, { cell_type: 'code', source: 'avg', metadata: { aif: { id: 'avg' } } });
  nb.insertCell(2, { cell_type: 'code', source: 'avg copy', metadata: { aif: { id: 'avg' } } });
  nb.insertCell(3, { cell_type: 'code', source: 'branch', metadata: { aif: { id: 'avg', branch: 'B' } } });
  assert.equal(untagDuplicateSteps(nb), 1);
  assert.deepEqual(nb.cells.map(cell => cell.getMetadata('aif')?.id ?? null), ['load', 'avg', null, 'avg']);
  assert.equal(nb.cells[2].getSource(), 'avg copy');
  // Nothing left to fix: no change.
  assert.equal(untagDuplicateSteps(nb), 0);
}
console.log('untagDuplicateSteps: passed');
// Own cells between steps keep their place when a workflow without those steps is built again.
{
  const { rememberPlaces, endInsertIndex } = await import('../lib/cellOrder.js');
  const nb = new YNotebook();
  const step = (i, id) => nb.insertCell(i, { cell_type: 'code', source: id, metadata: { aif: { id } } });
  const own = (i, source) => nb.insertCell(i, { cell_type: 'code', source });
  step(0, 'load'); own(1, 'cleanup'); step(2, 'avg'); step(3, 'names'); own(4, 'print');
  const steps = () => nb.cells.map((cell, index) => ({ key: cell.getMetadata?.('aif')?.id, index })).filter(item => item.key);
  rememberPlaces(nb, steps);
  assert.deepEqual(nb.cells[1].getMetadata('aif_place'), { before: 'avg' });
  assert.equal(nb.cells[4].getMetadata('aif_place'), undefined);
  // Switch to a workflow that has only load: avg and names go.
  nb.transact(() => { nb.deleteCell(3); nb.deleteCell(2); });
  rememberPlaces(nb, steps); // the record survives while avg is gone
  assert.deepEqual(nb.cells[1].getMetadata('aif_place'), { before: 'avg' });
  // Building avg puts it below cleanup but above print.
  const order = ['load', 'avg', 'names'];
  assert.equal(endInsertIndex(nb, steps, order, 'avg'), 2);
  nb.insertCell(2, { cell_type: 'code', source: 'avg', metadata: { aif: { id: 'avg' } } });
  assert.equal(endInsertIndex(nb, steps, order, 'names'), 3);
  // A step before the recorded one goes above cleanup.
  const nb2 = new YNotebook();
  nb2.insertCell(0, { cell_type: 'code', source: 'load', metadata: { aif: { id: 'load' } } });
  nb2.insertCell(1, { cell_type: 'code', source: 'cleanup', metadata: { aif_place: { before: 'names' } } });
  const steps2 = () => nb2.cells.map((cell, index) => ({ key: cell.getMetadata?.('aif')?.id, index })).filter(item => item.key);
  assert.equal(endInsertIndex(nb2, steps2, order, 'avg'), 2);
  assert.equal(endInsertIndex(nb2, steps2, ['load', 'names'], 'names'), 2);
  // Moved to the end below its step: the record is dropped.
  const nb3 = new YNotebook();
  nb3.insertCell(0, { cell_type: 'code', source: 'avg', metadata: { aif: { id: 'avg' } } });
  nb3.insertCell(1, { cell_type: 'code', source: 'cleanup', metadata: { aif_place: { before: 'avg' } } });
  rememberPlaces(nb3, () => [{ key: 'avg', index: 0 }]);
  assert.equal(nb3.cells[1].getMetadata('aif_place'), undefined);
}
console.log('own cell places: passed');
process.exit(0); // the shared model keeps node alive
