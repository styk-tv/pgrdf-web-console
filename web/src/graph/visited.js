// The levels visited in this browser tab, newest first: the trail only holds the path that led
// here, this holds every level gone to, so any of them is one click away again.

const KEY = "pgrdf.visited";
export const MAX_VISITED = 20;

// A level by what it is: a class is the same level whether its count came with it or not.
const keyOf = (trail) => {
  const { count, ...level } = trail[trail.length - 1] || {};
  return JSON.stringify(level);
};

/** The list with `trail` (a level gone to now) first, met once (the newest way there wins). */
export function remember(list, trail, at = Date.now(), max = MAX_VISITED) {
  if (!Array.isArray(trail) || !trail.length) return list;
  // Drawn rows live only on this page's stage: not a level to come back to.
  if (trail[trail.length - 1]?.kind === "rows") return list;
  const k = keyOf(trail);
  return [{ trail, at }, ...list.filter((v) => keyOf(v.trail) !== k)].slice(0, max);
}

export function readVisited(store = globalThis.sessionStorage) {
  try {
    const all = JSON.parse(store?.getItem(KEY) || "[]");
    return Array.isArray(all) ? all.filter((v) => Array.isArray(v?.trail) && v.trail.length && Number.isFinite(v.at)).slice(0, MAX_VISITED) : [];
  } catch {
    return [];
  }
}

export function writeVisited(list, store = globalThis.sessionStorage) {
  try { store?.setItem(KEY, JSON.stringify(list.slice(0, MAX_VISITED))); } catch { /* not kept: nothing else breaks */ }
}

/** The level `trail` is at, once read, says what it holds (the line under the trail); the same list when nothing changes. */
export function describe(list, trail, line) {
  if (!line || !Array.isArray(trail) || !trail.length) return list;
  const k = keyOf(trail);
  const i = list.findIndex((v) => keyOf(v.trail) === k);
  if (i < 0 || list[i].line === line) return list;
  return list.map((v, j) => (j === i ? { ...v, line } : v));
}

/** True when `v` is the level `trail` is at now. */
export const isAt = (v, trail) => trail.length > 0 && keyOf(v.trail) === keyOf(trail);
