import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cutAt, notReadLine, workedOutFrom, keepGroupOpen, clampCursor, inventoryAfter, dropChanged } from '../src/records/home-state.js';

test('a summary that came back full is marked cut; a shorter one is whole', () => {
  const rows = (k: number) => Array.from({ length: k }, (_, i) => ({ iri: `urn:T${i}`, n: 9 - i }));
  assert.equal(cutAt({ state: 'cached', rows: rows(5) }, 5).cut, true);
  assert.equal(cutAt({ state: 'cached', rows: rows(4) }, 5).cut, false);
  assert.equal(cutAt(null, 5), null);
});

test('a read that was not answered is said once, above the list', () => {
  assert.equal(notReadLine({ types: [], rules: { error: 'timed out' } }), 'Not read, so left out of every row: how many rules each holds.');
  assert.equal(notReadLine({ types: [] }), null);
});

test('only an answered read of the acts gives a date; anything else leaves it unknown', () => {
  assert.equal(workedOutFrom({ outcome: 'result', data: { acts: [{ act: 'validate', at: 'x' }, { act: 'materialize', at: '2026-12-01' }] } }), '2026-12-01');
  assert.equal(workedOutFrom({ outcome: 'result', data: { acts: [{ act: 'validate', at: 'x' }] } }), null);
  assert.equal(workedOutFrom(null), undefined);
  assert.equal(workedOutFrom({ outcome: 'refusal' }), undefined);
});

test('closing the selection keeps its group open, so the focused row stays', () => {
  const groups = [{ label: 'urn:a:', open: false, rows: [{ iri: 'urn:a:1' }] }, { label: 'others', open: true, rows: [{ iri: 'urn:z' }] }];
  assert.equal(keepGroupOpen(new Map(), groups, 'urn:a:1').get('urn:a:'), true);
  assert.equal(keepGroupOpen(new Map(), groups, 'urn:nowhere').size, 0);
  assert.equal(clampCursor(7, 3), 2);
  assert.equal(clampCursor(-1, 3), 0);
  assert.equal(clampCursor(4, 0), 0);
});

test('a failed reload keeps the list it had and says so; a first failure has nothing to keep', () => {
  const had = [{ iri: 'urn:a' }];
  assert.deepEqual(inventoryAfter(had, { error: 'fault' }), { graphs: had, failed: null, note: 'The list may be out of date: reading it again failed (fault).' });
  assert.deepEqual(inventoryAfter(null, { error: 'fault' }), { graphs: null, failed: 'fault', note: null });
  assert.deepEqual(inventoryAfter(had, { graphs: [{ iri: 'urn:b' }] }), { graphs: [{ iri: 'urn:b' }], failed: null, note: null });
});

test('what an inventory change names is forgotten; an unnamed change forgets everything', () => {
  const m = new Map([['urn:a', 1], ['urn:b', 2]]);
  assert.deepEqual([...dropChanged(m, ['urn:a']).keys()], ['urn:b']);
  assert.equal(dropChanged(m, undefined).size, 0);
  assert.equal(dropChanged(m, ['urn:zz']), m);
});
