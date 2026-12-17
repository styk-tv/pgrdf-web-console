import assert from 'node:assert/strict';
import { test } from 'node:test';
import { numericColumn, viewRows } from '../src/graph/rows.js';

const rows = [
  ['http://www.w3.org/2002/07/owl#Class', '59'],
  ['http://www.w3.org/2002/07/owl#ObjectProperty', '60'],
  ['urn:x:b', ''],
  ['urn:x:a', '9'],
];

test('a numeric column sorts as numbers, empty cells last either way, ties keep the answer order', () => {
  assert.equal(numericColumn(rows, 1), true);
  assert.equal(numericColumn(rows, 0), false);
  assert.deepEqual(viewRows(rows, { col: 1, dir: 1 }).map((x: { at: number }) => x.at), [3, 0, 1, 2]);
  assert.deepEqual(viewRows(rows, { col: 1, dir: -1 }).map((x: { at: number }) => x.at), [1, 0, 3, 2]);
  assert.deepEqual(viewRows(rows).map((x: { at: number }) => x.at), [0, 1, 2, 3], 'no column: the order the query gave');
});

test('a text column sorts by its text; narrowing matches any case and an IRI by its short name', () => {
  assert.deepEqual(viewRows(rows, { col: 0, dir: 1 }).map((x: { at: number }) => x.at), [0, 1, 3, 2]);
  assert.deepEqual(viewRows(rows, { text: 'OWL:class' }).map((x: { at: number }) => x.at), [0]);
  assert.deepEqual(viewRows(rows, { text: 'urn:x' }).map((x: { at: number }) => x.at), [2, 3]);
  assert.deepEqual(viewRows(rows, { text: '  ' }).length, 4, 'blank text narrows nothing');
  assert.deepEqual(viewRows(rows, { text: 'nothing like it' }), []);
});

test('the keyboard walks the IRI cells of the results: across a row, down a column, skipping the rest', async () => {
  const { nextCell } = await import('../src/graph/rows.js');
  // rows × cols, true where an IRI sits
  const g = [
    [true, false, true],
    [false, false, true],
    [true, true, false],
  ];
  const iri = (i: number, j: number) => !!g[i]?.[j];
  assert.deepEqual(nextCell(3, 3, iri, 0, 0, 'ArrowRight'), { i: 0, j: 2 }, 'skips the literal');
  assert.equal(nextCell(3, 3, iri, 0, 2, 'ArrowRight'), null, 'nothing further');
  assert.deepEqual(nextCell(3, 3, iri, 0, 0, 'ArrowDown'), { i: 2, j: 0 }, 'down the column, over an empty cell');
  assert.deepEqual(nextCell(3, 3, iri, 2, 1, 'ArrowUp'), null);
  assert.deepEqual(nextCell(3, 3, iri, 1, 2, 'Home'), { i: 1, j: 2 }, 'the row’s first IRI');
  assert.deepEqual(nextCell(3, 3, iri, 2, 0, 'End'), { i: 2, j: 1 }, 'the row’s last IRI');
  assert.equal(nextCell(3, 3, iri, 0, 0, 'x'), null);
});
