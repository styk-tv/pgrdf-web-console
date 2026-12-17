import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pressable } from '../src/graph/press.js';

const key = (k: string, self = true) => {
  const e: any = { key: k, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  e.currentTarget = {};
  e.target = self ? e.currentTarget : {};
  return e;
};

test('a pressable row is a button that ↵ and space press, only when the row itself has focus', () => {
  let n = 0;
  const p: any = pressable(() => { n += 1; });
  assert.equal(p.role, 'button');
  assert.equal(p.tabIndex, 0);
  p.onKeyDown(key('Enter'));
  p.onKeyDown(key(' '));
  assert.equal(n, 2);
  const inner = key('Enter', false);
  p.onKeyDown(inner);
  assert.equal(n, 2, 'a button inside the row keeps its own ↵');
  assert.equal(inner.prevented, false);
  p.onKeyDown(key('a'));
  assert.equal(n, 2, 'other keys pass');
  assert.deepEqual(pressable(() => {}, false), {}, 'disabled: nothing at all');
});

test('a radio group is one Tab stop: arrows (and Home/End) pick the next choice, wrapping', async () => {
  const { nextRadio, radioGroup } = await import('../src/graph/press.js');
  const ks = ['show', 'fold', 'hide'];
  assert.equal(nextRadio(ks, 'show', 'ArrowRight'), 'fold');
  assert.equal(nextRadio(ks, 'hide', 'ArrowDown'), 'show', 'wraps');
  assert.equal(nextRadio(ks, 'show', 'ArrowLeft'), 'hide');
  assert.equal(nextRadio(ks, 'fold', 'Home'), 'show');
  assert.equal(nextRadio(ks, 'fold', 'End'), 'hide');
  assert.equal(nextRadio(ks, 'tag', 'ArrowRight'), 'show', 'a value outside the choices starts at the first');
  assert.equal(nextRadio(ks, 'show', 'Enter'), null);
  const picked: string[] = [];
  const g = radioGroup(ks, 'show', (k: string) => picked.push(k));
  assert.equal(g.tab('show'), 0);
  assert.equal(g.tab('fold'), -1);
  const e = key('ArrowRight', false);
  e.currentTarget = { querySelector: () => null };
  g.onKeyDown(e);
  assert.deepEqual(picked, ['fold']);
  assert.ok(e.prevented && e.stopped);
  const other = key('a', false);
  g.onKeyDown(other);
  assert.equal(picked.length, 1);
  assert.ok(!other.prevented);
});
