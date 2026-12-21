// Right-angle edges: out of one box's side, right-angle bends, into the other box's side.
//
// routeAll() routes every edge of a drawing and keeps each one clear of the boxes in its way.
// It tries the shapes in the order they read best and takes the first whose every segment
// stays PAD px off every other box:
//   1. the Z the stage always drew (out of the side facing the target, one bend run in the
//      middle, spread into lanes), its run slid along to the nearest free gap if the middle
//      is taken;
//   2. the same Z turned the other way (out of the top or bottom);
//   3. the two L shapes (one bend);
//   4. the U shapes, which leave a box and come back around one end;
//   5. a search (A*, bends cost extra) over a small grid drawn from the borders of the
//      boxes near the edge, for the edges none of the shapes above can route cleanly, and
//      for the Us that swing far round (the search may find a gap that is shorter).
// When nothing is clean (a box sits on a port, boxes overlap) it keeps the candidate that
// crosses the fewest boxes. Never a diagonal.
//
// An edge's own two ends count by their bodies alone, so close boxes still join directly.
// The boxes go into a uniform grid once per pass, so a test only looks at the boxes in the
// cells a segment passes through. The search spends from a budget per pass, so a pass stays
// cheap enough to run on every tick of the layout.

/** The polyline from box `a` to box `b` (centre x/y, width w, height h). */
export function elbow(a, b, lane = 0) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.abs(dx) * 0.8 >= Math.abs(dy)) {
    const sx = Math.sign(dx) || 1;
    const ax = a.x + (sx * a.w) / 2;
    const bx = b.x - (sx * b.w) / 2 - sx * 3;
    const mx = (ax + bx) / 2 + lane;
    return [[ax, a.y], [mx, a.y], [mx, b.y], [bx, b.y]];
  }
  const sy = Math.sign(dy) || 1;
  const ay = a.y + (sy * a.h) / 2;
  const by = b.y - (sy * b.h) / 2 - sy * 3;
  const my = (ay + by) / 2 + lane;
  return [[a.x, ay], [a.x, my], [b.x, my], [b.x, by]];
}

/** An SVG path through `pts` whose corners are rounded with radius `r`. */
export function rounded(pts, r = 6) {
  pts = pts.filter((p, i) => i === 0 || Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) > 0.1);
  if (pts.length < 2) return "";
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [px, py] = pts[i - 1];
    const [cx, cy] = pts[i];
    const [nx, ny] = pts[i + 1];
    const l1 = Math.hypot(cx - px, cy - py);
    const l2 = Math.hypot(nx - cx, ny - cy);
    const rr = Math.min(r, l1 / 2, l2 / 2);
    if (rr < 0.5) { d += ` L${cx.toFixed(1)},${cy.toFixed(1)}`; continue; }
    d += ` L${(cx - ((cx - px) / l1) * rr).toFixed(1)},${(cy - ((cy - py) / l1) * rr).toFixed(1)}`;
    d += ` Q${cx.toFixed(1)},${cy.toFixed(1)} ${(cx + ((nx - cx) / l2) * rr).toFixed(1)},${(cy + ((ny - cy) / l2) * rr).toFixed(1)}`;
  }
  const z = pts[pts.length - 1];
  return `${d} L${z[0].toFixed(1)},${z[1].toFixed(1)}`;
}

const LANE_GAP = 6; // between the bend runs of a fan
const PORT_GAP = 7; // at most this far apart, the ports of a fan on one side of a box
const PORT_INSET = 5; // and never nearer a corner than this

/**
 * Every line its own way in and out (graph lists, class maps): the lines that leave or reach one
 * side of a box get ports of their own along that side, ordered by where their other end lies,
 * and bend runs of their own, the line whose other end lies farthest out running nearest the
 * box — so the lines of one fan neither share a run nor cross. Answers `{lane, oa, ob}` per edge
 * id: the run's offset along the main axis, and the offsets of its two ports along their sides.
 */
export function fans(edges, pos) {
  const info = new Map();
  const ends = new Map();
  const add = (key, end) => { if (!ends.has(key)) ends.set(key, []); ends.get(key).push(end); };
  for (const e of edges) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b || e.from === e.to) continue;
    const h = Math.abs(b.x - a.x) * 0.8 >= Math.abs(b.y - a.y);
    const s = (h ? Math.sign(b.x - a.x) : Math.sign(b.y - a.y)) || 1;
    const cross = (p) => (h ? p.y : p.x);
    info.set(e.id, { lane: 0, oa: 0, ob: 0 });
    add(`${e.from}|${h ? "x" : "y"}${s}`, { id: e.id, port: "oa", own: cross(a), other: cross(b), span: h ? a.h : a.w, toward: s });
    add(`${e.to}|${h ? "x" : "y"}${-s}`, { id: e.id, port: "ob", own: cross(b), other: cross(a), span: h ? b.h : b.w, toward: -s });
  }
  const order = (p, q) => (p.id < q.id ? -1 : p.id > q.id ? 1 : 0);
  for (const list of ends.values()) {
    const n = list.length;
    list.sort((p, q) => p.other - q.other || order(p, q));
    const gap = n > 1 ? Math.min(PORT_GAP, Math.max(0, list[0].span - 2 * PORT_INSET) / (n - 1)) : 0;
    list.forEach((x, i) => { info.get(x.id)[x.port] = (i - (n - 1) / 2) * gap; });
    for (const dir of [-1, 1]) {
      const way = list.filter((x) => (x.other < x.own ? -1 : 1) === dir)
        .sort((p, q) => Math.abs(q.other - q.own) - Math.abs(p.other - p.own) || order(p, q));
      way.forEach((x, k) => { info.get(x.id).lane += -x.toward * ((way.length - 1) / 2 - k) * LANE_GAP; });
    }
  }
  return info;
}

/** The bend-run offset of each edge (fans' lanes). */
export function lanes(edges, pos) {
  return new Map([...fans(edges, pos)].map(([id, f]) => [id, f.lane]));
}

// ---- routing around boxes -------------------------------------------------------------

/** Clearance kept from every box an edge passes (its own two ends included). */
export const PAD = 5;
const STUB_A = 8; // straight run out of the source before the first bend
const STUB_B = 10; // straight run into the target, long enough to hold the arrowhead
const GAP = 3; // the arrowhead stops this far off the target's side
const U_OUT = 16; // how far a U swings past the farther of its two ends
const BEND = 20; // what a bend costs in the search, in px of length
// The search runs in a near region first and, when that is not enough, in a wider one.
// [how far around the two ends it may wander, the most boxes it takes in, the steps it may take]
const NEAR = [40, 48, 2500];
const WIDE = [160, 128, 8000];
const OBS_CAP = Math.max(NEAR[1], WIDE[1]);
const PASS_WORK = 20000; // search steps (and grid points built) one whole pass may spend
const HW_A = 2.5; // weight on the search's estimate of what is left
const WALL_AFTER = 150; // search steps before it checks that the two ends can meet at all
const WALL_CAP = 2000; // grid points that check may flood before it leaves the answer to the search

// Scratch state reused by every pass (the UI routes on one thread). Sides and directions
// share one code: 0 right (+x), 1 left (-x), 2 bottom (+y), 3 top (-y).
const G = {
  // The boxes: inflated bounds, centres, half sizes; whether each has a place.
  cap: 0,
  X0: new Float64Array(0), Y0: new Float64Array(0), X1: new Float64Array(0), Y1: new Float64Array(0),
  CX: new Float64Array(0), CY: new Float64Array(0), HW: new Float64Array(0), HH: new Float64Array(0),
  ok: new Uint8Array(0),
  // Per-query marks, the cached port rays and the box the last ray met.
  seen: new Int32Array(0), mark: new Int32Array(0), mark2: new Int32Array(0), stamp: 0, mstamp: 0,
  rays: new Float64Array(0), rayHit: new Int32Array(0), hit: -1,
  // The grid of cells.
  ox: 0, oy: 0, cell: 64, cols: 1, rows: 1, start: new Int32Array(2), cur: new Int32Array(1), items: new Int32Array(0),
  iv: new Float64Array(64),
  // The search: its budget, why it last gave up, its lines, marks, scores and heap.
  work: 0, budget: 0, why: "", isU: false,
  obs: new Int32Array(OBS_CAP), xs: new Float64Array(2 * OBS_CAP + 16), ys: new Float64Array(2 * OBS_CAP + 16),
  acap: 0, astamp: 0, vstamp: 0,
  hB: new Int32Array(0), vB: new Int32Array(0), vis: new Int32Array(0), q: new Int32Array(0), q2: new Int32Array(0),
  gS: new Float64Array(0), gT: new Int32Array(0), cT: new Int32Array(0), par: new Int32Array(0),
  hk: new Float64Array(1024), hv: new Int32Array(1024), hn: 0,
};

function ensure(n) {
  if (G.cap >= n) return;
  const c = Math.max(n, G.cap * 2, 64);
  for (const k of ["X0", "Y0", "X1", "Y1", "CX", "CY", "HW", "HH"]) G[k] = new Float64Array(c);
  G.ok = new Uint8Array(c);
  G.seen = new Int32Array(c);
  G.mark = new Int32Array(c);
  G.mark2 = new Int32Array(c);
  G.rays = new Float64Array(c * 4);
  G.rayHit = new Int32Array(c * 4);
  G.stamp = 0;
  G.mstamp = 0;
  G.cap = c;
}

function nextStamp() {
  if (G.stamp > 1e9) { G.seen.fill(0); G.stamp = 0; }
  return ++G.stamp;
}

// Every box, inflated by PAD, into a grid of square cells (compressed rows: start/items).
function build(pos) {
  const n = pos.size;
  ensure(n);
  const ids = new Map();
  let i = 0;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [id, b] of pos) {
    ids.set(id, i);
    const hw = (+b.w || 0) / 2;
    const hh = (+b.h || 0) / 2;
    const ok = Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(hw) && Number.isFinite(hh);
    G.ok[i] = ok ? 1 : 0;
    G.CX[i] = b.x; G.CY[i] = b.y; G.HW[i] = hw; G.HH[i] = hh;
    if (ok) {
      G.X0[i] = b.x - hw - PAD; G.X1[i] = b.x + hw + PAD;
      G.Y0[i] = b.y - hh - PAD; G.Y1[i] = b.y + hh + PAD;
      if (G.X0[i] < x0) x0 = G.X0[i];
      if (G.Y0[i] < y0) y0 = G.Y0[i];
      if (G.X1[i] > x1) x1 = G.X1[i];
      if (G.Y1[i] > y1) y1 = G.Y1[i];
    } else {
      // A box without a place blocks nothing.
      G.X0[i] = Infinity; G.X1[i] = -Infinity; G.Y0[i] = Infinity; G.Y1[i] = -Infinity;
    }
    i++;
  }
  G.rays.fill(NaN, 0, n * 4);
  if (x0 === Infinity) { x0 = 0; y0 = 0; x1 = 1; y1 = 1; }
  const W = x1 - x0;
  const H = y1 - y0;
  const cell = Math.max(64, Math.sqrt((W * H) / 16384));
  const cols = Math.floor(W / cell) + 1;
  const rows = Math.floor(H / cell) + 1;
  G.ox = x0; G.oy = y0; G.cell = cell; G.cols = cols; G.rows = rows;
  const nc = cols * rows;
  if (G.start.length < nc + 1) { G.start = new Int32Array(nc + 1); G.cur = new Int32Array(nc); }
  const start = G.start;
  start.fill(0, 0, nc + 1);
  for (let b = 0; b < n; b++) {
    if (!G.ok[b]) continue;
    const c0 = Math.floor((G.X0[b] - x0) / cell), c1 = Math.floor((G.X1[b] - x0) / cell);
    const r0 = Math.floor((G.Y0[b] - y0) / cell), r1 = Math.floor((G.Y1[b] - y0) / cell);
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) start[r * cols + c + 1]++;
  }
  for (let k = 0; k < nc; k++) start[k + 1] += start[k];
  if (G.items.length < start[nc]) G.items = new Int32Array(Math.max(start[nc], G.items.length * 2));
  const cur = G.cur;
  cur.set(start.subarray(0, nc));
  for (let b = 0; b < n; b++) {
    if (!G.ok[b]) continue;
    const c0 = Math.floor((G.X0[b] - x0) / cell), c1 = Math.floor((G.X1[b] - x0) / cell);
    const r0 = Math.floor((G.Y0[b] - y0) / cell), r1 = Math.floor((G.Y1[b] - y0) / cell);
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) G.items[cur[r * cols + c]++] = b;
  }
  return ids;
}

/**
 * How far a ray travels before it enters a box (inflated). The ray runs along axis `ax`
 * (0 = x, 1 = y) from `from`, at cross coordinate `c`, in direction `dir` (±1). `skip` is
 * the box it leaves; boxes `softA` and `softB` (an edge's own ends) count by their bodies
 * alone, without the clearance. Stops looking past `limit`. Infinity when nothing is in the
 * way; G.hit is the box it met.
 */
function ray(ax, from, c, dir, skip, limit, softA = -1, softB = -1) {
  const L0 = ax ? G.Y0 : G.X0, L1 = ax ? G.Y1 : G.X1, C0 = ax ? G.X0 : G.Y0, C1 = ax ? G.X1 : G.Y1;
  const oA = ax ? G.oy : G.ox, oC = ax ? G.ox : G.oy;
  const nA = ax ? G.rows : G.cols, nC = ax ? G.cols : G.rows;
  const sA = ax ? G.cols : 1, sC = ax ? 1 : G.cols;
  const cell = G.cell;
  G.hit = -1;
  const cc = Math.floor((c - oC) / cell);
  if (!(cc >= 0 && cc < nC)) return Infinity;
  let i = Math.floor((from - oA) / cell);
  if (i < 0) { if (dir < 0) return Infinity; i = 0; }
  if (i >= nA) { if (dir > 0) return Infinity; i = nA - 1; }
  const st = nextStamp();
  const start = G.start, items = G.items, seen = G.seen;
  let best = Infinity, hit = -1;
  for (; i >= 0 && i < nA; i += dir) {
    const near = dir > 0 ? oA + i * cell - from : from - (oA + (i + 1) * cell);
    if (near > best || near > limit) break;
    const k = cc * sC + i * sA;
    for (let p = start[k], e = start[k + 1]; p < e; p++) {
      const b = items[p];
      if (b === skip || seen[b] === st) continue;
      seen[b] = st;
      const in0 = b === softA || b === softB ? PAD : 0;
      if (!(C0[b] + in0 < c && c < C1[b] - in0)) continue;
      let d;
      if (dir > 0) {
        if (L1[b] - in0 <= from) continue;
        d = L0[b] + in0 - from;
      } else {
        if (L0[b] + in0 >= from) continue;
        d = from - L1[b] + in0;
      }
      if (d < 0) d = 0;
      if (d < best) { best = d; hit = b; }
    }
  }
  G.hit = hit;
  return best;
}

/** The ray out of the middle of box i's side s, cached for the pass (with the box it met). */
function portRay(i, s) {
  const k = i * 4 + s;
  let d = G.rays[k];
  if (d !== d) {
    const ax = s >> 1;
    const dir = s & 1 ? -1 : 1;
    const from = ax ? G.CY[i] + dir * G.HH[i] : G.CX[i] + dir * G.HW[i];
    d = ray(ax, from, ax ? G.CX[i] : G.CY[i], dir, i, Infinity);
    G.rays[k] = d;
    G.rayHit[k] = G.hit;
  }
  return d;
}

/** The same ray for an edge whose other end is `other`: that box counts by its body alone. */
function endRay(i, s, other) {
  const d = portRay(i, s);
  if (G.rayHit[i * 4 + s] !== other) return d;
  const ax = s >> 1;
  const dir = s & 1 ? -1 : 1;
  const from = ax ? G.CY[i] + dir * G.HH[i] : G.CX[i] + dir * G.HW[i];
  return ray(ax, from, ax ? G.CX[i] : G.CY[i], dir, i, Infinity, other);
}

/** Is the segment along axis `ax` from c0 to c1 (c0 ≤ c1), at cross coordinate m, free? */
function clear(ax, c0, c1, m, ia, ib) {
  return ray(ax, c0, m, 1, -1, c1 - c0, ia, ib) >= c1 - c0;
}

/**
 * The free place for a bend run nearest to `t`: the run lies across axis `ax` at a coordinate
 * m in [lo, hi] (along `ax`) and spans c0..c1 on the other axis. The edge's own ends (ia, ib)
 * count by their bodies alone. NaN when every m is taken.
 */
function freeNear(ax, lo, hi, c0, c1, t, ia, ib) {
  const L0 = ax ? G.Y0 : G.X0, L1 = ax ? G.Y1 : G.X1, C0 = ax ? G.X0 : G.Y0, C1 = ax ? G.X1 : G.Y1;
  const oA = ax ? G.oy : G.ox, oC = ax ? G.ox : G.oy;
  const nA = ax ? G.rows : G.cols, nC = ax ? G.cols : G.rows;
  const sA = ax ? G.cols : 1, sC = ax ? 1 : G.cols;
  const cell = G.cell;
  const i0 = Math.max(0, Math.floor((lo - oA) / cell)), i1 = Math.min(nA - 1, Math.floor((hi - oA) / cell));
  const j0 = Math.max(0, Math.floor((c0 - oC) / cell)), j1 = Math.min(nC - 1, Math.floor((c1 - oC) / cell));
  const st = nextStamp();
  const start = G.start, items = G.items, seen = G.seen;
  let iv = G.iv;
  let n = 0;
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const k = j * sC + i * sA;
      for (let p = start[k], e = start[k + 1]; p < e; p++) {
        const b = items[p];
        if (seen[b] === st) continue;
        seen[b] = st;
        const in0 = b === ia || b === ib ? PAD : 0;
        const b0 = L0[b] + in0, b1 = L1[b] - in0;
        if (!(C0[b] + in0 < c1 && C1[b] - in0 > c0)) continue;
        if (!(b1 > lo && b0 < hi)) continue;
        if (n * 2 + 2 > iv.length) { const g = new Float64Array(iv.length * 2); g.set(iv); iv = G.iv = g; }
        // Insertion by start keeps the (short) list sorted.
        let q = n;
        while (q > 0 && iv[q * 2 - 2] > b0) { iv[q * 2] = iv[q * 2 - 2]; iv[q * 2 + 1] = iv[q * 2 - 1]; q--; }
        iv[q * 2] = b0;
        iv[q * 2 + 1] = b1;
        n++;
      }
    }
  }
  // The blocked spans are open: a run may touch a box's clearance line, never enter it.
  let best = NaN;
  let bd = Infinity;
  let cur = lo;
  for (let q = 0; q <= n; q++) {
    const s = q < n ? iv[q * 2] : Infinity;
    if (s >= cur) {
      const g1 = Math.min(s, hi);
      if (cur <= g1) {
        const p = t < cur ? cur : t > g1 ? g1 : t;
        const d = Math.abs(p - t);
        if (d < bd) { bd = d; best = p; }
      }
    }
    if (q < n && iv[q * 2 + 1] > cur) cur = iv[q * 2 + 1];
    if (cur > hi) break;
  }
  return best;
}

/** Frame (along `ax`, across) → [x, y]. */
const P = (ax, u, v) => (ax ? [v, u] : [u, v]);

/**
 * A Z or a U: out of a's side facing sa along axis `ax`, one bend run across, into b's side
 * facing sb. A Z when sa = -sb. Strict: the route must be clean (else null). Loose: any m
 * the geometry allows, for the fallback.
 */
function zu(ax, sa, sb, ia, ib, lane, strict, oa = 0, ob = 0) {
  const C = ax ? G.CY : G.CX, Cc = ax ? G.CX : G.CY, H = ax ? G.HH : G.HW;
  const pa = C[ia] + sa * H[ia];
  const pb = C[ib] + sb * H[ib];
  const eb = pb + sb * GAP;
  const ca = Cc[ia] + oa, cb = Cc[ib] + ob;
  let stubA = STUB_A, stubB = STUB_B;
  if (sa === -sb) {
    // A Z between two close boxes gets shorter stubs, split between the two sides.
    const room = (pb - pa) * sa;
    if (room < GAP + 2) return null;
    stubA = Math.min(STUB_A, room * 0.4);
    stubB = Math.min(STUB_B, room * 0.6);
  }
  const d1 = strict ? endRay(ia, ax * 2 + (sa > 0 ? 0 : 1), ib) : Infinity;
  const d2 = strict ? endRay(ib, ax * 2 + (sb > 0 ? 0 : 1), ia) : Infinity;
  if (d1 < stubA || d2 < stubB) return null;
  const lo1 = sa > 0 ? pa + stubA : pa - d1, hi1 = sa > 0 ? pa + d1 : pa - stubA;
  const lo2 = sb > 0 ? pb + stubB : pb - d2, hi2 = sb > 0 ? pb + d2 : pb - stubB;
  const lo = Math.max(lo1, lo2), hi = Math.min(hi1, hi2);
  if (!(lo <= hi)) return null;
  const t = (sa === -sb ? (pa + eb) / 2 : sa > 0 ? Math.max(pa, pb) + U_OUT : Math.min(pa, pb) - U_OUT) + lane;
  let m = t < lo ? lo : t > hi ? hi : t;
  if (strict) {
    const c0 = Math.min(ca, cb), c1 = Math.max(ca, cb);
    if (!clear(1 - ax, c0, c1, m, ia, ib)) {
      m = freeNear(ax, lo, hi, c0, c1, t, ia, ib);
      if (m !== m) return null;
    }
  }
  return [P(ax, pa, ca), P(ax, m, ca), P(ax, m, cb), P(ax, eb, cb)];
}

/** An L: out of a's side along axis `ax` to b's centre line, one bend, into b's near side. */
function ell(ax, ia, ib, strict) {
  const C = ax ? G.CY : G.CX, Cc = ax ? G.CX : G.CY, H = ax ? G.HH : G.HW, Hc = ax ? G.HW : G.HH;
  const sa = Math.sign(C[ib] - C[ia]) || 1;
  const pa = C[ia] + sa * H[ia];
  const corner = C[ib];
  if ((corner - pa) * sa < STUB_A) return null;
  const sb = Math.sign(Cc[ia] - Cc[ib]) || 1;
  const pb = Cc[ib] + sb * Hc[ib];
  if ((Cc[ia] - pb) * sb < STUB_B) return null;
  if (strict) {
    if (endRay(ia, ax * 2 + (sa > 0 ? 0 : 1), ib) < Math.abs(corner - pa)) return null;
    if (endRay(ib, (1 - ax) * 2 + (sb > 0 ? 0 : 1), ia) < Math.abs(Cc[ia] - pb)) return null;
  }
  return [P(ax, pa, Cc[ia]), P(ax, corner, Cc[ia]), P(ax, corner, pb + sb * GAP)];
}

function plen(pts) {
  let l = 0;
  for (let i = 1; i < pts.length; i++) l += Math.abs(pts[i][0] - pts[i - 1][0]) + Math.abs(pts[i][1] - pts[i - 1][1]);
  return l;
}

// ---- the search ------------------------------------------------------------------------

function ensureA(ns) {
  if (G.acap >= ns) return;
  const c = Math.max(ns, G.acap * 2);
  G.hB = new Int32Array(Math.ceil(c / 4) + 1);
  G.vB = new Int32Array(Math.ceil(c / 4) + 1);
  G.gS = new Float64Array(c);
  G.gT = new Int32Array(c);
  G.cT = new Int32Array(c);
  G.par = new Int32Array(c);
  G.vis = new Int32Array(Math.ceil(c / 4) + 1);
  G.q = new Int32Array(Math.ceil(c / 4) + 1);
  G.q2 = new Int32Array(Math.ceil(c / 4) + 1);
  G.vstamp = 0;
  G.astamp = 0;
  G.acap = c;
}

function hpush(k, v) {
  if (G.hn >= G.hk.length) {
    const k2 = new Float64Array(G.hk.length * 2); k2.set(G.hk); G.hk = k2;
    const v2 = new Int32Array(G.hv.length * 2); v2.set(G.hv); G.hv = v2;
  }
  const hk = G.hk, hv = G.hv;
  let i = G.hn++;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (hk[p] <= k) break;
    hk[i] = hk[p]; hv[i] = hv[p]; i = p;
  }
  hk[i] = k; hv[i] = v;
}

function hpop() {
  const hk = G.hk, hv = G.hv;
  const top = hv[0];
  const n = --G.hn;
  if (n > 0) {
    const k = hk[n], v = hv[n];
    let i = 0;
    for (;;) {
      let c = i * 2 + 1;
      if (c >= n) break;
      if (c + 1 < n && hk[c + 1] < hk[c]) c++;
      if (hk[c] >= k) break;
      hk[i] = hk[c]; hv[i] = hv[c]; i = c;
    }
    hk[i] = k; hv[i] = v;
  }
  return top;
}

function sortUnique(a, n) {
  const s = a.subarray(0, n).sort();
  let m = 0;
  for (let i = 0; i < n; i++) if (m === 0 || s[i] - s[m - 1] > 1e-7) s[m++] = s[i];
  return m;
}

function lower(a, n, v) {
  let lo = 0, hi = n;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (a[mid] < v - 1e-7) lo = mid + 1; else hi = mid; }
  return lo;
}

function port(i, s, out) {
  const x = G.CX[i] + (s === 0 ? G.HW[i] + out : s === 1 ? -G.HW[i] - out : 0);
  const y = G.CY[i] + (s === 2 ? G.HH[i] + out : s === 3 ? -G.HH[i] - out : 0);
  return [x, y];
}

/**
 * Can the two ends meet at all? Floods out from the target's stub points and from the
 * source's at the same pace. When one side runs out of room before the floods meet, the
 * search stops: "walled" when that side is shut in by boxes, "lost" when it reached the
 * edge of the region (a wider region may help). Null when they meet, or past WALL_CAP
 * points (the search decides).
 */
function walled(goals, starts, nx, ny) {
  if (G.vstamp > 1e9) { G.vis.fill(0); G.vstamp = 0; }
  const mg = (G.vstamp += 2), ms = mg + 1;
  const vis = G.vis, qg = G.q, qs = G.q2, hB = G.hB, vB = G.vB, as = G.astamp;
  const rim = (n) => { const i = n % nx, j = (n - i) / nx; return i === 0 || j === 0 || i === nx - 1 || j === ny - 1; };
  let hg = 0, tg = 0, hs = 0, ts = 0, rimG = false, rimS = false;
  for (const n of goals) if (vis[n] !== mg) { vis[n] = mg; qg[tg++] = n; rimG ||= rim(n); }
  for (let k = 0; k < starts.length; k += 3) {
    const n = starts[k + 2] * nx + starts[k + 1];
    if (vis[n] === mg) return null;
    if (vis[n] !== ms) { vis[n] = ms; qs[ts++] = n; rimS ||= rim(n); }
  }
  for (;;) {
    if (hg >= tg || hs >= ts) { G.work += (tg + ts) >> 1; return (hg >= tg ? rimG : rimS) ? "lost" : "walled"; }
    if (tg + ts >= WALL_CAP) { G.work += WALL_CAP >> 1; return null; }
    for (let side = 0; side < 2; side++) {
      if (side ? hs >= ts : hg >= tg) continue;
      const mine = side ? ms : mg, other = side ? mg : ms;
      const n = side ? qs[hs++] : qg[hg++];
      const i = n % nx, j = (n - i) / nx;
      for (let d = 0; d < 4; d++) {
        let m;
        if (d === 0) { if (i + 1 >= nx || hB[n] === as) continue; m = n + 1; }
        else if (d === 1) { if (i === 0 || hB[n - 1] === as) continue; m = n - 1; }
        else if (d === 2) { if (j + 1 >= ny || vB[n] === as) continue; m = n + nx; }
        else { if (j === 0 || vB[n - nx] === as) continue; m = n - nx; }
        const v = vis[m];
        if (v === other) { G.work += (tg + ts) >> 1; return null; }
        if (v === mine) continue;
        vis[m] = mine;
        if (side) { qs[ts++] = m; rimS ||= rim(m); } else { qg[tg++] = m; rimG ||= rim(m); }
      }
    }
  }
}

/**
 * The detour: A* over the grid of lines through the borders (inflated) of the boxes near
 * the edge, plus each end's centre lines and stub points. Moves run between neighbouring
 * lines and never enter a box; a bend costs BEND. Null when no clean way exists nearby.
 */
function detour(ia, ib, [margin, maxObs, maxPops]) {
  G.why = "budget";
  if (G.work >= G.budget) return null;
  G.work += 16;
  const rx0 = Math.min(G.X0[ia], G.X0[ib]) - margin, rx1 = Math.max(G.X1[ia], G.X1[ib]) + margin;
  const ry0 = Math.min(G.Y0[ia], G.Y0[ib]) - margin, ry1 = Math.max(G.Y1[ia], G.Y1[ib]) + margin;
  // The boxes in the region.
  const cell = G.cell;
  const c0 = Math.max(0, Math.floor((rx0 - G.ox) / cell)), c1 = Math.min(G.cols - 1, Math.floor((rx1 - G.ox) / cell));
  const r0 = Math.max(0, Math.floor((ry0 - G.oy) / cell)), r1 = Math.min(G.rows - 1, Math.floor((ry1 - G.oy) / cell));
  const st = nextStamp();
  const obs = G.obs;
  let k = 0;
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      const q = r * G.cols + c;
      for (let p = G.start[q], e = G.start[q + 1]; p < e; p++) {
        const b = G.items[p];
        if (G.seen[b] === st) continue;
        G.seen[b] = st;
        if (!(G.X1[b] > rx0 && G.X0[b] < rx1 && G.Y1[b] > ry0 && G.Y0[b] < ry1)) continue;
        if (k >= maxObs) { G.why = "crowded"; return null; }
        obs[k++] = b;
      }
    }
  }
  // The lines.
  const xs = G.xs, ys = G.ys;
  let nx = 0, ny = 0;
  const cx = (v) => (v < rx0 ? rx0 : v > rx1 ? rx1 : v);
  const cy = (v) => (v < ry0 ? ry0 : v > ry1 ? ry1 : v);
  xs[nx++] = rx0; xs[nx++] = rx1; ys[ny++] = ry0; ys[ny++] = ry1;
  for (let o = 0; o < k; o++) {
    const b = obs[o];
    xs[nx++] = cx(G.X0[b]); xs[nx++] = cx(G.X1[b]); ys[ny++] = cy(G.Y0[b]); ys[ny++] = cy(G.Y1[b]);
  }
  for (const [e, stub] of [[ia, STUB_A], [ib, STUB_B]]) {
    xs[nx++] = G.CX[e]; xs[nx++] = G.CX[e] - G.HW[e] - stub; xs[nx++] = G.CX[e] + G.HW[e] + stub;
    ys[ny++] = G.CY[e]; ys[ny++] = G.CY[e] - G.HH[e] - stub; ys[ny++] = G.CY[e] + G.HH[e] + stub;
  }
  nx = sortUnique(xs, nx);
  ny = sortUnique(ys, ny);
  const nn = nx * ny;
  // What building the grid costs, in search steps.
  G.work += k + (nn >> 2);
  maxPops = Math.min(maxPops, G.budget - G.work);
  if (maxPops <= 0) return null;
  ensureA(nn * 4);
  if (G.astamp > 1e9) { G.hB.fill(0); G.vB.fill(0); G.gT.fill(0); G.cT.fill(0); G.astamp = 0; }
  const as = ++G.astamp;
  const hB = G.hB, vB = G.vB, gS = G.gS, gT = G.gT, cT = G.cT, par = G.par;
  // Mark the moves that would enter a box: horizontal moves on rows strictly inside it and
  // vertical moves on columns strictly inside it.
  for (let o = 0; o < k; o++) {
    const b = obs[o];
    const i0 = lower(xs, nx, cx(G.X0[b])), i1 = lower(xs, nx, cx(G.X1[b]));
    const j0 = lower(ys, ny, cy(G.Y0[b])), j1 = lower(ys, ny, cy(G.Y1[b]));
    const iS = xs[i0] > G.X0[b] ? i0 : i0 + 1, iE = xs[i1] < G.X1[b] ? i1 : i1 - 1;
    const jS = ys[j0] > G.Y0[b] ? j0 : j0 + 1, jE = ys[j1] < G.Y1[b] ? j1 : j1 - 1;
    for (let j = jS; j <= jE; j++) for (let i = i0; i < i1; i++) hB[j * nx + i] = as;
    for (let i = iS; i <= iE; i++) for (let j = j0; j < j1; j++) vB[j * nx + i] = as;
  }
  // Where it may end: the stub point off each of b's free sides, arriving inwards.
  const gNode = [], gIn = [], gx = [], gy = [], gSide = [];
  for (let s = 0; s < 4; s++) {
    if (portRay(ib, s) < STUB_B) continue;
    const [x, y] = port(ib, s, STUB_B);
    gNode.push(lower(ys, ny, y) * nx + lower(xs, nx, x)); gIn.push(s ^ 1); gx.push(x); gy.push(y); gSide.push(s);
  }
  if (!gNode.length) { G.why = "walled"; return null; }
  const ng = gNode.length;
  // Distance plus the bends it must still take to arrive inwards, weighted: a few px longer
  // than the best route, found in a fraction of the steps.
  const h = (i, j, d) => {
    let m = Infinity;
    for (let q = 0; q < ng; q++) {
      const ex = gx[q] - xs[i], ey = gy[q] - ys[j], fin = gIn[q];
      let bends = 2;
      if (d === fin) {
        const ahead = d === 0 ? ex > -1e-7 && Math.abs(ey) < 1e-7 : d === 1 ? ex < 1e-7 && Math.abs(ey) < 1e-7
          : d === 2 ? ey > -1e-7 && Math.abs(ex) < 1e-7 : ey < 1e-7 && Math.abs(ex) < 1e-7;
        if (ahead) bends = 0;
      } else if (d !== (fin ^ 1)) bends = 1;
      const v = Math.abs(ex) + Math.abs(ey) + bends * BEND;
      if (v < m) m = v;
    }
    return m * HW_A;
  };
  const starts = [];
  for (let s = 0; s < 4; s++) {
    if (portRay(ia, s) < STUB_A) continue;
    const [x, y] = port(ia, s, STUB_A);
    starts.push(s, lower(xs, nx, x), lower(ys, ny, y));
  }
  if (!starts.length) { G.why = "walled"; return null; }
  G.hn = 0;
  for (let q = 0; q < starts.length; q += 3) {
    const s = starts[q], i = starts[q + 1], j = starts[q + 2];
    const sid = (j * nx + i) * 4 + s;
    gS[sid] = STUB_A; gT[sid] = as; par[sid] = -1 - s;
    hpush(STUB_A + h(i, j, s), sid);
  }
  let found = -1, endSide = -1, pops = 0, rim = false, shut = null;
  while (G.hn > 0) {
    const sid = hpop();
    if (cT[sid] === as) continue;
    cT[sid] = as;
    if (++pops > maxPops) break;
    // Most routes turn up within a few hundred steps; past that, first make sure one can.
    if (pops === WALL_AFTER && (shut = walled(gNode, starts, nx, ny))) break;
    const node = sid >> 2, d = sid & 3;
    if (!rim) { const i = node % nx, j = (node - i) / nx; rim = i === 0 || j === 0 || i === nx - 1 || j === ny - 1; }
    const g = gS[sid];
    let goal = -1;
    for (let q = 0; q < ng; q++) if (gNode[q] === node) goal = q;
    if (goal >= 0) {
      if (d === gIn[goal]) { found = sid; endSide = gSide[goal]; break; }
      if (d !== (gIn[goal] ^ 1)) {
        // Turn in at the stub point.
        const t = node * 4 + gIn[goal];
        if (gT[t] !== as || g + BEND < gS[t]) { gS[t] = g + BEND; gT[t] = as; par[t] = sid; hpush(g + BEND, t); }
      }
    }
    const i = node % nx, j = (node - i) / nx;
    for (let nd = 0; nd < 4; nd++) {
      if (nd === (d ^ 1)) continue;
      let ni = i, nj = j;
      if (nd === 0) { if (i + 1 >= nx || hB[j * nx + i] === as) continue; ni = i + 1; }
      else if (nd === 1) { if (i === 0 || hB[j * nx + i - 1] === as) continue; ni = i - 1; }
      else if (nd === 2) { if (j + 1 >= ny || vB[j * nx + i] === as) continue; nj = j + 1; }
      else { if (j === 0 || vB[(j - 1) * nx + i] === as) continue; nj = j - 1; }
      const g2 = g + Math.abs(xs[ni] - xs[i]) + Math.abs(ys[nj] - ys[j]) + (nd !== d ? BEND : 0);
      const t = (nj * nx + ni) * 4 + nd;
      if (cT[t] === as) continue;
      if (gT[t] !== as || g2 < gS[t]) { gS[t] = g2; gT[t] = as; par[t] = sid; hpush(g2 + h(ni, nj, nd), t); }
    }
  }
  G.work += pops;
  // Out of steps: "tired". Walled in by the boxes it knows: "walled". Reached the edge of
  // its region: "lost", and a wider region may help.
  G.why = shut || (pops > maxPops ? "tired" : rim ? "lost" : "walled");
  if (found < 0) return null;
  // Walk back: the stub points and every grid point in between, then the two ports.
  const back = [port(ib, endSide, GAP)];
  let sid = found;
  let startSide = 0;
  for (;;) {
    const node = sid >> 2;
    const i = node % nx, j = (node - i) / nx;
    back.push([xs[i], ys[j]]);
    const p = par[sid];
    if (p < 0) { startSide = -1 - p; break; }
    sid = p;
  }
  back.push(port(ia, startSide, 0));
  back.reverse();
  return tidy(simplify(back));
}

/** Is the axis-aligned segment p→q free of every box (inflated, the edge's ends included)? */
function segFree(p, q) {
  if (Math.abs(p[0] - q[0]) < 1e-9) {
    const y0 = Math.min(p[1], q[1]), len = Math.abs(q[1] - p[1]);
    return ray(1, y0, p[0], 1, -1, len) >= len;
  }
  const x0 = Math.min(p[0], q[0]), len = Math.abs(q[0] - p[0]);
  return ray(0, x0, p[1], 1, -1, len) >= len;
}

const heading = (p, q) => (Math.abs(p[0] - q[0]) < 1e-9 ? (q[1] > p[1] ? 2 : 3) : q[0] > p[0] ? 0 : 1);

/**
 * The search is greedy and can leave small steps in a route. Between any two points past the
 * stubs, try one straight run or one corner instead of what lies between them; keep it when
 * it is clean, no longer, and turns no edge back on itself.
 */
function tidy(pts) {
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    for (let i = 1; i < pts.length - 3 && !changed; i++) {
      for (let j = pts.length - 2; j >= i + 2 && !changed; j--) {
        const P = pts[i], Q = pts[j];
        let was = 0;
        for (let k = i; k < j; k++) was += Math.abs(pts[k + 1][0] - pts[k][0]) + Math.abs(pts[k + 1][1] - pts[k][1]);
        const inLine = Math.abs(P[0] - Q[0]) < 1e-9 || Math.abs(P[1] - Q[1]) < 1e-9;
        const cands = inLine ? [[P, Q]] : [[P, [P[0], Q[1]], Q], [P, [Q[0], P[1]], Q]];
        for (const c of cands) {
          const len = Math.abs(Q[0] - P[0]) + Math.abs(Q[1] - P[1]);
          if (len > was + 1e-6) continue;
          if (heading(c[0], c[1]) === (heading(pts[i - 1], P) ^ 1)) continue;
          if (heading(c[c.length - 2], Q) === (heading(Q, pts[j + 1]) ^ 1)) continue;
          let ok = true;
          for (let k = 1; k < c.length && ok; k++) ok = segFree(c[k - 1], c[k]);
          if (!ok) continue;
          pts = simplify([...pts.slice(0, i), ...c, ...pts.slice(j + 1)]);
          changed = true;
          break;
        }
      }
    }
    if (!changed) break;
  }
  return pts;
}

/** Drops repeated points and the points in the middle of a straight run. */
function simplify(pts) {
  const same = (u, v) => Math.abs(u - v) < 1e-6;
  const out = [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (q && same(q[0], p[0]) && same(q[1], p[1])) continue;
    const r = out[out.length - 2];
    if (r && ((same(r[0], q[0]) && same(q[0], p[0])) || (same(r[1], q[1]) && same(q[1], p[1])))) out.pop();
    out.push(p);
  }
  return out;
}

// ---- the fallback ----------------------------------------------------------------------

/**
 * How badly a route crosses the boxes other than its two ends: every box it goes through
 * weighs most, then every box whose clearance it enters, then its length.
 */
function badness(pts, ia, ib) {
  if (G.mstamp > 1e9) { G.mark.fill(0); G.mark2.fill(0); G.mstamp = 0; }
  const ms = ++G.mstamp;
  const mark = G.mark, mark2 = G.mark2;
  mark[ia] = ms; mark[ib] = ms; mark2[ia] = ms; mark2[ib] = ms;
  let through = 0, near = 0;
  for (let s = 1; s < pts.length; s++) {
    const [x0, y0] = pts[s - 1];
    const [x1, y1] = pts[s];
    const ax = Math.abs(x1 - x0) >= Math.abs(y1 - y0) ? 0 : 1;
    const from = ax ? Math.min(y0, y1) : Math.min(x0, x1);
    const to = ax ? Math.max(y0, y1) : Math.max(x0, x1);
    const c = ax ? x0 : y0;
    const L0 = ax ? G.Y0 : G.X0, L1 = ax ? G.Y1 : G.X1, C0 = ax ? G.X0 : G.Y0, C1 = ax ? G.X1 : G.Y1;
    const oA = ax ? G.oy : G.ox, oC = ax ? G.ox : G.oy;
    const nA = ax ? G.rows : G.cols, nC = ax ? G.cols : G.rows;
    const sA = ax ? G.cols : 1, sC = ax ? 1 : G.cols;
    const cc = Math.floor((c - oC) / G.cell);
    if (!(cc >= 0 && cc < nC)) continue;
    const i0 = Math.max(0, Math.floor((from - oA) / G.cell)), i1 = Math.min(nA - 1, Math.floor((to - oA) / G.cell));
    for (let i = i0; i <= i1; i++) {
      const k = cc * sC + i * sA;
      for (let p = G.start[k], e = G.start[k + 1]; p < e; p++) {
        const b = G.items[p];
        if (mark2[b] === ms) continue;
        if (!(C0[b] < c && c < C1[b] && L0[b] < to && L1[b] > from)) continue;
        if (mark[b] !== ms) { mark[b] = ms; near++; }
        if (C0[b] + PAD < c && c < C1[b] - PAD && L0[b] + PAD < to && L1[b] - PAD > from) { mark2[b] = ms; through++; }
      }
    }
  }
  return through * 1e7 + near * 1e4 + plen(pts);
}

function fallback(ia, ib, lane, prim, oa = 0, ob = 0) {
  const a = { x: G.CX[ia], y: G.CY[ia], w: G.HW[ia] * 2, h: G.HH[ia] * 2 };
  const b = { x: G.CX[ib], y: G.CY[ib], w: G.HW[ib] * 2, h: G.HH[ib] * 2 };
  const sec = 1 - prim;
  const sp = Math.sign(prim ? b.y - a.y : b.x - a.x) || 1;
  const ss = Math.sign(sec ? b.y - a.y : b.x - a.x) || 1;
  const cands = [
    zu(prim, sp, -sp, ia, ib, lane, false, oa, ob), zu(sec, ss, -ss, ia, ib, lane, false),
    ell(prim, ia, ib, false), ell(sec, ia, ib, false),
    zu(prim, sp, sp, ia, ib, lane, false), zu(prim, -sp, -sp, ia, ib, lane, false),
    zu(sec, ss, ss, ia, ib, lane, false), zu(sec, -ss, -ss, ia, ib, lane, false),
    elbow(a, b, lane),
  ];
  let best = null, score = Infinity;
  for (const pts of cands) {
    if (!pts) continue;
    const sc = badness(pts, ia, ib);
    if (sc < score) { score = sc; best = pts; }
  }
  return best;
}

// ---- one edge, every edge --------------------------------------------------------------

/** The shapes, in the order they read best; null when none of them is clean. */
function shapes(ia, ib, lane, prim, oa = 0, ob = 0) {
  const dx = G.CX[ib] - G.CX[ia], dy = G.CY[ib] - G.CY[ia];
  const sec = 1 - prim;
  const sp = Math.sign(prim ? dy : dx) || 1;
  const ss = Math.sign(sec ? dy : dx) || 1;
  // The Z, then the Z turned, then the Ls: every Z or L is as long as the other.
  G.isU = false;
  let r = zu(prim, sp, -sp, ia, ib, lane, true, oa, ob) || zu(sec, ss, -ss, ia, ib, lane, true)
    || ell(prim, ia, ib, true) || ell(sec, ia, ib, true);
  if (r) return r;
  G.isU = true;
  // The Us: the shortest clean one.
  let best = Infinity;
  for (const u of [zu(prim, sp, sp, ia, ib, lane, true), zu(prim, -sp, -sp, ia, ib, lane, true),
    zu(sec, ss, ss, ia, ib, lane, true), zu(sec, -ss, -ss, ia, ib, lane, true)]) {
    if (u && plen(u) < best) { best = plen(u); r = u; }
  }
  return r;
}

function selfLoop(i) {
  const x = G.CX[i] + G.HW[i];
  const o = Math.min(6, G.HH[i] / 2);
  return [[x, G.CY[i] - o], [x + 16, G.CY[i] - o], [x + 16, G.CY[i] + o], [x + GAP, G.CY[i] + o]];
}

/**
 * Routes every edge (`{ id, from, to }`) between the boxes in `pos` (a Map from id to a box
 * `{ x, y, w, h }`, x/y its centre) and answers a Map from edge id to its polyline, ready for
 * rounded().
 *
 * `budget` caps what the search may spend in this pass, in steps. The default keeps a pass
 * over 500 boxes and 500 edges to a few ms, for every tick of the layout. Edges past the
 * budget keep the candidate that crosses the fewest boxes. Once the layout settles, one pass
 * with a larger budget (200000: about 15 ms on a dense 500-box layout) routes what the ticks
 * left crossing; `Infinity` lifts the cap. Pass a `stats` object to learn how the edges were
 * routed: `clean` by a shape, `detour` by the search, `crossed` when no clean way was found.
 */
export function routeAll(edges, pos, { budget = PASS_WORK, stats } = {}) {
  const info = stats || {};
  info.clean = 0; info.detour = 0; info.crossed = 0;
  const out = new Map();
  if (!edges.length) return out;
  const ids = build(pos);
  G.work = 0;
  G.budget = budget;
  const fan = fans(edges, pos);
  // First every edge a shape routes cleanly; the rest wait for the search.
  const wait = [];
  for (const e of edges) {
    const ia = ids.get(e.from), ib = ids.get(e.to);
    if (ia === undefined || ib === undefined) continue;
    const f = fan.get(e.id) || { lane: 0, oa: 0, ob: 0 };
    const l = f.lane;
    if (!G.ok[ia] || !G.ok[ib]) { out.set(e.id, elbow(pos.get(e.from), pos.get(e.to), l)); continue; }
    if (ia === ib) { out.set(e.id, selfLoop(ia)); continue; }
    const prim = Math.abs(G.CX[ib] - G.CX[ia]) * 0.8 >= Math.abs(G.CY[ib] - G.CY[ia]) ? 0 : 1;
    const r = shapes(ia, ib, l, prim, f.oa, f.ob);
    // A U that swings far around (a wall between the ends) waits for the search too, which
    // may find a gap in the wall; the shorter of the two wins.
    const far = r && G.isU && plen(r) > 1.5 * (Math.abs(G.CX[ib] - G.CX[ia]) + Math.abs(G.CY[ib] - G.CY[ia])) + 150;
    if (r && !far) { info.clean++; out.set(e.id, r); continue; }
    const area = (Math.max(G.X1[ia], G.X1[ib]) - Math.min(G.X0[ia], G.X0[ib]))
      * (Math.max(G.Y1[ia], G.Y1[ib]) - Math.min(G.Y0[ia], G.Y0[ib]));
    wait.push({ id: e.id, ia, ib, l, prim, area, alt: r, left: false, oa: f.oa, ob: f.ob });
  }
  // The search, smallest regions first, so a tight budget routes as many edges as it can;
  // then once more over a wider region for the ones that ran off the edge of theirs.
  wait.sort((p, q) => p.area - q.area);
  const wider = [];
  const done = (w, r) => {
    if (r && (!w.alt || plen(r) < plen(w.alt))) { info.detour++; out.set(w.id, r); }
    else if (w.alt) { info.clean++; out.set(w.id, w.alt); }
    else w.left = true;
  };
  for (const w of wait) {
    const r = detour(w.ia, w.ib, NEAR);
    if (!r && G.why === "lost") wider.push(w); else done(w, r);
  }
  for (const w of wider) done(w, detour(w.ia, w.ib, WIDE));
  for (const w of wait) {
    if (!w.left) continue;
    info.crossed++;
    out.set(w.id, fallback(w.ia, w.ib, w.l, w.prim, w.oa, w.ob));
  }
  return out;
}

/**
 * Where an edge's label goes: the middle of its longest run, above it when the run is
 * horizontal, beside it when vertical. Null for a path of fewer than two points.
 */
export function labelAt(pts, s = 1) {
  if (!pts || pts.length < 2) return null;
  let best = 0;
  let at = 0;
  for (let i = 1; i < pts.length; i++) {
    const len = Math.abs(pts[i][0] - pts[i - 1][0]) + Math.abs(pts[i][1] - pts[i - 1][1]);
    if (len > best) { best = len; at = i; }
  }
  const [ax, ay] = pts[at - 1] || pts[0];
  const [bx, by] = pts[at] || pts[1];
  const x = (ax + bx) / 2;
  const y = (ay + by) / 2;
  return Math.abs(bx - ax) >= Math.abs(by - ay)
    ? { x, y: y - 4 * s, anchor: "middle" }
    : { x: x + 5 * s, y: y + 3 * s, anchor: "start" };
}

/** Roughly the box a 9 px monospace label covers at `at` (from labelAt). */
export function labelBox(text, at, s = 1) {
  const w = String(text).length * 5.5 * s;
  const x0 = at.anchor === "middle" ? at.x - w / 2 : at.x;
  return { x0, y0: at.y - 8 * s, x1: x0 + w, y1: at.y + 2 * s };
}

/**
 * A line's name, in world units at zoom k: on screen a step under the boxes' own names
 * (9 px at k 1, never under 7 px), so it never outshouts them; closer in it grows more slowly
 * than the boxes, so more names fit. The stage sets this size on the names' group.
 */
export function nameSize(k) {
  return Math.max(7, 9 * Math.sqrt(k)) / k;
}

/**
 * Which lines show their names at zoom k, and where. Far out (k < 0.32) none; middling
 * (k < 0.6) only the selection's (`lit`); near (k < 0.9) the selection's and the links
 * (`rank` ≥ 2e9: a predicate used or declared); close in, every name that fits. The selection's
 * come first, then the heaviest; one that would sit on a box or on a name already kept is left
 * out. `lines` are `{id, text, pts, lit, rank}`; `boxes` are `{x0, y0, x1, y1}` in world
 * units. Returns a Map id → `{x, y, anchor}`.
 */
export function lineNames(lines, boxes, k) {
  const out = new Map();
  if (k < 0.32) return out;
  const s = nameSize(k) / 9;
  const order = lines
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => l.text && (l.lit || k >= 0.9 || (k >= 0.6 && (l.rank || 0) >= 2e9)))
    .sort((a, b) => (b.l.lit ? 1 : 0) - (a.l.lit ? 1 : 0) || (b.l.rank || 0) - (a.l.rank || 0) || a.i - b.i);
  const placed = [];
  for (const { l } of order) {
    const at = labelAt(l.pts, s);
    if (!at) continue;
    placed.push({ id: l.id, at, box: labelBox(l.text, at, s) });
  }
  const keep = declutter(placed, boxes);
  for (const p of placed) if (keep.has(p.id)) out.set(p.id, p.at);
  return out;
}

/**
 * The labels to show, first come first served: one that would overlap a label already shown,
 * or any box, is left out. `labels` are `{id, box}`; `boxes` are `{x0, y0, x1, y1}`.
 */
export function declutter(labels, boxes) {
  const hit = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
  const shown = [];
  const keep = new Set();
  for (const l of labels) {
    if (boxes.some((b) => hit(l.box, b)) || shown.some((s) => hit(l.box, s))) continue;
    shown.push(l.box);
    keep.add(l.id);
  }
  return keep;
}

// Far out, hub names are drawn at a fixed size on screen, so they collide. Keep the door, then
// the selection's neighbours (`first`), then the hubs holding the most graphs; hide a name that
// would sit on one already kept. Boxes are in world units at zoom k (11 px monospace, ~6.6 px
// a character on screen).
export function farLabels(hubs, k, first = new Set(), selected = null) {
  // The selection's own name first, then the door, the lit hubs, the lit graphs (by size,
  // below the hubs so the map's names hold), then the rest by size.
  const tier = (n) => (n.id === selected ? 5 : n.kind === "door" ? 4 : first.has(n.id) ? (n.kind === "graph" ? 2 : 3) : 1);
  const rank = (n) => tier(n) * 1e12 + (n.count || n.graph?.asserted || 0);
  const labels = [...hubs].sort((a, b) => rank(b) - rank(a)).map((n) => {
    const x0 = n.x - n.w / 2 + 20;
    const y = n.y - 2;
    // The door's name is upper case and spaced out: wider per character; a graph's is 10px.
    const w = ((n.short || "").length * (n.kind === "door" ? 8.4 : n.kind === "graph" ? 6.0 : 6.6)) / k;
    return { id: n.id, box: { x0: x0 - 3 / k, y0: y - 12 / k, x1: x0 + w + 3 / k, y1: y + 4 / k } };
  });
  return declutter(labels, []);
}

/**
 * The frame round each list: its hub and every box whose `group` names that hub, grown by
 * `pad`. `nodes` is a Map id → {x, y, w, h, group?}. Returns a Map hub id → {x0, y0, x1, y1}.
 */
export function groupFrames(nodes, pad = 14) {
  const out = new Map();
  const grow = (id, n) => {
    const f = out.get(id) ?? { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    f.x0 = Math.min(f.x0, n.x - n.w / 2 - pad);
    f.y0 = Math.min(f.y0, n.y - n.h / 2 - pad);
    f.x1 = Math.max(f.x1, n.x + n.w / 2 + pad);
    f.y1 = Math.max(f.y1, n.y + n.h / 2 + pad);
    out.set(id, f);
  };
  for (const n of nodes.values()) {
    if (!n.group) continue;
    if (!out.has(n.group) && nodes.get(n.group)) grow(n.group, nodes.get(n.group));
    grow(n.group, n);
  }
  return out;
}
