// The camera over the stage: what a wheel or trackpad gesture means, gentle flights from one
// place to another (out a little, across, in again), coasting after a swipe, and pinching with
// two fingers. Pure functions; the stage owns the view and the frames.

// A view: screen = world * k + (x, y).

// ─── wheel and trackpad ───
// A trackpad sends small, often fractional deltas on both axes, and a pinch arrives as a wheel
// event with ctrlKey set. A mouse wheel sends whole steps on one axis (or lines). Once a
// gesture looks like a trackpad, the next events within a short while are read the same way,
// so one swipe never flips between panning and zooming.
export const PAD_MEMORY_MS = 450;

export function wheelIntent(e, memo, now, mode = "auto") {
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
  const dx = e.deltaX * unit;
  const dy = e.deltaY * unit;
  // A pinch on a trackpad (and ctrl + wheel on a mouse) zooms, whatever the preference.
  if (e.ctrlKey) {
    memo.pad = now;
    return { kind: "zoom", factor: Math.exp(-dy * 0.012) };
  }
  if (mode === "zoom") return { kind: "zoom", factor: Math.exp(-dy * 0.0016) };
  if (mode === "pan") return { kind: "pan", dx: -dx, dy: -dy };
  const padLike = e.deltaMode === 0 && (dx !== 0 || !Number.isInteger(dy) || Math.abs(dy) < 40);
  const recent = memo.pad != null && now - memo.pad < PAD_MEMORY_MS;
  if (padLike || recent) {
    memo.pad = now;
    return { kind: "pan", dx: -dx, dy: -dy };
  }
  // A mouse wheel: zoom at the cursor, a calm step per notch.
  return { kind: "zoom", factor: Math.exp(-Math.sign(dy) * Math.min(Math.abs(dy), 120) * 0.0016) };
}

// Zoom by a factor about a screen point, inside the zoom limits.
export const K_MIN = 0.06;
export const K_MAX = 4;
export function zoomAbout(v, factor, cx, cy) {
  const k = Math.max(K_MIN, Math.min(K_MAX, v.k * factor));
  return { k, x: cx - ((cx - v.x) * k) / v.k, y: cy - ((cy - v.y) * k) / v.k };
}

// ─── flights ───
// Smooth zooming and panning after van Wijk and Nuij (2003): the camera rises (zooms out) in
// proportion to the distance, crosses, and settles, so the eye keeps its bearings. The view is
// described by the world point under the middle of the room and the world width the room shows.
const cosh = (x) => ((x = Math.exp(x)) + 1 / x) / 2;
const sinh = (x) => ((x = Math.exp(x)) - 1 / x) / 2;
const tanh = (x) => ((x = Math.exp(2 * x)) - 1) / (x + 1);

export function zoomPath(p0, p1, rho = 1.3) {
  const [ux0, uy0, w0] = p0;
  const [ux1, uy1, w1] = p1;
  const dx = ux1 - ux0;
  const dy = uy1 - uy0;
  const d2 = dx * dx + dy * dy;
  const rho2 = rho * rho;
  const rho4 = rho2 * rho2;
  let at;
  let S;
  if (d2 < 1e-12) {
    S = Math.log(w1 / w0) / rho;
    at = (t) => [ux0 + t * dx, uy0 + t * dy, w0 * Math.exp(rho * t * S)];
  } else {
    const d1 = Math.sqrt(d2);
    const b0 = (w1 * w1 - w0 * w0 + rho4 * d2) / (2 * w0 * rho2 * d1);
    const b1 = (w1 * w1 - w0 * w0 - rho4 * d2) / (2 * w1 * rho2 * d1);
    const r0 = Math.log(Math.sqrt(b0 * b0 + 1) - b0);
    const r1 = Math.log(Math.sqrt(b1 * b1 + 1) - b1);
    S = (r1 - r0) / rho;
    at = (t) => {
      const s = t * S;
      const c0 = cosh(r0);
      const u = (w0 / (rho2 * d1)) * (c0 * tanh(rho * s + r0) - sinh(r0));
      return [ux0 + u * dx, uy0 + u * dy, (w0 * c0) / cosh(rho * s + r0)];
    };
  }
  return { at, length: Math.abs(S) };
}

// Ease in and out (a calm start and a calm landing).
export const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

// A flight from one view to another, framed by the room (the free gap between the panels).
// `pace` stretches every flight (1 = the default; the motion knob sets it).
export function flight(from, to, room, pace = 1) {
  const W = Math.max(1, room.x1 - room.x0);
  const gx = (room.x0 + room.x1) / 2;
  const gy = (room.y0 + room.y1) / 2;
  const toPath = (v) => [(gx - v.x) / v.k, (gy - v.y) / v.k, W / v.k];
  const path = zoomPath(toPath(from), toPath(to));
  const ms = Math.round(Math.max(480, Math.min(1500, 420 + path.length * 260)) * pace);
  const at = (t) => {
    if (t >= 1) return { k: to.k, x: to.x, y: to.y };
    const [cx, cy, w] = path.at(easeInOut(Math.max(0, t)));
    const k = W / w;
    return { k, x: gx - cx * k, y: gy - cy * k };
  };
  return { at, ms };
}

// ─── framing ───
// The view that shows a world rectangle in the middle of the room, at zoom k.
export function centreOn(rect, room, k) {
  const cx = (rect.x0 + rect.x1) / 2;
  const cy = (rect.y0 + rect.y1) / 2;
  return { k, x: (room.x0 + room.x1) / 2 - cx * k, y: (room.y0 + room.y1) / 2 - cy * k };
}

// The zoom at which a world rectangle fits the room, with a margin on each side.
export function kToFit(rect, room, margin = 48) {
  const w = Math.max(1, rect.x1 - rect.x0);
  const h = Math.max(1, rect.y1 - rect.y0);
  return Math.min((room.x1 - room.x0 - 2 * margin) / w, (room.y1 - room.y0 - 2 * margin) / h);
}

// Where to look when a box is selected: the box and its neighbours, framed in the room.
// The zoom stays where the user left it while the neighbourhood fits; a view zoomed too far
// out to read comes in to `readable`; a neighbourhood too big to fit pulls the camera back,
// but never below `floor`. Returns null when nothing needs to move.
export function frameFocus(view, box, neighbours, room, { readable = 0.62, ceiling = 1.25, floor = 0.3, margin = 56 } = {}) {
  const r = { x0: box.x - box.w / 2, y0: box.y - box.h / 2, x1: box.x + box.w / 2, y1: box.y + box.h / 2 };
  for (const n of neighbours) {
    r.x0 = Math.min(r.x0, n.x - n.w / 2); r.x1 = Math.max(r.x1, n.x + n.w / 2);
    r.y0 = Math.min(r.y0, n.y - n.h / 2); r.y1 = Math.max(r.y1, n.y + n.h / 2);
  }
  const fits = kToFit(r, room, margin);
  const k = Math.max(floor, Math.min(ceiling, fits, Math.max(view.k, readable)));
  const target = centreOn(r, room, k);
  // The selected box itself always ends up inside the room, even when its neighbours cannot.
  const sx = box.x * k + target.x;
  const sy = box.y * k + target.y;
  const hw = (box.w * k) / 2 + 24;
  const hh = (box.h * k) / 2 + 24;
  if (sx - hw < room.x0) target.x += room.x0 - (sx - hw);
  if (sx + hw > room.x1) target.x -= sx + hw - room.x1;
  if (sy - hh < room.y0) target.y += room.y0 - (sy - hh);
  if (sy + hh > room.y1) target.y -= sy + hh - room.y1;
  const still = Math.abs(target.k - view.k) / view.k < 0.02 && Math.hypot(target.x - view.x, target.y - view.y) < 12;
  return still ? null : target;
}

/** Whether a box, as the view draws it, lies wholly inside the room (screen px). */
export function boxInRoom(view, box, room) {
  const sx = box.x * view.k + view.x, sy = box.y * view.k + view.y;
  const hw = (box.w * view.k) / 2, hh = (box.h * view.k) / 2;
  return sx - hw >= room.x0 && sx + hw <= room.x1 && sy - hh >= room.y0 && sy + hh <= room.y1;
}

// The neighbours worth framing: the nearest ones, at most `cap`, so a hub with a hundred
// links does not pull the camera all the way out. Soft lines (owl:imports) count: a graph's
// imports are much of why it is selected.
export function nearestNeighbours(pos, edges, id, cap = 14) {
  const me = pos.get(id);
  if (!me) return [];
  const seen = new Set();
  const out = [];
  for (const e of edges) {
    const other = e.from === id ? e.to : e.to === id ? e.from : null;
    if (other == null || seen.has(other)) continue;
    seen.add(other);
    const n = pos.get(other);
    if (n) out.push(n);
  }
  out.sort((a, b) => Math.hypot(a.x - me.x, a.y - me.y) - Math.hypot(b.x - me.x, b.y - me.y));
  return out.slice(0, cap);
}

// ─── coasting ───
// The pointer's speed at release, from its last few samples (px per ms).
export function releaseVelocity(samples, now, window = 90) {
  const recent = samples.filter((s) => now - s.t <= window);
  if (recent.length < 2) return { vx: 0, vy: 0 };
  const a = recent[0];
  const b = recent[recent.length - 1];
  const dt = Math.max(1, b.t - a.t);
  return { vx: (b.x - a.x) / dt, vy: (b.y - a.y) / dt };
}

// One coasting frame: move by the velocity, then slow down (friction is the fraction of speed
// kept per 16 ms). Returns the new velocity; below `stop` px/ms the coast ends.
export function coastStep(vel, dt, friction = 0.93, stop = 0.015) {
  const keep = friction ** (dt / 16);
  const vx = vel.vx * keep;
  const vy = vel.vy * keep;
  return { dx: vel.vx * dt, dy: vel.vy * dt, vx, vy, done: Math.hypot(vx, vy) < stop };
}

// ─── two fingers ───
// The view that keeps the world points under two fingers under them as they move.
export function pinchView(v, a0, b0, a1, b1) {
  const d0 = Math.max(1, Math.hypot(b0.x - a0.x, b0.y - a0.y));
  const d1 = Math.max(1, Math.hypot(b1.x - a1.x, b1.y - a1.y));
  const k = Math.max(K_MIN, Math.min(K_MAX, v.k * (d1 / d0)));
  const m0 = { x: (a0.x + b0.x) / 2, y: (a0.y + b0.y) / 2 };
  const m1 = { x: (a1.x + b1.x) / 2, y: (a1.y + b1.y) / 2 };
  const wx = (m0.x - v.x) / v.k;
  const wy = (m0.y - v.y) / v.k;
  return { k, x: m1.x - wx * k, y: m1.y - wy * k };
}
