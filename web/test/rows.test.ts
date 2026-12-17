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
