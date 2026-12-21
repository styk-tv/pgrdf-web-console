import { test } from 'node:test';
import assert from 'node:assert/strict';
import { carriedFrom } from '../src/graph/carry.js';

test('a list box comes back to its spot when it was drawn elsewhere (the class map) a moment ago', () => {
  const leaf = { id: 'class:x', tx: -300, ty: 0 };
  const onMap = { id: 'class:x', x: 40, y: 900 };
  assert.equal(carriedFrom(leaf, onMap, null, false), null, 'from the class map: start at its spot');
  const inList = { id: 'class:x', x: -290, y: 4, tx: -300, ty: 0 };
  assert.equal(carriedFrom(leaf, inList, null, false), inList, 'already in its list: stay');
  const pinned = { x: 5, y: 5, fx: 5, fy: 5 };
  assert.equal(carriedFrom(leaf, onMap, pinned, true), pinned, 'where the user pinned it wins on arrival');
});

test('a box with no spot keeps where it was, as before', () => {
  const box = { id: 'class:x' };
  const live = { id: 'class:x', x: 1, y: 2 };
  const kept = { x: 3, y: 4 };
  assert.equal(carriedFrom(box, live, kept, false), live);
  assert.equal(carriedFrom(box, live, kept, true), kept);
  assert.equal(carriedFrom(box, undefined, null, false), null);
});
