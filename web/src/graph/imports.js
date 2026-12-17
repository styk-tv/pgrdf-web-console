// Which graphs import which: two small reads over every graph (owl:imports, and the ontology
// each graph declares), resolved to pairs of graphs held in this database. An import of an
// ontology nobody loaded has no graph to point at and is left out of the drawing.

const OWL = "http://www.w3.org/2002/07/owl#";

export const IMPORTS_LIMIT = 5000;

export const importsQueries = {
  imports: `SELECT DISTINCT ?g ?o WHERE { GRAPH ?g { ?s <${OWL}imports> ?o } } LIMIT ${IMPORTS_LIMIT}`,
  ontologies: `SELECT DISTINCT ?g ?ont WHERE { GRAPH ?g { ?ont a <${OWL}Ontology> } } LIMIT ${IMPORTS_LIMIT}`,
};

/** A name as an import may spell it: no scheme, no file extension, no trailing `#` or `/`. */
export const sameName = (iri) =>
  String(iri).trim().replace(/^https?:\/\//i, "").replace(/(\.ttl|\.owl|\.rdf|\.n3|\.nt|\.jsonld)?[#/]*$/i, "");

/**
 * The import pairs `{from, to}` between graphs of `graphIris`, from the rows of the two
 * queries: an import names an ontology, which the graph declaring it stands for; failing
 * that, a graph of the same name. Self-imports and repeats are dropped. `outside` counts the
 * imports that name nothing held here.
 */
export function importsFrom(importRows, ontologyRows, graphIris) {
  const held = new Set(graphIris);
  const graphOf = new Map();
  for (const g of graphIris) graphOf.set(sameName(g), g);
  // A declared ontology wins over a graph that merely shares its name.
  for (const r of ontologyRows || []) if (held.has(r.g) && r.ont) graphOf.set(sameName(r.ont), r.g);
  const pairs = new Map();
  let outside = 0;
  for (const r of importRows || []) {
    if (!held.has(r.g) || !r.o) continue;
    const to = graphOf.get(sameName(r.o));
    if (!to) { outside += 1; continue; }
    if (to === r.g) continue;
    pairs.set(`${r.g}\n${to}`, { from: r.g, to });
  }
  return { pairs: [...pairs.values()], outside };
}
