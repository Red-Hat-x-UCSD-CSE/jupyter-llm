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
process.exit(0); // the shared model keeps node alive
