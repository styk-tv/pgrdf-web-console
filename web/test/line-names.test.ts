import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { lineNames, nameSize } from '../src/graph/route.js';

type Pt = [number, number];
const across = (y: number, x0 = 0, x1 = 300): Pt[] => [[x0, y], [x1, y]];
const entry = (id: string, pts: Pt[], extra = {}) => ({ id, text: 'prov:wasGeneratedBy', pts, lit: false, rank: 3e9, ...extra });

test('a line name sits a step under the box names: 9 px on screen at k 1, never under 7, growing slower than the boxes', () => {
  assert.equal(nameSize(1) * 1, 9);
  assert.equal(nameSize(0.5) * 0.5, 7);
  assert.ok(nameSize(3) * 3 > 9 && nameSize(3) * 3 < 9 * 3, 'closer in it grows, less than the boxes do');
});

test('far out no line names; middling only the selection’s; near, every name that fits', () => {
  const lines = [entry('a', across(0)), entry('b', across(200), { lit: true })];
  assert.equal(lineNames(lines, [], 0.2).size, 0);
  assert.deepEqual([...lineNames(lines, [], 0.45).keys()], ['b']);
  assert.deepEqual([...lineNames(lines, [], 1).keys()].sort(), ['a', 'b']);
});

test('the closer you get, the more names fit: two lines 10 px apart', () => {
  const lines = [entry('a', across(0)), entry('b', across(10))];
  assert.equal(lineNames(lines, [], 0.7).size, 1, 'at 0.7 the names are too tall for the gap');
  assert.equal(lineNames(lines, [], 1.6).size, 2, 'close in both read');
});

test('the selection’s names come first, then the heaviest lines', () => {
  const lines = [entry('light', across(0), { rank: 3e9 + 1 }), entry('heavy', across(4), { rank: 3e9 + 9 }), entry('lit', across(8), { lit: true })];
  assert.deepEqual([...lineNames(lines, [], 1).keys()], ['lit']);
  const two = [entry('light', across(0), { rank: 3e9 + 1 }), entry('heavy', across(4), { rank: 3e9 + 9 })];
  assert.deepEqual([...lineNames(two, [], 1).keys()], ['heavy']);
});

test('a name never sits on a box', () => {
  const lines = [entry('a', across(0))];
  assert.equal(lineNames(lines, [{ x0: 100, y0: -20, x1: 200, y1: 20 }], 1).size, 0);
});

test('each kept name says where it goes, sized for the zoom', () => {
  const at = lineNames([entry('a', across(100))], [], 0.7).get('a');
  assert.equal(at.anchor, 'middle');
  assert.equal(at.x, 150);
  assert.ok(at.y < 100, 'above a run that goes across');
});

test('near, the names of links; a kind-of, a type or an import names itself only close in', () => {
  const lines = [entry('link', across(0)), entry('kind', across(200), { text: 'rdfs:subClassOf', rank: 1e9 })];
  assert.deepEqual([...lineNames(lines, [], 0.75).keys()], ['link']);
  assert.deepEqual([...lineNames(lines, [], 1).keys()].sort(), ['kind', 'link']);
  assert.deepEqual([...lineNames([entry('kind', across(0), { rank: 1e9, lit: true })], [], 0.45).keys()], ['kind'], 'the selection’s, whatever they are');
});
