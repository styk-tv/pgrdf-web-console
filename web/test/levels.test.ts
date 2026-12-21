import { test } from 'node:test';
import assert from 'node:assert/strict';
import { levelOf, trailTo, upFrom } from '../src/records/levels.js';

test('no trail is the collections home', () => {
  assert.deepEqual(levelOf(''), { level: 'collections', collection: null, type: null });
  assert.deepEqual(levelOf('?graph=urn:a'), { level: 'collections', collection: null, type: null }, '?graph= only selects on the home');
});

test('a g: entry is the collection level, a c: after it the type level', () => {
  assert.deepEqual(levelOf('?at=g:urn:a'), { level: 'collection', collection: 'urn:a', type: null });
  assert.deepEqual(levelOf('?at=g:urn:a&at=c:urn:T'), { level: 'type', collection: 'urn:a', type: 'urn:T' });
});

test('a diff stands in its first collection', () => {
  assert.deepEqual(levelOf('?at=d:urn:a urn:b'), { level: 'collection', collection: 'urn:a', type: null });
});

test('a t: entry is ignored: its page comes later', () => {
  assert.deepEqual(levelOf('?at=g:urn:a&at=c:urn:T&at=t:urn:r'), { level: 'type', collection: 'urn:a', type: 'urn:T' });
  assert.deepEqual(levelOf('?at=g:urn:a&at=t:urn:r'), { level: 'collection', collection: 'urn:a', type: null });
});

test('the deepest c: entry is the type', () => {
  assert.equal(levelOf('?at=g:urn:a&at=c:urn:T&at=t:urn:r&at=c:urn:U').type, 'urn:U');
});

test('a name a read cannot hold goes no deeper than the level above it', () => {
  assert.equal(levelOf('?at=g:a b').level, 'collections');
  assert.deepEqual(levelOf('?at=g:urn:a&at=c:x>y'), { level: 'collection', collection: 'urn:a', type: null });
  assert.equal(levelOf('?at=c:urn:T').level, 'collections', 'a type with no collection');
});

test('going to a collection writes its trail and selection and keeps every other parameter', () => {
  assert.equal(trailTo({ collection: 'urn:a' }, '?lens=L&at=g:urn:b&sel=s'), '?lens=L&at=g%3Aurn%3Aa&graph=urn%3Aa');
});

test('the same collection and type keep the trail as it is, t: and sel with it', () => {
  const s = trailTo({ collection: 'urn:a', type: 'urn:T' }, '?at=g:urn:a&at=c:urn:T&at=t:urn:r&sel=x');
  const p = new URLSearchParams(s);
  assert.deepEqual(p.getAll('at'), ['g:urn:a', 'c:urn:T', 't:urn:r']);
  assert.equal(p.get('sel'), 'x');
  assert.equal(p.get('graph'), 'urn:a');
});

test('another type drops the deeper entries and the selection', () => {
  const p = new URLSearchParams(trailTo({ collection: 'urn:a', type: 'urn:U' }, '?at=g:urn:a&at=c:urn:T&at=t:urn:r&sel=x'));
  assert.deepEqual(p.getAll('at'), ['g:urn:a', 'c:urn:U']);
  assert.equal(p.get('sel'), null);
});

test('another collection drops text mode\'s focus, which belongs to the collection it was set in', () => {
  const p = new URLSearchParams(trailTo({ collection: 'urn:a' }, '?graph=urn:b&focus=urn:F&at=g:urn:b'));
  assert.equal(p.get('focus'), null);
  assert.equal(p.get('graph'), 'urn:a');
  const same = new URLSearchParams(trailTo({ collection: 'urn:a' }, '?graph=urn:a&focus=urn:F'));
  assert.equal(same.get('focus'), 'urn:F');
});

test('the home has no trail and keeps the collection selected', () => {
  assert.equal(trailTo({ collection: null }, '?graph=urn:a&at=g:urn:a&sel=s&lens=L'), '?graph=urn%3Aa&lens=L');
});

test('up goes one level: type → collection → home, and nowhere from the home', () => {
  assert.equal(upFrom('?at=g:urn:a&at=c:urn:T'), '?at=g%3Aurn%3Aa&graph=urn%3Aa');
  assert.equal(upFrom('?graph=urn:a&at=g:urn:a'), '?graph=urn%3Aa');
  assert.equal(upFrom('?graph=urn:a'), null);
});
