import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { selectedFrom } from '../src/records/collections.js';

const read = (f: string) => readFileSync(new URL(`../src/records/${f}`, import.meta.url), 'utf8');

test('the address picks the collection: ?graph= first, then the trail, never one not held', () => {
  assert.equal(selectedFrom('?graph=urn:a&at=g:urn:b', ['urn:a', 'urn:b']), 'urn:a');
  assert.equal(selectedFrom('?at=g:urn:b&at=c:urn:T', ['urn:a', 'urn:b']), 'urn:b');
  assert.equal(selectedFrom('?graph=a b<c', ['urn:a']), null);
});

test('the list is one Tab stop, named, with the selected row marked', () => {
  const src = read('home.jsx');
  assert.match(src, /role="listbox"/);
  assert.match(src, /aria-label="collections"/);
  assert.match(src, /aria-selected=\{/);
  assert.match(src, /tabIndex=\{[^}]*\? 0 : -1\}/);
});

test('Records makes no write call', () => {
  for (const f of ['reads.js', 'home.jsx', 'records-app.jsx']) {
    assert.doesNotMatch(read(f), /API\.call\("(validate|materialize|checkpoint|import|update|derive|carve|graph_op|admit|backup)"/, f);
  }
});
