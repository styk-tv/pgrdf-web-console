import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_VISITED, describe, isAt, readVisited, remember, writeVisited } from '../src/graph/visited.js';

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

test('a level once read says what it held; nothing else changes', () => {
  const v = remember(remember([], [g], 1), [g, t('urn:a')], 2);
  const d = describe(v, [g, t('urn:a')], 'term · 3 links out, 1 in');
  assert.equal(d[0].line, 'term · 3 links out, 1 in');
  assert.equal(d[1].line, undefined, 'only the level described');
  assert.equal(describe(d, [g, t('urn:a')], 'term · 3 links out, 1 in'), d, 'the same line: the same list');
  assert.equal(describe(d, [g, t('urn:zz')], 'x'), d, 'a level not in the list: the same list');
  assert.equal(describe(d, [g], ''), d, 'an empty line (still reading) changes nothing');
});

test('drawn rows are not a level to come back to; a class is one level with or without its count', () => {
  const rows = { kind: 'rows', label: 'query' };
  assert.deepEqual(remember([], [g, rows], 1), [], 'rows are left out');
  const c = (count?: number | null) => ({ kind: 'class', graph: 'urn:g', cls: 'urn:C', ...(count === undefined ? {} : { count }) });
  let v = remember([], [g, c(60)], 1);
  v = remember(v, [g, c()], 2);
  v = remember(v, [g, c(null)], 3);
  assert.equal(v.length, 1, 'met once');
  assert.ok(isAt(v[0], [g, c(60)]), 'here, however it was reached');
});
