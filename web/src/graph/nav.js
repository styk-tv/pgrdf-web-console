// Moving the selection from the keyboard: arrows go to the nearest box in that direction,
// Tab walks round the neighbours of one box, clockwise from twelve o'clock.

const DIRS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

export const isArrow = (key) => key in DIRS;

/**
 * The box to move to from `from` ({id, x, y}) for an arrow key: the nearest one ahead, inside a
 * cone of about 63° either side, with sideways distance costing twice as much as distance ahead.
 * With no `from`, the box nearest to `centre`. Null when nothing lies that way.
 */
export function nearest(nodes, from, key, centre = { x: 0, y: 0 }) {
  let best = null;
  let score = Infinity;
  if (!from) {
    for (const n of nodes) {
      const s = Math.hypot(n.x - centre.x, n.y - centre.y);
      if (s < score) { score = s; best = n; }
    }
    return best?.id ?? null;
  }
  const [ux, uy] = DIRS[key] || [0, 0];
  for (const n of nodes) {
    if (n.id === from.id) continue;
    const dx = n.x - from.x;
    const dy = n.y - from.y;
    const ahead = dx * ux + dy * uy;
    const aside = Math.abs(dx * uy - dy * ux);
    if (ahead <= 1 || aside > ahead * 2) continue;
    const s = ahead + aside * 2;
    if (s < score) { score = s; best = n; }
  }
  return best?.id ?? null;
}

/** The boxes joined to `id` by an edge either way, clockwise from twelve o'clock around it. */
export function neighbours(pos, edges, id) {
  const at = pos.get(id);
  const ids = new Set();
  for (const e of edges) {
    if (e.from === id) ids.add(e.to);
    else if (e.to === id) ids.add(e.from);
  }
  ids.delete(id);
  const angle = (n) => (Math.atan2(n.y - at.y, n.x - at.x) + Math.PI * 2.5) % (Math.PI * 2);
  return [...ids].filter((n) => pos.has(n)).sort((a, b) => angle(pos.get(a)) - angle(pos.get(b)));
}

/** The next neighbour of `anchor` after `current` (step 1) or before it (step -1). */
export function cycle(pos, edges, anchor, current, step = 1) {
  if (!pos.has(anchor)) return null;
  const list = neighbours(pos, edges, anchor);
  if (!list.length) return null;
  const i = list.indexOf(current);
  if (i < 0) return step > 0 ? list[0] : list[list.length - 1];
  return list[(i + step + list.length) % list.length];
}
