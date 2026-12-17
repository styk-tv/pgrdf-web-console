// What a SHACL lens marks besides its target classes: the links its shapes constrain.
import { abbreviate } from "../lib/lib.js";

const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";

/** On a class map: the links from a targeted class along a constrained predicate. Map edge id → lines. */
export function lensEdges(model, links) {
  const out = new Map();
  if (!links?.size) return out;
  for (const e of model.edges) {
    if (!e.from?.startsWith("class:") || !e.to?.startsWith("class:") || e.kind === "sub" || e.kind === "inst") continue;
    const cls = e.from.slice("class:".length);
    const lines = (e.ps || (e.p ? [e.p] : [])).flatMap((p) => (links.get(`${cls} ${p}`) || []).map((l) => `${abbreviate(p)}: ${l}`));
    if (lines.length) out.set(e.id, lines);
  }
  return out;
}

/**
 * At a term: the predicate boxes going out that a shape constrains for one of the term's
 * classes (its rdf:type, as tags on its box or as the boxes its rdf:type group points at).
 * Map node id → lines.
 */
export function lensHubs(model, links) {
  const out = new Map();
  const centre = model.nodes.find((n) => n.id === "c");
  if (!links?.size || centre?.role !== "iri") return out;
  const types = new Set(centre.tags || []);
  const byId = new Map(model.nodes.map((n) => [n.id, n]));
  for (const e of model.edges) if (e.from === `h:out:${RDF_TYPE}` && byId.get(e.to)?.iri) types.add(byId.get(e.to).iri);
  for (const n of model.nodes) {
    if (n.role !== "pred" || !n.id.startsWith("h:out:")) continue;
    const lines = [...types].flatMap((t) => links.get(`${t} ${n.iri}`) || []);
    if (lines.length) out.set(n.id, lines);
  }
  return out;
}
