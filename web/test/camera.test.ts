import { test } from "node:test";
import assert from "node:assert/strict";
import {
  coastStep, easeInOut, flight, frameFocus, nearestNeighbours, pinchView, releaseVelocity, wheelIntent, zoomAbout, zoomPath,
} from "../src/graph/camera.js";

const wheel = (o: Record<string, unknown>) => ({ deltaX: 0, deltaY: 0, deltaMode: 0, ctrlKey: false, ...o });

test("a pinch zooms, a two-finger swipe pans, a mouse notch zooms", () => {
  const memo: { pad?: number } = {};
  assert.equal(wheelIntent(wheel({ deltaY: 3.5, ctrlKey: true }), memo, 0).kind, "zoom");
  const swipe = wheelIntent(wheel({ deltaX: 2, deltaY: 7 }), {}, 0);
  assert.deepEqual(swipe, { kind: "pan", dx: -2, dy: -7 });
  assert.equal(wheelIntent(wheel({ deltaY: 100 }), {}, 0).kind, "zoom");
  assert.equal(wheelIntent(wheel({ deltaY: 3, deltaMode: 1 }), {}, 0).kind, "zoom");
});

test("once a gesture looks like a trackpad, its big steps keep panning", () => {
  const memo: { pad?: number } = {};
  wheelIntent(wheel({ deltaX: 1, deltaY: 4 }), memo, 1000);
  assert.equal(wheelIntent(wheel({ deltaY: 120 }), memo, 1100).kind, "pan");
  assert.equal(wheelIntent(wheel({ deltaY: 120 }), memo, 3000).kind, "zoom");
});

test("the wheel preference overrides the guess, but a pinch always zooms", () => {
  assert.equal(wheelIntent(wheel({ deltaX: 1, deltaY: 4 }), {}, 0, "zoom").kind, "zoom");
  assert.equal(wheelIntent(wheel({ deltaY: 100 }), {}, 0, "pan").kind, "pan");
  assert.equal(wheelIntent(wheel({ deltaY: 4, ctrlKey: true }), {}, 0, "pan").kind, "zoom");
});

test("zooming about a point keeps that point still", () => {
  const v = { k: 1, x: 10, y: 20 };
  const n = zoomAbout(v, 2, 110, 120);
  // The world point under (110,120) before: (100,100). After: 100*2 + x = 110.
  assert.equal(100 * n.k + n.x, 110);
  assert.equal(100 * n.k + n.y, 120);
  assert.equal(zoomAbout({ k: 3.9, x: 0, y: 0 }, 2, 0, 0).k, 4);
});

test("a long flight rises above both ends; a short one barely does", () => {
  const far = zoomPath([0, 0, 1000], [8000, 0, 1000]);
  const mid = far.at(0.5)[2];
  assert.ok(mid > 2000, `the camera should rise, width ${mid}`);
  const near = zoomPath([0, 0, 1000], [50, 0, 1000]);
  assert.ok(near.at(0.5)[2] < 1010);
  assert.ok(far.length > near.length);
  const [x1, , w1] = far.at(1);
  assert.ok(Math.abs(x1 - 8000) < 1e-6 && Math.abs(w1 - 1000) < 1e-6);
});

test("a flight starts where the view is, lands exactly on the target, and takes calm time", () => {
  const room = { x0: 0, x1: 1000, y0: 0, y1: 800 };
  const from = { k: 1, x: 0, y: 0 };
  const to = { k: 0.5, x: 300, y: -200 };
  const f = flight(from, to, room);
  const s = f.at(0);
  assert.ok(Math.abs(s.k - 1) < 1e-9 && Math.abs(s.x) < 1e-6 && Math.abs(s.y) < 1e-6);
  assert.deepEqual(f.at(1), to);
  assert.ok(f.ms >= 480 && f.ms <= 1500);
  assert.ok(Math.abs(flight(from, to, room, 2).ms - f.ms * 2) <= 1);
});

test("ease in and out is calm at both ends", () => {
  assert.equal(easeInOut(0), 0);
  assert.equal(easeInOut(1), 1);
  assert.ok(easeInOut(0.1) < 0.01);
  assert.equal(easeInOut(0.5), 0.5);
});

test("framing a focus keeps the user's zoom while it fits and brings a far view in", () => {
  const room = { x0: 0, x1: 1000, y0: 0, y1: 800 };
  const box = { x: 0, y: 0, w: 100, h: 30 };
  const near = [{ x: 150, y: 0, w: 100, h: 30 }];
  const kept = frameFocus({ k: 0.9, x: 0, y: 0 }, box, near, room);
  assert.equal(kept?.k, 0.9);
  const closer = frameFocus({ k: 0.2, x: 0, y: 0 }, box, near, room);
  assert.equal(closer?.k, 0.62);
  // Already framed: nothing moves.
  assert.equal(frameFocus(kept!, box, near, room), null);
});

test("a neighbourhood too big pulls back, but the selected box stays in the room", () => {
  const room = { x0: 0, x1: 1000, y0: 0, y1: 800 };
  const box = { x: 0, y: 0, w: 100, h: 30 };
  const far = [{ x: 9000, y: 0, w: 100, h: 30 }];
  const t = frameFocus({ k: 1, x: 0, y: 0 }, box, far, room)!;
  assert.equal(t.k, 0.3);
  const sx = box.x * t.k + t.x;
  assert.ok(sx - 15 >= room.x0 && sx + 15 <= room.x1, `box at ${sx}`);
});

test("nearest neighbours count soft edges too and keep the closest few", () => {
  const pos = new Map([
    ["a", { x: 0, y: 0, w: 10, h: 10 }],
    ["b", { x: 5, y: 0, w: 10, h: 10 }],
    ["c", { x: 500, y: 0, w: 10, h: 10 }],
    ["d", { x: 50, y: 0, w: 10, h: 10 }],
  ]);
  const edges = [{ from: "a", to: "b" }, { from: "c", to: "a" }, { from: "a", to: "d", soft: true }];
  const got = nearestNeighbours(pos, edges, "a", 1);
  assert.deepEqual(got, [pos.get("b")]);
  assert.deepEqual(nearestNeighbours(pos, edges, "a", 2), [pos.get("b"), pos.get("d")]);
  assert.equal(nearestNeighbours(pos, edges, "a").length, 3);
});

test("a swipe keeps its speed for a moment and then comes to rest", () => {
  const v = releaseVelocity([{ t: 0, x: 0, y: 0 }, { t: 50, x: 100, y: 0 }, { t: 80, x: 160, y: 0 }], 80);
  assert.equal(v.vx, 2);
  assert.equal(releaseVelocity([{ t: 0, x: 0, y: 0 }], 0).vx, 0);
  let vel = { vx: 2, vy: 0 };
  let frames = 0;
  let moved = 0;
  for (;;) {
    const s = coastStep(vel, 16);
    moved += s.dx;
    frames += 1;
    vel = s;
    if (s.done || frames > 1000) break;
  }
  assert.ok(frames > 20 && frames < 200, `${frames} frames`);
  assert.ok(moved > 200, `coasted ${moved}px`);
});

test("two fingers keep the world points under them", () => {
  const v = { k: 1, x: 0, y: 0 };
  const n = pinchView(v, { x: 100, y: 100 }, { x: 200, y: 100 }, { x: 50, y: 100 }, { x: 250, y: 100 });
  assert.equal(n.k, 2);
  // The midpoint (150,100) stays at (150,100).
  assert.equal(150 * n.k + n.x, 150);
  assert.equal(100 * n.k + n.y, 100);
});

test('a box is in the room only when all of it is', async () => {
  const { boxInRoom } = await import('../src/graph/camera.js');
  const room = { x0: 40, x1: 360, y0: 100, y1: 800 };
  const box = { x: 100, y: 200, w: 80, h: 30 };
  assert.equal(boxInRoom({ k: 1, x: 0, y: 0 }, box, room), true);
  assert.equal(boxInRoom({ k: 1, x: 300, y: 0 }, box, room), false, 'pushed past the right edge');
  assert.equal(boxInRoom({ k: 2, x: 0, y: 0 }, box, room), true, '200±80 wide still fits');
  assert.equal(boxInRoom({ k: 4, x: 0, y: 0 }, box, room), false, 'zoomed in, it overflows');
});
