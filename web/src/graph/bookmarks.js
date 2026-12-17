// Places of interest: where the user was (the trail of levels), what was selected there, and
// the SHACL lens if one was on. Kept in this browser's localStorage, newest first. Going to a
// bookmark walks the same trail and flies to the same selection.

export const BOOKMARKS_KEY = "pgrdf.graph.bookmarks";
export const MAX_BOOKMARKS = 80;

const sameTrail = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);

// The same place (same trail, same selection) is one bookmark: saving it again renames it
// and moves it to the top.
export function addBookmark(list, b, now = Date.now()) {
  const entry = { id: b.id || `b${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, name: String(b.name || "").trim() || "a place", trail: b.trail || [], selected: b.selected || null, lens: b.lens || null, line: lineOf(b.line), at: now };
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

// The levels a place can be on (drawn rows are data, not a place).
const LEVELS = new Set(["schema", "class", "iri", "diff"]);

// What the level held when it was saved (the line under the trail), kept short.
const lineOf = (t) => (typeof t === "string" && t.trim() ? t.trim().slice(0, 160) : null);

// Only well-formed entries survive a read.
export function cleanBookmarks(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((b) => b && typeof b === "object" && typeof b.id === "string" && typeof b.name === "string" && Array.isArray(b.trail))
    .map((b) => ({ id: b.id, name: b.name, trail: b.trail.filter((l) => l && typeof l === "object" && LEVELS.has(l.kind)), selected: typeof b.selected === "string" ? b.selected : null, lens: typeof b.lens === "string" ? b.lens : null, line: lineOf(b.line), at: Number(b.at) || 0 }))
    .slice(0, MAX_BOOKMARKS);
}

export function readBookmarks(store = globalThis.localStorage) {
  try { return cleanBookmarks(JSON.parse(store?.getItem(BOOKMARKS_KEY) || "[]")); } catch { return []; }
}

export function writeBookmarks(list, store = globalThis.localStorage) {
  try { store?.setItem(BOOKMARKS_KEY, JSON.stringify(cleanBookmarks(list))); return true; } catch { return false; }
}

// A file of places, to keep or to carry to another browser.
export const PLACES_FILE = "pgrdf-console-places";
export function exportBookmarks(list, now = new Date()) {
  return JSON.stringify({ kind: PLACES_FILE, version: 1, saved: now.toISOString(), places: cleanBookmarks(list) }, null, 2);
}

/**
 * Places read from such a file (or a bare list) join the ones here: the same place (trail and
 * selection) is replaced by the file's, and an id already used by another place gets a new one.
 */
export function importBookmarks(list, text, now = Date.now()) {
  let raw;
  try { raw = JSON.parse(text); } catch { return { list, added: 0, error: "not a JSON file" }; }
  const places = cleanBookmarks(Array.isArray(raw) ? raw : raw?.kind === PLACES_FILE ? raw.places : null);
  if (!places.length) return { list, added: 0, updated: 0, error: "no places in this file" };
  let out = list;
  let added = 0;
  let updated = 0;
  for (const b of [...places].reverse()) {
    const same = (x) => sameTrail(x.trail, b.trail) && (x.selected || null) === b.selected;
    const clash = out.some((x) => x.id === b.id && !same(x));
    if (out.some(same)) updated += 1; else added += 1;
    out = addBookmark(out, { ...b, id: clash ? undefined : b.id }, b.at || now);
  }
  return { list: out, added, updated, error: null };
}
