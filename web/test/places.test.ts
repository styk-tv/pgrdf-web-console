import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { MAX_BOXES, MAX_PLACES, forgetPlace, readPlace, writePlace } from '../src/graph/places.js';

const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
};

test('a place comes back as it was saved, pins included', () => {
  const s = memory();
  writePlace(s, 'g:demo', [{ id: 'a', x: 1.234, y: -5 }, { id: 'b', x: 10, y: 20, fx: 10 }]);
  const got = readPlace(s, 'g:demo');
  assert.deepEqual(got.get('a'), { x: 1.2, y: -5, pinned: false });
  assert.deepEqual(got.get('b'), { x: 10, y: 20, pinned: true });
  assert.equal(readPlace(s, 'other').size, 0);
});

test('saving a place again replaces it and makes it the newest', () => {
  const s = memory();
  writePlace(s, 'one', [{ id: 'a', x: 0, y: 0 }]);
  writePlace(s, 'two', [{ id: 'a', x: 0, y: 0 }]);
  writePlace(s, 'one', [{ id: 'a', x: 9, y: 9 }]);
  const all = JSON.parse(s.m.get('pgrdf.places')!);
  assert.deepEqual(all.map((p: { place: string }) => p.place), ['one', 'two']);
  assert.equal(readPlace(s, 'one').get('a').x, 9);
});

test('a partial save keeps the boxes saved before, and moves the ones it has', () => {
  const s = memory();
  writePlace(s, 'g', [{ id: 'hub', x: 0, y: 0 }, { id: 'a', x: 50, y: 50, fx: 50 }]);
  writePlace(s, 'g', [{ id: 'hub', x: 5, y: 5 }]);
  const got = readPlace(s, 'g');
  assert.deepEqual(got.get('hub'), { x: 5, y: 5, pinned: false });
  assert.deepEqual(got.get('a'), { x: 50, y: 50, pinned: true });
});

test('what counts as a pin is the caller\'s rule', () => {
  const s = memory();
  writePlace(s, 'g', [{ id: 'door', kind: 'door', x: 0, y: 0, fx: 0 }, { id: 'a', x: 1, y: 1, fx: 1 }], (b: { kind?: string; fx?: number }) => b.kind !== 'door' && b.fx != null);
  assert.equal(readPlace(s, 'g').get('door').pinned, false);
  assert.equal(readPlace(s, 'g').get('a').pinned, true);
});

test('only the newest places and a bounded number of boxes are kept', () => {
  const s = memory();
  for (let i = 0; i < MAX_PLACES + 5; i++) writePlace(s, `p${i}`, [{ id: 'a', x: i, y: i }]);
  assert.equal(readPlace(s, 'p0').size, 0);
  assert.equal(readPlace(s, `p${MAX_PLACES + 4}`).size, 1);
  writePlace(s, 'big', Array.from({ length: MAX_BOXES + 50 }, (_, i) => ({ id: `n${i}`, x: i, y: 0 })));
  assert.equal(readPlace(s, 'big').size, MAX_BOXES);
});

test('positions that are not numbers are skipped', () => {
  const s = memory();
  writePlace(s, 'p', [{ id: 'a', x: NaN, y: 0 }, { id: 'b', x: 1, y: 2 }]);
  assert.deepEqual([...readPlace(s, 'p').keys()], ['b']);
});

test('a broken, full or missing store is not an error', () => {
  const broken = { getItem: () => '{not json', setItem: () => { throw new Error('quota'); } };
  assert.equal(readPlace(broken, 'p').size, 0);
  assert.doesNotThrow(() => writePlace(broken, 'p', [{ id: 'a', x: 1, y: 1 }]));
  assert.equal(readPlace(null, 'p').size, 0);
  assert.doesNotThrow(() => writePlace(null, 'p', []));
});

test('forgetting a place drops only that place, and forgetting it twice is harmless', () => {
  const s = memory();
  writePlace(s, 'g:a', [{ id: 'x', x: 1, y: 1, fx: 1 }]);
  writePlace(s, 'g:b', [{ id: 'y', x: 2, y: 2 }]);
  assert.equal(forgetPlace(s, 'g:a'), true);
  assert.equal(readPlace(s, 'g:a').size, 0);
  assert.equal(readPlace(s, 'g:b').size, 1, 'the other place stays');
  assert.equal(forgetPlace(s, 'g:a'), false);
  assert.equal(forgetPlace(null, 'g:b'), false);
});
