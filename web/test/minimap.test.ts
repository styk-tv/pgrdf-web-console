import { test } from "node:test";
import assert from "node:assert/strict";
import { allSeen, boundsOf, boxesPath, centreOn, fromMini, miniFrame, seenRect, toMini, MINI } from "../src/graph/minimap.js";

const box = (id: string, x: number, y: number, w = 100, h = 20, kind = "graph") => ({ id, x, y, w, h, kind });

test("the overview fits the whole drawing, centred, one scale for both axes", () => {
  const pos = new Map([["a", box("a", 0, 0)], ["b", box("b", 1000, 400)]]);
  const b = boundsOf(pos)!;
  assert.deepEqual(b, { x0: -50, y0: -10, x1: 1050, y1: 410 });
  const f = miniFrame(b);
  // Wide drawing: the width decides the scale, the height is centred.
  const tl = toMini(f, b.x0, b.y0);
  const br = toMini(f, b.x1, b.y1);
  assert.ok(Math.abs(tl.x - MINI.pad) < 1e-9 && Math.abs(br.x - (MINI.w - MINI.pad)) < 1e-9);
  assert.ok(Math.abs((tl.y + br.y) / 2 - MINI.h / 2) < 1e-9);
  const back = fromMini(f, br.x, br.y);
  assert.ok(Math.abs(back.x - b.x1) < 1e-9 && Math.abs(back.y - b.y1) < 1e-9);
  assert.equal(boundsOf(new Map()), null);
});

test("it has nothing to add while the whole drawing is in view", () => {
  const b = { x0: -50, y0: -10, x1: 1050, y1: 410 };
  const room = { x0: 0, x1: 1200, y0: 0, y1: 600 };
  assert.equal(allSeen(b, seenRect({ k: 1, x: 60, y: 20 }, room)), true);
  assert.equal(allSeen(b, seenRect({ k: 2, x: 0, y: 0 }, room)), false);
  assert.equal(allSeen(null, seenRect({ k: 1, x: 0, y: 0 }, room)), false);
});

test("boxes become one path, a far box still a visible speck", () => {
  const f = { s: 0.001, ox: 0, oy: 0 };
  const d = boxesPath([box("a", 0, 0), box("h", 10, 10, 80, 30, "ns")], f, (n: { kind: string }) => n.kind === "graph");
  assert.equal((d.match(/M/g) || []).length, 1);
  assert.match(d, /h1\.6v1\.2h-1\.6z$/);
});

test("a click centres the room on that point and keeps the zoom", () => {
  const room = { x0: 100, x1: 900, y0: 50, y1: 650 };
  const v = centreOn({ k: 2, x: 0, y: 0 }, room, { x: 30, y: -40 });
  assert.equal(v.k, 2);
  assert.equal(v.x + 30 * 2, 500);
  assert.equal(v.y - 40 * 2, 350);
});

test('the overview takes the quietest corner of the free room, and only moves for a clearly quieter one', async () => {
  const { quietCorner, cornerRect } = await import('../src/graph/minimap.js');
  const fr = { x0: 0, y0: 0, x1: 1000, y1: 600 };
  const v = { x: 0, y: 0, k: 1 };
  const at = (r: any) => ({ x: r.x + 20, y: r.y + 20, w: 30, h: 20 });
  const bl = cornerRect('bl', fr);
  const two = [at(bl), { ...at(bl), x: bl.x + 80 }];
  assert.notEqual(quietCorner(two, v, fr, 'bl'), 'bl', 'two boxes under it: it moves');
  assert.equal(quietCorner([at(bl)], v, fr, 'bl') !== 'bl', true, 'one box under it and an empty corner: it moves');
  const busy = [at(bl), ...['br', 'tl', 'tr'].map((c) => at(cornerRect(c, fr)))];
  assert.equal(quietCorner(busy, v, fr, 'bl'), 'bl', 'every corner as busy: it stays');
  assert.equal(quietCorner([], v, fr, 'tr'), 'tr', 'nothing anywhere: it stays');
});
