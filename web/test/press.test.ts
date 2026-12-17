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
