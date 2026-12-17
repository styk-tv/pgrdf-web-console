// What a SHACL lens marks besides its target classes: the links its shapes constrain.
import { shortTerm } from "./model.js";

const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";

/**
 * The lines a lens dashes. On a class map: the links from a targeted class along a constrained
 * predicate. On drawn rows: a link whose predicate the shapes ask of its subject — by name
 * (a node target), or by a class the rows themselves give it (its rdf:type rows drawn here).
 * Map edge id → lines.
 */
export function lensEdges(model, links) {
  const out = new Map();
  if (!links?.size) return out;
  const typesOf = new Map();
  // A drawn term's classes: its rdf:type rows drawn as lines, or kept as tags on its box.
  for (const n of model.nodes) if (n.id?.startsWith("t:") && n.tags?.length) typesOf.set(n.id, [...n.tags]);
  for (const e of model.edges) {
    if (e.p !== RDF_TYPE || !e.from?.startsWith("t:") || !e.to?.startsWith("t:")) continue;
    typesOf.set(e.from, [...(typesOf.get(e.from) || []), e.to.slice(2)]);
  }
  for (const e of model.edges) {
    if (e.from?.startsWith("t:") && typeof e.p === "string" && e.p) {
      const keys = [e.from.slice(2), ...(typesOf.get(e.from) || [])];
      const lines = [...new Set(keys.flatMap((k) => links.get(`${k} ${e.p}`) || []))].map((l) => `${shortTerm(e.p)}: ${l}`);
      if (lines.length) out.set(e.id, lines);
      continue;
    }
    if (!e.from?.startsWith("class:") || !e.to?.startsWith("class:") || e.kind === "sub" || e.kind === "inst") continue;
    const cls = e.from.slice("class:".length);
    const lines = (e.ps || (e.p ? [e.p] : [])).flatMap((p) => (links.get(`${cls} ${p}`) || []).map((l) => `${shortTerm(p)}: ${l}`));
    if (lines.length) out.set(e.id, lines);
  }
  return out;
}

/**
 * The predicate boxes a shape constrains: at a term, those going out of it that a shape asks
 * of one of its classes (rdf:type, as tags on its box or the boxes its rdf:type group points
 * at); in the lists, any predicate a shape asks of a class. Map node id → lines.
 */
export function lensHubs(model, links) {
  const out = new Map();
  if (!links?.size) return out;
  for (const n of model.nodes) {
    if (n.role !== "pred") continue;
    const lines = lensRules(n, model, links);
    if (lines.length) out.set(n.id, lines);
  }
  return out;
}

/**
 * What a shape may target the term at the centre of a term level by: its classes (tags on its
 * box, or its rdf:type group) and the term itself (sh:targetNode). Null elsewhere.
 */
function termTypes(model) {
  const centre = model.nodes.find((n) => n.id === "c");
  if (centre?.role !== "iri") return null;
  const types = new Set([...(centre.tags || []), ...(centre.iri ? [centre.iri] : [])]);
  const byId = new Map(model.nodes.map((n) => [n.id, n]));
  for (const e of model.edges) if (e.from === `h:out:${RDF_TYPE}` && byId.get(e.to)?.iri) types.add(byId.get(e.to).iri);
  return types;
}

/**
 * What the lens's shapes ask of one box, for its card: a targeted class (every constrained
 * predicate), the term at the centre (the same, for its classes), a predicate box going out
 * of it (that predicate's constraints), or a predicate in the lists (per class). Lines,
 * without repeats; [] when the box has none.
 */
export function lensRules(n, model, links) {
  if (!n || !links?.size) return [];
  const ask = (classes, only) => {
    const out = new Set();
    for (const [k, lines] of links) {
      const at = k.indexOf(" ");
      const cls = k.slice(0, at), p = k.slice(at + 1);
      if (!classes?.has(cls) || (only && p !== only)) continue;
      for (const l of lines) out.add(only ? l : `${shortTerm(p)}: ${l}`);
    }
    return [...out];
  };
  if (n.role === "class" && n.iri) return ask(new Set([n.iri]));
  if (n.id === "c" && n.role === "iri") return ask(termTypes(model));
  // Any other term: only what a shape asks of it by name (its classes are not read here).
  if (n.role === "iri" && n.iri) return ask(new Set([n.iri]));
  if (n.role === "pred" && n.iri && n.id.startsWith("h:out:")) return ask(termTypes(model), n.iri);
  // A predicate on its own (the lists): what each targeted class is asked of it.
  if (n.role === "pred" && n.iri && !n.id.startsWith("h:")) {
    const out = new Set();
    for (const [k, lines] of links) {
      const at = k.indexOf(" ");
      if (k.slice(at + 1) === n.iri) for (const l of lines) out.add(`${shortTerm(k.slice(0, at))}: ${l}`);
    }
    return [...out];
  }
  return [];
}

/** Walking the lens's marks: the one after the current selection (⇧: before), round the end. */
export function nextMark(ids, current, back = false) {
  if (!ids?.length) return null;
  const at = ids.indexOf(current);
  if (at < 0) return back ? ids[ids.length - 1] : ids[0];
  return ids[(at + (back ? -1 : 1) + ids.length) % ids.length];
}

// ─── kept for the tab ───
// The lens survives a reload in this browser tab (sessionStorage), with when it was read.
const LENS_KEY = "pgrdf.lens";

/** What the tab keeps of a lens: plain arrays for its sets and maps. */
export function lensToJson(lens, at = Date.now()) {
  if (!lens?.shapes) return null;
  return {
    shapes: lens.shapes,
    at: lens.at ?? at,
    targets: [...(lens.targets || [])],
    badges: [...(lens.badges || new Map())],
    links: [...(lens.links || new Map())],
    failing: lens.failing ? [...lens.failing] : null,
    applies: lens.applies ? [...lens.applies] : null,
    appliesCapped: !!lens.appliesCapped,
  };
}

/** A lens again from what the tab kept; null for anything that is not one. */
export function lensFromJson(j) {
  if (!j || typeof j.shapes !== "string" || !Array.isArray(j.targets)) return null;
  const pairs = (x) => (Array.isArray(x) ? x.filter((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === "string") : []);
  return {
    shapes: j.shapes,
    at: Number.isFinite(j.at) ? j.at : null,
    targets: new Set(j.targets.filter((t) => typeof t === "string")),
    badges: new Map(pairs(j.badges)),
    links: new Map(pairs(j.links).filter(([, v]) => Array.isArray(v))),
    failing: Array.isArray(j.failing) ? new Set(j.failing) : null,
    applies: Array.isArray(j.applies) ? new Set(j.applies.filter((g) => typeof g === "string")) : null,
    appliesCapped: j.appliesCapped === true,
  };
}

export function readLens(store = globalThis.sessionStorage) {
  try { return lensFromJson(JSON.parse(store?.getItem(LENS_KEY) || "null")); } catch { return null; }
}

export function writeLens(lens, store = globalThis.sessionStorage) {
  try {
    const j = lensToJson(lens);
    if (j) store?.setItem(LENS_KEY, JSON.stringify(j));
    else store?.removeItem(LENS_KEY);
  } catch { /* not kept: the lens still works on this page */ }
}

/** At a class or term level: whether the lens's shapes judge what the level is about (its focus nodes). */
export function lensJudges(level, model, targets) {
  if (!targets?.size || !level) return null;
  if (level.kind === "class") return targets.has(level.cls) ? "the lens's shapes judge each" : null;
  if (level.kind === "iri") {
    const keys = termTypes(model);
    return keys && [...keys].some((t) => targets.has(t)) ? "the lens's shapes judge it" : null;
  }
  return null;
}
