// Records' three levels — the collections home, one collection, one type — read from the trail it
// shares with graph mode (shell/address.js). A t: entry is graph mode's (Records' record page comes
// later) and is kept in the address so G goes back to it.
import { sparqlSafe } from "../lib/lib.js";
import { trailOf } from "../shell/address.js";

const HOME = { level: "collections", collection: null, type: null };

/** The level the address stands at; a name a read cannot hold goes no deeper than the level above. */
export function levelOf(search) {
  const trail = trailOf(search);
  const first = trail[0];
  const collection = first?.kind === "d" ? first.name.split(" ")[0] : trail.find((e) => e.kind === "g")?.name;
  if (!collection || !sparqlSafe(collection)) return HOME;
  const type = [...trail].reverse().find((e) => e.kind === "c")?.name ?? null;
  if (!type || !sparqlSafe(type)) return { level: "collection", collection, type: null };
  return { level: "type", collection, type };
}

const written = (params) => {
  const s = params.toString();
  return s ? `?${s}` : "";
};

/**
 * The address of a level, as a query string: `collection` null is the home (no trail; the
 * collection selected stays). Every other parameter stays; the trail's deeper entries and the
 * selection stay only while the collection and type are the same.
 */
export function trailTo({ collection = null, type = null }, search = location.search) {
  const params = new URLSearchParams(search);
  if (!collection) {
    params.delete("at");
    params.delete("sel");
    return written(params);
  }
  const now = levelOf(search);
  if (params.get("graph") !== collection) params.delete("focus");
  if (now.collection !== collection || now.type !== type) {
    params.delete("at");
    params.append("at", `g:${collection}`);
    if (type) params.append("at", `c:${type}`);
    params.delete("sel");
  }
  params.set("graph", collection);
  return written(params);
}

/** The address one level up, or null at the home. The home keeps the collection selected. */
export function upFrom(search = location.search) {
  const now = levelOf(search);
  if (now.level === "type") return trailTo({ collection: now.collection }, search);
  if (now.level !== "collection") return null;
  const params = new URLSearchParams(search);
  if (params.get("graph") !== now.collection) params.delete("focus");
  params.set("graph", now.collection);
  return trailTo({ collection: null }, written(params));
}
