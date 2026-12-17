// The overview: the whole drawing in a small frame, with the part the window shows. It only
// appears while some of the drawing is out of sight; a click there flies the view to that
// point, a drag moves it along.

export const MINI = { w: 176, h: 112, pad: 7 };

// The world rectangle every box fills.
export function boundsOf(pos) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of pos.values()) {
    x0 = Math.min(x0, n.x - n.w / 2); x1 = Math.max(x1, n.x + n.w / 2);
    y0 = Math.min(y0, n.y - n.h / 2); y1 = Math.max(y1, n.y + n.h / 2);
  }
  return x0 === Infinity ? null : { x0, y0, x1, y1 };
}

// World → overview: one scale for both axes, the drawing centred in the frame.
export function miniFrame(b, w = MINI.w, h = MINI.h, pad = MINI.pad) {
  const bw = Math.max(1, b.x1 - b.x0);
  const bh = Math.max(1, b.y1 - b.y0);
  const s = Math.min((w - 2 * pad) / bw, (h - 2 * pad) / bh);
  return { s, ox: (w - bw * s) / 2 - b.x0 * s, oy: (h - bh * s) / 2 - b.y0 * s };
}
export const toMini = (f, x, y) => ({ x: x * f.s + f.ox, y: y * f.s + f.oy });
export const fromMini = (f, mx, my) => ({ x: (mx - f.ox) / f.s, y: (my - f.oy) / f.s });

// The part of the world the room shows.
export function seenRect(v, room) {
  return { x0: (room.x0 - v.x) / v.k, y0: (room.y0 - v.y) / v.k, x1: (room.x1 - v.x) / v.k, y1: (room.y1 - v.y) / v.k };
}

// Is all of the drawing in view? Then the overview has nothing to add.
export function allSeen(b, seen, slack = 4) {
  return !!b && b.x0 >= seen.x0 - slack && b.y0 >= seen.y0 - slack && b.x1 <= seen.x1 + slack && b.y1 <= seen.y1 + slack;
}

// Every box `pick` keeps, as one path; a far box still shows as a speck.
export function boxesPath(nodes, f, pick = () => true) {
  let d = "";
  for (const n of nodes) {
    if (!pick(n)) continue;
    const w = Math.max(1.6, n.w * f.s);
    const h = Math.max(1.2, n.h * f.s);
    const x = n.x * f.s + f.ox - w / 2;
    const y = n.y * f.s + f.oy - h / 2;
    d += `M${x.toFixed(1)} ${y.toFixed(1)}h${w.toFixed(1)}v${h.toFixed(1)}h${(-w).toFixed(1)}z`;
  }
  return d;
}

// The view that puts a world point in the middle of the room, at the same zoom.
export function centreOn(v, room, p) {
  return { k: v.k, x: (room.x0 + room.x1) / 2 - p.x * v.k, y: (room.y0 + room.y1) / 2 - p.y * v.k };
}

// ─── where the overview sits ───
// In a corner of the free room: the one with the fewest boxes under it, so it never covers
// what is being looked at. It moves only when another corner is clearly quieter.
export const CORNERS = ["bl", "br", "tl", "tr"];
export function cornerRect(corner, fr, w = MINI.w, h = MINI.h, gap = 10) {
  return { x: corner[1] === "l" ? fr.x0 + gap : fr.x1 - w - gap, y: corner[0] === "b" ? fr.y1 - h - gap : fr.y0 + gap, w, h };
}
export function boxesUnder(rect, boxes, v) {
  let n = 0;
  for (const b of boxes) {
    const x = b.x * v.k + v.x, y = b.y * v.k + v.y, hw = (b.w * v.k) / 2, hh = (b.h * v.k) / 2;
    if (x + hw > rect.x && x - hw < rect.x + rect.w && y + hh > rect.y && y - hh < rect.y + rect.h) n += 1;
  }
  return n;
}
export function quietCorner(boxes, v, fr, current = "bl") {
  const list = [...boxes];
  const here = boxesUnder(cornerRect(current, fr), list, v);
  let best = current;
  let fewest = here;
  for (const c of CORNERS) {
    const n = boxesUnder(cornerRect(c, fr), list, v);
    if (n < fewest) { best = c; fewest = n; }
  }
  return fewest < here && (fewest === 0 || here - fewest >= 2) ? best : current;
}
