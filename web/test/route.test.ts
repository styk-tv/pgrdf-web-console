import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { elbow, lanes, PAD, rounded, routeAll } from '../src/graph/route.js';

type Box = { x: number; y: number; w: number; h: number };
type Edge = { id: string; from: string; to: string };
type Pt = [number, number];

const box = (x: number, y: number, w = 120, h = 34): Box => ({ x, y, w, h });
const layout = (boxes: Record<string, Box>) => new Map(Object.entries(boxes));
const edge = (from: string, to: string, id = `${from}>${to}`): Edge => ({ id, from, to });

/** Does the segment p→q pass through the box grown by `clear` px on every side? */
function cuts(p: Pt, q: Pt, b: Box, clear: number) {
  const x0 = b.x - b.w / 2 - clear, x1 = b.x + b.w / 2 + clear, y0 = b.y - b.h / 2 - clear, y1 = b.y + b.h / 2 + clear;
  return Math.min(p[0], q[0]) < x1 && Math.max(p[0], q[0]) > x0 && Math.min(p[1], q[1]) < y1 && Math.max(p[1], q[1]) > y0;
}

/** The boxes, other than its two ends, that a route passes through or too close to. */
function crossed(pts: Pt[], e: Edge, pos: Map<string, Box>, clear = PAD - 1) {
  const out = new Set<string>();
  for (let i = 1; i < pts.length; i++) {
    for (const [id, b] of pos) if (id !== e.from && id !== e.to && cuts(pts[i - 1], pts[i], b, clear)) out.add(id);
  }
  return out;
}

/** Every segment is horizontal or vertical. */
const straight = (pts: Pt[]) =>
  pts.every((p, i) => i === 0 || Math.abs(p[0] - pts[i - 1][0]) < 1e-9 || Math.abs(p[1] - pts[i - 1][1]) < 1e-9);
const bends = (pts: Pt[]) => {
  let n = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const a = Math.abs(pts[i][0] - pts[i - 1][0]) < 1e-9, b = Math.abs(pts[i + 1][0] - pts[i][0]) < 1e-9;
    if (a !== b) n++;
  }
  return n;
};

/** The route starts on a side of `a` and stops `gap` px off a side of `b`, heading into it. */
function onSides(pts: Pt[], a: Box, b: Box, gap = 3) {
  const [sx, sy] = pts[0];
  const onA = (Math.abs(Math.abs(sx - a.x) - a.w / 2) < 1e-6 && Math.abs(sy - a.y) <= a.h / 2)
    || (Math.abs(Math.abs(sy - a.y) - a.h / 2) < 1e-6 && Math.abs(sx - a.x) <= a.w / 2);
  const [ex, ey] = pts[pts.length - 1];
  const [px, py] = pts[pts.length - 2];
  const side = Math.abs(Math.abs(ex - b.x) - (b.w / 2 + gap)) < 1e-6 && Math.abs(ey - b.y) <= b.h / 2
    ? 'x' : Math.abs(Math.abs(ey - b.y) - (b.h / 2 + gap)) < 1e-6 && Math.abs(ex - b.x) <= b.w / 2 ? 'y' : '';
  // The last segment runs towards the box, so the arrowhead points into it.
  const inward = side === 'x' ? Math.abs(py - ey) < 1e-9 && Math.abs(px - b.x) > Math.abs(ex - b.x)
    : side === 'y' ? Math.abs(px - ex) < 1e-9 && Math.abs(py - b.y) > Math.abs(ey - b.y) : false;
  return onA && inward;
}

/** A seeded layout: boxes on a jittered grid, edges mostly between neighbours, some far. */
function synthetic(seed: number, cols = 25, rows = 20, nEdges = 500) {
  let s = seed;
  const r = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  const pos = new Map<string, Box>();
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const x = i * 260 + (r() - 0.5) * 40, y = j * 90 + (r() - 0.5) * 20;
    pos.set(`n${j * cols + i}`, box(x, y, 104 + Math.floor(r() * 96), 30 + Math.floor(r() * 9)));
  }
  const n = cols * rows;
  const edges: Edge[] = [];
  for (let k = 0; k < nEdges; k++) {
    const a = Math.floor(r() * n);
    let b = a;
    if (r() < 0.8) {
      const bi = Math.min(cols - 1, Math.max(0, (a % cols) + Math.round((r() - 0.5) * 4)));
      const bj = Math.min(rows - 1, Math.max(0, Math.floor(a / cols) + Math.round((r() - 0.5) * 6)));
      b = bj * cols + bi;
    } else b = Math.floor(r() * n);
    if (b === a) b = (a + 1) % n;
    edges.push(edge(`n${a}`, `n${b}`, `e${k}`));
  }
  return { pos, edges };
}

test('with nothing in the way the route is the Z the stage always drew', () => {
  for (const b of [box(400, 90), box(-380, -60), box(40, 300), box(-30, -260)]) {
    const pos = layout({ a: box(0, 0), b });
    const r = routeAll([edge('a', 'b')], pos);
    assert.deepEqual(r.get('a>b'), elbow(pos.get('a'), pos.get('b'), 0));
  }
});

test('a box between the two ends is gone around, not through', () => {
  for (const [b, c] of [[box(400, 0), box(200, 0)], [box(0, 300), box(0, 150)], [box(420, 60), box(210, 30, 160, 120)]]) {
    const pos = layout({ a: box(0, 0), b, c });
    const e = edge('a', 'b');
    const pts = routeAll([e], pos).get(e.id);
    assert.ok(straight(pts), JSON.stringify(pts));
    assert.deepEqual([...crossed(pts, e, pos)], [], JSON.stringify(pts));
    assert.ok(onSides(pts, pos.get('a')!, pos.get('b')!), JSON.stringify(pts));
  }
});

test('a wall with one gap: the route goes through the gap, not around the wall', () => {
  const boxes: Record<string, Box> = { a: box(0, 0), b: box(600, 0) };
  for (let k = -10; k <= 10; k++) if (k !== 3) boxes[`w${k}`] = box(300, k * 40);
  const pos = layout(boxes);
  const e = edge('a', 'b');
  const pts = routeAll([e], pos).get(e.id);
  assert.deepEqual([...crossed(pts, e, pos)], []);
  // Through the gap between the boxes at y = 80 and y = 160, never over the top or bottom.
  assert.ok(pts.every(([, y]) => y > -30 && y < 160), JSON.stringify(pts));
});

test('a box on its right side and boxes above and below: the search finds the way round', () => {
  // The wall touches a's right side, so no shape (Z, L, U) is clean; only a route with three
  // or more bends gets out.
  const pos = layout({
    a: box(0, 0), b: box(500, 0),
    wall: box(85, 0, 40, 200), above: box(0, -60), below: box(0, 60),
  });
  const e = edge('a', 'b');
  const stats: Record<string, number> = {};
  const pts = routeAll([e], pos, { stats }).get(e.id);
  assert.equal(stats.detour, 1);
  assert.ok(straight(pts));
  assert.deepEqual([...crossed(pts, e, pos)], [], JSON.stringify(pts));
  assert.ok(onSides(pts, pos.get('a')!, pos.get('b')!));
  assert.ok(pts[0][0] < 60, 'not out of the blocked right side');
  assert.ok(bends(pts) >= 3);
});

test("an edge's own two ends are not obstacles: close boxes join directly", () => {
  // 12 px apart: closer than the clearance kept from any other box.
  for (const dy of [0, 20]) {
    const pos = layout({ a: box(0, 0), b: box(132, dy) });
    const e = edge('a', 'b');
    const stats: Record<string, number> = {};
    const pts = routeAll([e], pos, { stats }).get(e.id);
    assert.equal(stats.clean, 1);
    assert.equal(pts[0][0], 60);
    assert.equal(pts[pts.length - 1][0], 69);
    assert.ok(pts.every(([x]) => x >= 60 && x <= 69), JSON.stringify(pts));
  }
});

test('parallel edges out of one box keep their bend runs apart (lanes)', () => {
  const pos = layout({ hub: box(0, 0), t1: box(320, 80), t2: box(320, 140), t3: box(320, 200) });
  const edges = [edge('hub', 't1'), edge('hub', 't2'), edge('hub', 't3')];
  const r = routeAll(edges, pos);
  const runs = edges.map((e) => r.get(e.id)[1][0]).sort((p: number, q: number) => p - q);
  assert.ok(runs[1] - runs[0] >= 4 && runs[2] - runs[1] >= 4, JSON.stringify(runs));
  // Each its own port and run: no shared trunk, no crossing.
  assert.deepEqual(sharedRuns(r), []);
  assert.deepEqual(crossings(r), []);
  const lane = lanes(edges, pos);
  for (const e of edges) assert.equal(r.get(e.id)[1][0], r.get(e.id)[2][0], e.id);
  assert.equal(new Set([...lane.values()]).size, 3);
});

test('boxed in with no clean way out, it crosses as few boxes as it can, still at right angles', () => {
  // b sits inside a ring of overlapping boxes; any route crosses at least one of them.
  const pos = layout({
    a: box(-400, 0), b: box(0, 0),
    n: box(0, -40, 220, 30), s: box(0, 40, 220, 30), w: box(-95, 0, 30, 110), e: box(95, 0, 30, 110),
  });
  const e = edge('a', 'b');
  const stats: Record<string, number> = {};
  const pts = routeAll([e], pos, { stats }).get(e.id);
  assert.equal(stats.crossed, 1);
  assert.ok(straight(pts));
  assert.equal(crossed(pts, e, pos, 0).size, 1, JSON.stringify(pts));
});

test('edges without both ends are skipped; a loop stays at right angles', () => {
  const pos = layout({ a: box(0, 0) });
  const r = routeAll([edge('a', 'gone'), edge('a', 'a')], pos);
  assert.equal(r.has('a>gone'), false);
  assert.ok(straight(r.get('a>a')));
  assert.match(rounded(r.get('a>a')), /^M[\d.,-]+ L/);
});

test('500 boxes, 500 edges: right angles everywhere, clean wherever it says so, and fast', (t) => {
  const { pos, edges } = synthetic(7);
  const stats: Record<string, number> = {};
  for (let i = 0; i < 5; i++) routeAll(edges, pos, { stats });
  const times: number[] = [];
  let r = new Map();
  for (let i = 0; i < 11; i++) {
    const t0 = performance.now();
    r = routeAll(edges, pos, { stats });
    times.push(performance.now() - t0);
  }
  times.sort((p, q) => p - q);
  const median = times[5];
  let dirty = 0;
  for (const e of edges) {
    const pts = r.get(e.id);
    assert.ok(pts && straight(pts), e.id);
    assert.ok(onSides(pts, pos.get(e.from)!, pos.get(e.to)!), e.id);
    if (crossed(pts, e, pos).size) dirty++;
  }
  t.diagnostic(`routing pass: median ${median.toFixed(2)} ms (min ${times[0].toFixed(2)}, max ${times[10].toFixed(2)}); `
    + `${JSON.stringify(stats)}; ${dirty} edges cross a box`);
  assert.equal(stats.clean + stats.detour + stats.crossed, edges.length);
  // Every edge it did not report as crossed is clean, checked box by box.
  assert.ok(dirty <= stats.crossed, `${dirty} > ${stats.crossed}`);
  assert.ok(stats.clean + stats.detour >= 0.8 * edges.length, JSON.stringify(stats));
  assert.ok(median < 50, `${median} ms`);
});

test('a budget of 0 skips the search and still answers a right-angle route for every edge', () => {
  const { pos, edges } = synthetic(11, 12, 10, 150);
  const stats: Record<string, number> = {};
  const r = routeAll(edges, pos, { budget: 0, stats });
  assert.equal(stats.detour, 0);
  assert.equal(r.size, edges.length);
  for (const pts of r.values()) assert.ok(straight(pts));
});

// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { labelAt } from '../src/graph/route.js';

test('an edge label sits on the middle of the longest run', () => {
  // A Z: short out, long vertical run, short in.
  assert.deepEqual(labelAt([[0, 0], [10, 0], [10, 100], [20, 100]]), { x: 15, y: 53, anchor: 'start' });
  // A long horizontal run: above it, centred.
  assert.deepEqual(labelAt([[0, 0], [0, 10], [200, 10], [200, 20]]), { x: 100, y: 6, anchor: 'middle' });
  assert.equal(labelAt([[0, 0]]), null);
  assert.equal(labelAt(null), null);
});

// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { declutter, labelBox } from '../src/graph/route.js';

test('a label box follows its anchor', () => {
  assert.deepEqual(labelBox('abcd', { x: 100, y: 50, anchor: 'middle' }), { x0: 89, y0: 42, x1: 111, y1: 52 });
  assert.deepEqual(labelBox('ab', { x: 10, y: 50, anchor: 'start' }), { x0: 10, y0: 42, x1: 21, y1: 52 });
});

test('labels that would overlap a shown label or a box are left out', () => {
  const at = (id: string, x: number, y: number) => ({ id, box: { x0: x, y0: y, x1: x + 40, y1: y + 10 } });
  const keep = declutter(
    [at('a', 0, 0), at('b', 20, 5), at('c', 100, 0), at('d', 200, 0)],
    [{ x0: 195, y0: -5, x1: 260, y1: 30 }],
  );
  assert.deepEqual([...keep], ['a', 'c']);
});

test("far out, colliding hub names keep the door, then the selection's, then the biggest", async () => {
  const { farLabels } = await import("../src/graph/route.js");
  const hub = (id: string, x: number, y: number, count: number, kind = "ns") => ({ id, kind, x, y, w: 100, h: 34, short: "urn:something:long", count });
  const door = hub("door", 0, 0, 0, "door");
  const big = hub("big", 10, 5, 40);
  const small = hub("small", 20, 8, 3);
  const apart = hub("apart", 0, 5000, 1);
  let keep = farLabels([small, big, door, apart], 0.2);
  assert.deepEqual([...keep].sort(), ["apart", "door"]);
  keep = farLabels([small, big, apart], 0.2);
  assert.ok(keep.has("big") && !keep.has("small"));
  keep = farLabels([small, big, apart], 0.2, new Set(["small"]));
  assert.ok(keep.has("small") && !keep.has("big"));
  // Close in, the same names no longer collide.
  assert.equal(farLabels([hub("a", 0, 0, 1), hub("b", 0, 60, 1)], 1).size, 2);
});

test("far out, the selection's lit graphs share the room with the hubs: the selection's own name always stays, a crowd is thinned", async () => {
  const { farLabels } = await import("../src/graph/route.js");
  const g = (id: string, x: number, y: number, asserted: number) => ({ id, kind: "graph", x, y, w: 160, h: 30, short: "onto-model:file:abcdef0123", graph: { asserted } });
  const sel = g("sel", 0, 0, 1);
  const crowd = [g("a", 4, 3, 50), g("b", 8, 6, 40), g("far", 4000, 4000, 1)];
  const keep = farLabels([...crowd, sel], 0.3, new Set(["sel", "a", "b", "far"]), "sel");
  assert.ok(keep.has("sel"), "the selection keeps its name even when a bigger one overlaps it");
  assert.ok(!keep.has("a") && !keep.has("b"), "names on top of it are hidden");
  assert.ok(keep.has("far"), "a name with room keeps it");
});

/** Pairs of routes that run along the same line for more than `over` px (a shared trunk). */
function sharedRuns(routes: Map<string, Pt[]>, over = 2) {
  const segs: { id: string; h: boolean; at: number; lo: number; hi: number }[] = [];
  for (const [id, pts] of routes) {
    for (let i = 1; i < pts.length; i++) {
      const [p, q] = [pts[i - 1], pts[i]];
      const h = Math.abs(p[1] - q[1]) < 1e-9;
      if (h && Math.abs(p[0] - q[0]) < 1e-9) continue;
      segs.push(h ? { id, h, at: p[1], lo: Math.min(p[0], q[0]), hi: Math.max(p[0], q[0]) }
        : { id, h, at: p[0], lo: Math.min(p[1], q[1]), hi: Math.max(p[1], q[1]) });
    }
  }
  const out: string[] = [];
  for (let i = 0; i < segs.length; i++) for (let j = i + 1; j < segs.length; j++) {
    const a = segs[i], b = segs[j];
    if (a.id === b.id || a.h !== b.h || Math.abs(a.at - b.at) >= 1) continue;
    if (Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo) > over) out.push(`${a.id} & ${b.id}`);
  }
  return out;
}

/** Pairs of routes that cross each other. */
function crossings(routes: Map<string, Pt[]>) {
  const segs: { id: string; p: Pt; q: Pt }[] = [];
  for (const [id, pts] of routes) for (let i = 1; i < pts.length; i++) segs.push({ id, p: pts[i - 1], q: pts[i] });
  const out = new Set<string>();
  for (const a of segs) for (const b of segs) {
    if (a.id >= b.id) continue;
    const ah = Math.abs(a.p[1] - a.q[1]) < 1e-9, bh = Math.abs(b.p[1] - b.q[1]) < 1e-9;
    if (ah === bh) continue;
    const [h, v] = ah ? [a, b] : [b, a];
    const y = h.p[1], x = v.p[0];
    if (x > Math.min(h.p[0], h.q[0]) + 0.5 && x < Math.max(h.p[0], h.q[0]) - 0.5
      && y > Math.min(v.p[1], v.q[1]) + 0.5 && y < Math.max(v.p[1], v.q[1]) - 0.5) out.add(`${a.id} x ${b.id}`);
  }
  return [...out];
}

test('a hub and the column of its leaves beside it: every line has a lane of its own, and none cross', () => {
  const boxes: Record<string, Box> = { hub: box(0, 0, 150, 40) };
  const edges: Edge[] = [];
  for (let i = 0; i < 9; i++) { boxes[`c${i}`] = box(-330, -200 + i * 50, 140, 30); edges.push(edge('hub', `c${i}`)); }
  const r = routeAll(edges, layout(boxes));
  assert.deepEqual(sharedRuns(r), []);
  assert.deepEqual(crossings(r), []);
  for (const e of edges) assert.ok(straight(r.get(e.id)) && onSides(r.get(e.id), boxes.hub, boxes[e.to]), e.id);
});

test('many lines into one box: they arrive side by side, not on one point', () => {
  const boxes: Record<string, Box> = { t: box(0, 0, 150, 60) };
  const edges: Edge[] = [];
  for (let i = 0; i < 5; i++) { boxes[`s${i}`] = box(-330, -160 + i * 80, 120, 30); edges.push(edge(`s${i}`, 't')); }
  const r = routeAll(edges, layout(boxes));
  assert.deepEqual(sharedRuns(r), []);
  assert.deepEqual(crossings(r), []);
});

import { groupFrames } from '../src/graph/route.js';

test('a frame holds its hub and every leaf of the hub, with room around them', () => {
  const pos = layout({ hub: box(0, 0, 100, 34), a: box(200, -40), b: box(200, 40), stray: box(600, 0) });
  const nodes = new Map([...pos].map(([id, b]) => [id, { ...b, id, group: id === 'a' || id === 'b' ? 'hub' : undefined }]));
  const f = groupFrames(nodes, 10).get('hub');
  assert.deepEqual(f, { x0: -60, y0: -67, x1: 270, y1: 67 });
  assert.equal(groupFrames(nodes, 10).size, 1, 'a box in no group makes no frame');
});
