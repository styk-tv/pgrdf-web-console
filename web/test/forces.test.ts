import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { forceBoxes, overlaps } from '../src/graph/forces.js';

type Box = { x: number; y: number; w: number; h: number; vx: number; vy: number };
const box = (x: number, y: number, w = 100, h = 30): Box => ({ x, y, w, h, vx: 0, vy: 0 });
const run = (boxes: Box[], ticks = 1, gap = 14) => {
  const f = forceBoxes(gap, 0.7);
  f.initialize(boxes);
  for (let t = 0; t < ticks; t++) {
    f();
    for (const b of boxes) { b.x += b.vx; b.y += b.vy; b.vx = 0; b.vy = 0; }
  }
};
const overlap = (a: Box, b: Box, gap: number) =>
  Math.abs(a.x - b.x) < (a.w + b.w) / 2 + gap && Math.abs(a.y - b.y) < (a.h + b.h) / 2 + gap;

test('two wide boxes side by side are pushed apart along the axis they overlap least', () => {
  // 60 apart across and 20 down, 100×30 each: with the gap they overlap by 54 across and only
  // 24 down — so they move apart up and down.
  const a = box(0, 0), b = box(60, 20);
  run([a, b]);
  assert.equal(a.x, 0);
  assert.equal(b.x, 60);
  assert.ok(a.y < 0 && b.y > 20, 'moved apart vertically');
});

test('boxes overlapping mostly across are pushed apart across', () => {
  const a = box(0, 0), b = box(105, 2);
  run([a, b]);
  assert.ok(a.x < 0 && b.x > 105);
  assert.equal(a.y, 0);
});

test('boxes already apart are left alone', () => {
  const a = box(0, 0), b = box(200, 0), c = box(0, 100);
  run([a, b, c]);
  assert.deepEqual([a.x, a.y, b.x, b.y, c.x, c.y], [0, 0, 200, 0, 0, 100]);
});

test('a pile of boxes spreads out until no two overlap', () => {
  const pile = Array.from({ length: 30 }, (_, i) => box((i % 5) * 20, Math.floor(i / 5) * 8, 80 + (i % 3) * 20, 30));
  run(pile, 200);
  for (let i = 0; i < pile.length; i++) {
    for (let j = i + 1; j < pile.length; j++) assert.ok(!overlap(pile[i], pile[j], 0), `boxes ${i} and ${j} still overlap`);
  }
});

test('overlapping boxes are counted pair by pair; touching ones are not', () => {
  const box = (x: number, y: number) => ({ x, y, w: 100, h: 20 });
  assert.equal(overlaps([box(0, 0), box(50, 5), box(300, 0)]), 1);
  assert.equal(overlaps([box(0, 0), box(101, 0)]), 0);
  assert.equal(overlaps([box(0, 0), box(99, 0)]), 0);
  assert.equal(overlaps([box(0, 0), box(0, 0), box(0, 0)]), 3);
});
