import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_VISITED, isAt, readVisited, remember, writeVisited } from '../src/graph/visited.js';

const g = { kind: 'schema', graph: 'urn:g' };
const t = (iri: string) => ({ kind: 'iri', graph: 'urn:g', iri });

test('a level visited again moves to the front, by the newest way there', () => {
  let v = remember([], [g], 1);
  v = remember(v, [g, t('urn:a')], 2);
  v = remember(v, [g, t('urn:b')], 3);
  v = remember(v, [g, t('urn:b'), t('urn:a')], 4);
  assert.deepEqual(v.map((x: { at: number }) => x.at), [4, 3, 1]);
  assert.equal(v[0].trail.length, 3, 'the newest trail to urn:a is kept');
  assert.equal(isAt(v[1], [g, t('urn:b')]), true);
  assert.equal(remember(v, [], 9), v, 'the catalog is not a visit');
});

test('the list is capped and survives a store that refuses or holds junk', () => {
  let v: unknown[] = [];
  for (let i = 0; i < MAX_VISITED + 5; i++) v = remember(v as never[], [g, t(`urn:${i}`)], i);
  assert.equal(v.length, MAX_VISITED);
  const m = new Map<string, string>();
  const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, s: string) => void m.set(k, s) };
  writeVisited(v as never[], store);
  assert.equal(readVisited(store).length, MAX_VISITED);
  m.set('pgrdf.visited', '{not json');
  assert.deepEqual(readVisited(store), []);
  assert.deepEqual(readVisited(null as never), []);
});
