// Where the boxes were left, per level, for this browser tab (sessionStorage): coming back to
// a level, or reloading the page, puts every box back where it was and keeps pins pinned.

const KEY = "pgrdf.places";
export const MAX_PLACES = 16;
export const MAX_BOXES = 600;

function readAll(store) {
  try {
    const all = JSON.parse(store?.getItem(KEY) || "[]");
    return Array.isArray(all) ? all : [];
  } catch {
    return [];
  }
}

/** The saved boxes of `place`: Map id → {x, y, pinned}. Empty when nothing was saved. */
export function readPlace(store, place) {
  const hit = readAll(store).find((p) => p?.place === place);
  const out = new Map();
  for (const [id, x, y, pin] of hit?.boxes || []) {
    if (typeof id === "string" && Number.isFinite(x) && Number.isFinite(y)) out.set(id, { x, y, pinned: pin === 1 });
  }
  return out;
}

/** Forgets where the boxes of `place` were left: the level is laid out afresh next time. */
export function forgetPlace(store, place) {
  if (!store || !place) return false;
  const all = readAll(store);
  const rest = all.filter((p) => p?.place !== place);
  if (rest.length === all.length) return false;
  try { store.setItem(KEY, JSON.stringify(rest)); } catch { /* nothing to do */ }
  return true;
}

/**
 * Saves the boxes (`{id, x, y}`) of `place` as the newest one. Boxes saved before and not in
 * `boxes` stay (a level drawn while still loading shows only some of its boxes), after the
 * new ones, up to MAX_BOXES; the oldest places beyond MAX_PLACES are dropped. A full or
 * missing store is not an error: the layout is simply not remembered.
 */
export function writePlace(store, place, boxes, pinned = (b) => b.fx != null) {
  if (!store || !place) return;
  const all = readAll(store);
  const kept = [];
  const seen = new Set();
  for (const b of boxes) {
    if (kept.length >= MAX_BOXES) break;
    if (!Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
    kept.push([b.id, Math.round(b.x * 10) / 10, Math.round(b.y * 10) / 10, pinned(b) ? 1 : 0]);
    seen.add(b.id);
  }
  for (const b of all.find((p) => p?.place === place)?.boxes || []) {
    if (kept.length >= MAX_BOXES) break;
    if (Array.isArray(b) && !seen.has(b[0])) kept.push(b);
  }
  const rest = all.filter((p) => p?.place !== place);
  const next = [{ place, boxes: kept }, ...rest].slice(0, MAX_PLACES);
  try {
    store.setItem(KEY, JSON.stringify(next));
  } catch {
    try { store.setItem(KEY, JSON.stringify(next.slice(0, 1))); } catch { /* nothing to do */ }
  }
}
