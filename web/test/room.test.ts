import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cardBelow, sheetHeight } from '../src/graph/room.js';

test('the card goes beside the drawing unless a sheet below leaves a squarer room', () => {
  // A small laptop window with a dock and the deck open: 666 × 351 → beside (336 × 351).
  assert.equal(cardBelow({ x0: 318, x1: 984, y0: 78, y1: 429 }, 310), false);
  // A wide window: beside, as before.
  assert.equal(cardBelow({ x0: 320, x1: 1216, y0: 52, y1: 700 }, 310), false);
  // A phone held upright: no room beside it.
  assert.equal(cardBelow({ x0: 40, x1: 360, y0: 52, y1: 830 }, 310), true);
  // Tall and middling-narrow: below.
  assert.equal(cardBelow({ x0: 0, x1: 560, y0: 0, y1: 1000 }, 310), true);
  assert.equal(cardBelow(null, 310), false);
  assert.equal(sheetHeight(1000), 300);
  assert.equal(sheetHeight(300), 126);
});
