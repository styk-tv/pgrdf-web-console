// Places of interest: where the user was (the trail of levels), what was selected there, and
// the SHACL lens if one was on. Kept in this browser's localStorage, newest first. Going to a
// bookmark walks the same trail and flies to the same selection.

export const BOOKMARKS_KEY = "pgrdf.graph.bookmarks";
export const MAX_BOOKMARKS = 80;

const sameTrail = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);

// The same place (same trail, same selection) is one bookmark: saving it again renames it
// and moves it to the top.
export function addBookmark(list, b, now = Date.now()) {
  const entry = { id: b.id || `b${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, name: String(b.name || "").trim() || "a place", trail: b.trail || [], selected: b.selected || null, lens: b.lens || null, at: now };
  const rest = list.filter((x) => !(sameTrail(x.trail, entry.trail) && (x.selected || null) === entry.selected));
  return [entry, ...rest].slice(0, MAX_BOOKMARKS);
}

export const removeBookmark = (list, id) => list.filter((b) => b.id !== id);

export function renameBookmark(list, id, name) {
  const n = String(name || "").trim();
  return n ? list.map((b) => (b.id === id ? { ...b, name: n } : b)) : list;
}

// Is this bookmark the place on the stage now?
export const isHere = (b, trail, selected) => sameTrail(b.trail, trail) && (b.selected || null) === (selected || null);

// A name to start with: the deepest level's crumb, and the selection's short name.
export function suggestName(crumbs, selectedLabel) {
  const where = crumbs.length ? crumbs[crumbs.length - 1] : "catalog";
  return selectedLabel ? `${selectedLabel} · ${where}` : where;
}

// Only well-formed entries survive a read.
export function cleanBookmarks(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((b) => b && typeof b === "object" && typeof b.id === "string" && typeof b.name === "string" && Array.isArray(b.trail))
    .map((b) => ({ id: b.id, name: b.name, trail: b.trail.filter((l) => l && typeof l === "object" && typeof l.kind === "string"), selected: typeof b.selected === "string" ? b.selected : null, lens: typeof b.lens === "string" ? b.lens : null, at: Number(b.at) || 0 }))
    .slice(0, MAX_BOOKMARKS);
}

export function readBookmarks(store = globalThis.localStorage) {
  try { return cleanBookmarks(JSON.parse(store?.getItem(BOOKMARKS_KEY) || "[]")); } catch { return []; }
}

export function writeBookmarks(list, store = globalThis.localStorage) {
  try { store?.setItem(BOOKMARKS_KEY, JSON.stringify(cleanBookmarks(list))); return true; } catch { return false; }
}
