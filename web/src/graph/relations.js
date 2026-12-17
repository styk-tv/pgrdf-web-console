// What the engine itself recorded between graphs (GET /api/graphs/relations): each graph's
// latest verdict, and which graph judged it, or which one it was carved, copied or moved
// from. The engine's record decides a graph's light; the console's own ledger is only a
// fallback, and says so.

/** The answer's graphs by IRI. */
export function relationsIndex(data) {
  const index = new Map();
  for (const g of data?.graphs || []) if (g && typeof g.iri === "string") index.set(g.iri, g);
  return index;
}

/** A graph's latest verdict from the engine: `{state: ok|bad|unknown, …}`, or null. */
export const verdictOf = (index, iri) => index?.get(iri)?.verdict || null;

const DERIVED = new Set(["carved", "copied", "moved"]);

/**
 * The lines between graphs: data → the shapes graph that last judged it (with that verdict),
 * and source → the graph carved, copied or moved from it. Only graphs listed on both ends;
 * one line per pair and kind, the newest.
 */
export function relationPairs(index, graphIris) {
  const held = new Set(graphIris);
  const seen = new Set();
  const out = [];
  for (const [iri, g] of index || []) {
    if (!held.has(iri)) continue;
    for (const r of g.relations || []) {
      if (!r?.other_iri || !held.has(r.other_iri) || r.other_iri === iri) continue;
      const pair = r.kind === "validated"
        ? { from: iri, to: r.other_iri, kind: "validated", state: r.state || "unknown", at: r.at, results: r.results }
        : DERIVED.has(r.kind) ? { from: r.other_iri, to: iri, kind: r.kind, at: r.at } : null;
      if (!pair) continue;
      const key = `${pair.kind}|${pair.from}|${pair.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(pair);
    }
  }
  return out;
}

/**
 * The data graphs the engine recorded as validated against one shapes graph: the newest verdict
 * per data graph, failing ones first, then newest. The record keeps how many results, not which
 * focus nodes.
 */
export function judgedBy(index, shapesIri) {
  if (!shapesIri) return [];
  const by = new Map();
  for (const [iri, g] of index || []) {
    if (iri === shapesIri) continue;
    for (const r of g.relations || []) {
      if (r?.kind !== "validated" || r.other_iri !== shapesIri) continue;
      const was = by.get(iri);
      if (!was || Date.parse(r.at) > Date.parse(was.at)) by.set(iri, { data: iri, state: r.state || "unknown", results: r.results ?? null, at: r.at, mode: r.mode || null, materialization: r.materialization || null });
    }
  }
  // Failing verdicts first (what a reader came for), then the newest.
  return [...by.values()].sort((a, b) => (b.state === "bad") - (a.state === "bad") || (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
}

/** "conforms", "fails · 3 results", "judged": what a verdict says, in words. */
export function verdictWords(v) {
  if (!v) return "";
  if (v.state === "ok") return "conforms";
  if (v.state === "bad") return `fails${v.results != null ? ` · ${v.results} result${v.results === 1 ? "" : "s"}` : ""}`;
  return "judged (no verdict recorded)";
}

/** How long ago, roughly: "just now", "5 min", "3 h", "12 d". */
export function ago(at, now = Date.now()) {
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, (now - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400 * 2) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

/**
 * The boxes of graphs the engine is working on now (`busy`: graph IRI → its activity rows),
 * added to `base` marks: the graph's own box, a level's centre standing for it, or the closed
 * namespace that holds it.
 */
export function busyMarks(nodes, busy, base = null) {
  if (!busy?.size) return base;
  const out = new Map(base || []);
  const add = (id) => out.set(id, `${out.get(id) || ""} busy`.trim());
  for (const n of nodes) {
    const iri = n.kind === "graph" && n.role !== "class" && n.role !== "iri" ? (n.iri || n.graph?.iri) : n.id === "c" ? n.graph?.iri : null;
    if (iri && busy.has(iri)) add(n.id);
    else if (n.kind === "ns" && n.ns && !n.open && [...busy.keys()].some((g) => g.startsWith(n.ns))) add(n.id);
  }
  return out;
}
