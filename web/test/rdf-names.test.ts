import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RDF_NAME, rdfNamesOn, setRdfNames } from '../src/records/rdf-names.jsx';

const fakeStore = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, m };
};

test('RDF names are off until asked for, and remembered once asked', () => {
  const s = fakeStore();
  assert.equal(rdfNamesOn(s), false);
  setRdfNames(true, s);
  assert.equal(rdfNamesOn(s), true);
  assert.equal(s.m.get('pgrdf.records.rdfnames'), '1');
  setRdfNames(false, s);
  assert.equal(rdfNamesOn(s), false);
});

test('a storage that throws reads as off and is never fatal', () => {
  const bad = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  assert.equal(rdfNamesOn(bad), false);
  assert.doesNotThrow(() => setRdfNames(true, bad));
});

test('every word has its RDF name', () => {
  for (const k of ['type', 'field', 'link', 'plainField', 'rule', 'vocabulary', 'parent', 'definition', 'name', 'records', 'anyRecordMay']) {
    assert.ok(String(RDF_NAME[k as keyof typeof RDF_NAME] || '').trim(), k);
  }
});
