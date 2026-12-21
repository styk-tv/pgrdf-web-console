import { test } from 'node:test';
import assert from 'node:assert/strict';
import { carry, trailOf } from '../src/shell/address.js';

// One address for the three modes (Records spec §7): the place a reader is at moves with them
// between records, graph and text.
const read = (s: string) => { const p = new URLSearchParams(s); return { graph: p.get('graph'), focus: p.get('focus'), at: p.getAll('at'), sel: p.get('sel'), lens: p.get('lens'), mode: p.get('mode') }; };

test('records/graph → text: the deepest place becomes the focus, the trail stays for the way back', () => {
  assert.deepEqual(read(carry('?graph=urn:x', 'records', 'text')), { graph: 'urn:x', focus: null, at: [], sel: null, lens: null, mode: null });
  assert.deepEqual(read(carry('?at=g:urn:x', 'graph', 'text')).focus, null);
  assert.deepEqual(read(carry('?at=g:urn:x&at=c:urn:T', 'records', 'text')), { graph: 'urn:x', focus: 'urn:T', at: ['g:urn:x', 'c:urn:T'], sel: null, lens: null, mode: null });
  assert.equal(read(carry('?at=g:urn:x&at=c:urn:T&at=t:urn:r&sel=t:urn:r', 'graph', 'text')).focus, 'urn:r');
  assert.equal(read(carry('?at=d:urn:a urn:b', 'graph', 'text')).graph, 'urn:a');
  assert.equal(read(carry('?graph=urn:x&focus=urn:old', 'graph', 'text')).focus, null);
});

test('text → records/graph: the same graph and focus keep the level; a changed one replaces it', () => {
  const at = '?at=g:urn:x&at=c:urn:T&sel=t:urn:r&graph=urn:x&focus=urn:T';
  assert.deepEqual(read(carry(at, 'text', 'graph')).at, ['g:urn:x', 'c:urn:T']);
  assert.equal(read(carry(at, 'text', 'graph')).sel, 't:urn:r');
  assert.deepEqual(read(carry('?at=g:urn:x&at=c:urn:T&graph=urn:x&focus=urn:r', 'text', 'records')).at, ['g:urn:x', 't:urn:r']);
  assert.deepEqual(read(carry('?at=g:urn:x&graph=urn:y&focus=urn:r&sel=g:urn:x', 'text', 'graph')), { graph: 'urn:y', focus: 'urn:r', at: ['g:urn:y', 't:urn:r'], sel: null, lens: null, mode: null });
  assert.deepEqual(read(carry('?at=g:urn:x&graph=urn:y', 'text', 'graph')).at, []);
  assert.equal(read(carry('?at=g:urn:x&graph=urn:y', 'text', 'graph')).graph, 'urn:y');
  assert.deepEqual(read(carry('?at=g:urn:x&sel=g:urn:x', 'text', 'records')).at, []);
});

test('graph → records: a diff becomes its first collection; records ↔ graph is otherwise the same address', () => {
  assert.deepEqual(read(carry('?at=d:urn:a urn:b&sel=x', 'graph', 'records')).at, ['g:urn:a']);
  assert.equal(read(carry('?at=d:urn:a urn:b&sel=x', 'graph', 'records')).sel, null);
  const s = '?at=g:urn:x&at=t:urn:r&sel=t:urn:r&lens=urn:s';
  assert.equal(carry(s, 'records', 'graph'), s);
  assert.equal(carry(s, 'graph', 'records'), s);
  assert.equal(carry(s, 'graph', 'graph'), s);
});

test('an explicit target names the place', () => {
  assert.deepEqual(read(carry('?at=g:urn:x&sel=a', 'text', 'graph', { graph: 'urn:g', term: 'urn:i' })), { graph: 'urn:g', focus: null, at: ['g:urn:g', 't:urn:i'], sel: null, lens: null, mode: null });
  assert.deepEqual(read(carry('?at=g:urn:x&at=c:urn:T', 'graph', 'text', { graph: 'urn:g' })), { graph: 'urn:g', focus: null, at: [], sel: null, lens: null, mode: null });
  assert.deepEqual(read(carry('?at=g:urn:g&at=c:urn:T', 'graph', 'text', { graph: 'urn:g' })).at, ['g:urn:g', 'c:urn:T']);
  assert.equal(read(carry('', 'records', 'text', { graph: 'urn:g', type: 'urn:T' })).focus, 'urn:T');
});

test('everything else in the address is kept, and odd names pass through untouched', () => {
  const r = read(carry('?lens=urn:s&mode=split&graph=a b<c', 'records', 'text'));
  assert.equal(r.lens, 'urn:s'); assert.equal(r.mode, 'split'); assert.equal(r.graph, 'a b<c');
  assert.equal(carry('', 'graph', 'records'), '');
  assert.deepEqual(trailOf('?at=g:urn:x&at=nonsense&at=t:urn:r'), [{ kind: 'g', name: 'urn:x' }, { kind: 't', name: 'urn:r' }]);
});
