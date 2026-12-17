import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { cycle, isArrow, nearest, neighbours } from '../src/graph/nav.js';

//        n(0,-100)
// w(-100,0)  c(0,0)  e(100,0)  far(400,10)
//        s(0,100)         diag(90,-200)
const at = (id: string, x: number, y: number) => ({ id, x, y });
const boxes = [at('c', 0, 0), at('n', 0, -100), at('e', 100, 0), at('s', 0, 100), at('w', -100, 0), at('far', 400, 10), at('diag', 90, -200)];
const pos = new Map(boxes.map((b) => [b.id, b]));
const edges = [
  { from: 'c', to: 'e' }, { from: 'w', to: 'c' }, { from: 'c', to: 's' }, { from: 'n', to: 'c' }, { from: 'c', to: 'e' },
  { from: 'e', to: 'far' },
];

test('arrows go to the nearest box that way', () => {
  const c = pos.get('c');
  assert.equal(nearest(boxes, c, 'ArrowRight'), 'e');
  assert.equal(nearest(boxes, c, 'ArrowLeft'), 'w');
  assert.equal(nearest(boxes, c, 'ArrowUp'), 'n');
  assert.equal(nearest(boxes, c, 'ArrowDown'), 's');
  assert.equal(nearest(boxes, pos.get('e'), 'ArrowRight'), 'far');
});

test('nothing that way is null, and sideways boxes are outside the cone', () => {
  assert.equal(nearest(boxes, pos.get('far'), 'ArrowRight'), null);
  // From w, n and s lie at 45° — inside the cone — but e is straight ahead and wins on cost.
  assert.equal(nearest(boxes, pos.get('w'), 'ArrowRight'), 'c');
  // A box far to the side but barely ahead is not taken.
  assert.equal(nearest([at('a', 0, 0), at('b', 5, 300)], at('a', 0, 0), 'ArrowRight'), null);
});

test('with nothing selected, the box nearest the centre', () => {
  assert.equal(nearest(boxes, null, 'ArrowUp', { x: 380, y: 0 }), 'far');
  assert.equal(nearest(boxes, null, 'ArrowUp'), 'c');
  assert.equal(nearest([], null, 'ArrowUp'), null);
});

test('neighbours run clockwise from twelve o\'clock, each once', () => {
  assert.deepEqual(neighbours(pos, edges, 'c'), ['n', 'e', 's', 'w']);
  assert.deepEqual(neighbours(pos, edges, 'far'), ['e']);
  assert.deepEqual(neighbours(pos, edges, 'diag'), []);
});

test('Tab cycles round the anchor, both ways, and wraps', () => {
  assert.equal(cycle(pos, edges, 'c', 'c'), 'n');
  assert.equal(cycle(pos, edges, 'c', 'n'), 'e');
  assert.equal(cycle(pos, edges, 'c', 'w'), 'n');
  assert.equal(cycle(pos, edges, 'c', 'c', -1), 'w');
  assert.equal(cycle(pos, edges, 'c', 'n', -1), 'w');
  assert.equal(cycle(pos, edges, 'diag', 'diag'), null);
  assert.equal(cycle(pos, edges, 'gone', 'c'), null);
});

test('only the four arrows count', () => {
  assert.ok(isArrow('ArrowUp') && isArrow('ArrowLeft'));
  assert.ok(!isArrow('Tab') && !isArrow('a'));
});
