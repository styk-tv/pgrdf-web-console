import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSummaryCache } from './summary-cache.ts';

const key = (over: Partial<{ graph_id: number; counts_scanned_at: string | null; change_seq: number; verified: boolean }> = {}) =>
  ({ graph_id: 1, counts_scanned_at: 't1', change_seq: 41, verified: true, ...over });
const AT = '2026-03-03T00:00:00.000Z';

test('a graph nothing was computed for is absent', () => {
  assert.deepEqual(createSummaryCache().lookup(key()), { state: 'absent' });
});

test('a part is cached while the graph id, the count stamp and the change sequence still match', () => {
  const c = createSummaryCache();
  c.store(key(), 'classes', [['C', 9]], AT);
  assert.deepEqual(c.lookup(key()), { state: 'cached', change_seq: 41, classes: { rows: [['C', 9]], computed_at: AT } });
});

test('it is stale, and still shown, once the change sequence has moved', () => {
  const c = createSummaryCache();
  c.store(key(), 'classes', [['C', 9]], AT);
  const s = c.lookup(key({ change_seq: 42 }));
  assert.equal(s.state, 'stale');
  assert.deepEqual(s.classes?.rows, [['C', 9]]);
});

test('it is stale once the count stamp differs: a restore, or a graph id bound again', () => {
  const c = createSummaryCache();
  c.store(key(), 'classes', [['C', 9]], AT);
  assert.equal(c.lookup(key({ counts_scanned_at: 't2' })).state, 'stale');
});

test('it is never cached for a graph whose counts are not verified', () => {
  const c = createSummaryCache();
  c.store(key(), 'classes', [['C', 9]], AT);
  assert.equal(c.lookup(key({ verified: false })).state, 'stale');
});

test('nothing is stored under an unverified key', () => {
  const c = createSummaryCache();
  assert.equal(c.store(key({ verified: false }), 'classes', [['C', 9]], AT), false);
  assert.deepEqual(c.lookup(key()), { state: 'absent' });
});

test('both parts of one graph sit in one entry', () => {
  const c = createSummaryCache();
  c.store(key(), 'classes', [['C', 9]], AT);
  c.store(key(), 'predicates', [['p', 40]], AT);
  const s = c.lookup(key());
  assert.deepEqual([s.classes?.rows, s.predicates?.rows], [[['C', 9]], [['p', 40]]]);
});

test('a part computed for newer content drops what was computed for older content', () => {
  const c = createSummaryCache();
  c.store(key(), 'classes', [['C', 9]], AT);
  c.store(key({ change_seq: 42 }), 'predicates', [['p', 41]], AT);
  const s = c.lookup(key({ change_seq: 42 }));
  assert.equal(s.state, 'cached');
  assert.equal(s.classes, undefined, 'classes of sequence 41 are not shown beside predicates of 42');
});

test('the cache holds a bounded number of graphs and lets the oldest go', () => {
  const c = createSummaryCache({ maxEntries: 2 });
  for (const id of [1, 2, 3]) c.store(key({ graph_id: id }), 'classes', [['C', id]], AT);
  assert.equal(c.lookup(key({ graph_id: 1 })).state, 'absent');
  assert.equal(c.lookup(key({ graph_id: 3 })).state, 'cached');
});
