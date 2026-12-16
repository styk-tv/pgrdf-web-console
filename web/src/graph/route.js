// Right-angle edges: out of one box's side, a single bend run, into the other box's side.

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

/**
 * Edges that leave one box towards the same side share a trunk; spreading their bend runs a
 * few px apart keeps parallel runs readable. Answers a lane offset per edge id.
 */
export function lanes(edges, pos) {
  const groups = new Map();
  for (const e of edges) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) continue;
    const horizontal = Math.abs(b.x - a.x) * 0.8 >= Math.abs(b.y - a.y);
    const key = `${e.from}|${horizontal ? (b.x > a.x ? "r" : "l") : b.y > a.y ? "d" : "u"}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const out = new Map();
  for (const list of groups.values()) {
    list.forEach((e, i) => out.set(e.id, (i - (list.length - 1) / 2) * 5));
  }
  return out;
}
