// The questions Records asks, as SPARQL. The evidence pane shows them as they are, so a reader can
// see where every sentence came from. Every read names its graph: without GRAPH, pgRDF reads the
// union of all graphs. Kept apart from the screens: the words here are RDF's, not the reader's.

const OWL = "http://www.w3.org/2002/07/owl#";
const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const RDFS = "http://www.w3.org/2000/01/rdf-schema#";
const SH = "http://www.w3.org/ns/shacl#";
const DCT = "http://purl.org/dc/terms/";
const DC = "http://purl.org/dc/elements/1.1/";

const LIMIT = 5000;
const words = (p) => `SELECT ?g ?o ?t (LANG(?t) AS ?lang) WHERE { GRAPH ?g { ?o a <${OWL}Ontology> . ?o <${p}> ?t } } LIMIT ${LIMIT}`;
const rows = (pattern) => `SELECT DISTINCT ?g ?c WHERE { GRAPH ?g { ${pattern} } } LIMIT ${LIMIT}`;
const count = (pattern, v) => `SELECT ?g (COUNT(DISTINCT ?${v}) AS ?n) WHERE { GRAPH ?g { ${pattern} } } GROUP BY ?g LIMIT ${LIMIT}`;

/**
 * The home's twelve reads across every collection (measured on pgRDF 0.6.44, 151 graphs: each
 * ≤ 0.16 s). A title is its own read: OPTIONAL beside the ontology took 1.9 s. The three kinds of
 * field are three reads: one FILTER IN over them took 1.3 s; a field typed both the plain way and
 * an OWL way (DCAT 37, FOAF 60, ODRL 50) is read apart and taken off once. The rules' types come
 * back as rows (few), so a type both aimed at and carrying its own rules counts once.
 */
export const HOME_READS = [
  { key: "ontologies", what: "which collections describe themselves", query: `SELECT DISTINCT ?g ?o WHERE { GRAPH ?g { ?o a <${OWL}Ontology> } } LIMIT ${LIMIT}` },
  { key: "titles", what: "their titles", query: words(`${DCT}title`) },
  { key: "dcTitles", what: "their titles, older style", query: words(`${DC}title`) },
  { key: "labels", what: "their names", query: words(`${RDFS}label`) },
  { key: "types", what: "how many types each defines", query: count(`?c a ?k . FILTER(?k IN (<${OWL}Class>, <${RDFS}Class>))`, "c") },
  { key: "datatypeFields", what: "how many fields hold values", query: count(`?p a <${OWL}DatatypeProperty>`, "p") },
  { key: "linkFields", what: "how many fields link records", query: count(`?p a <${OWL}ObjectProperty>`, "p") },
  { key: "plainFields", what: "how many fields of the plain kind", query: count(`?p a <${RDF}Property>`, "p") },
  { key: "fieldsTypedTwice", what: "fields described both ways, counted once", query: count(`?p a <${RDF}Property> . ?p a ?k . FILTER(?k IN (<${OWL}DatatypeProperty>, <${OWL}ObjectProperty>))`, "p") },
  { key: "rules", what: "how many rules each holds", query: count(`?s a <${SH}NodeShape>`, "s") },
  { key: "ruleTypes", what: "which types the rules are aimed at", query: rows(`?s <${SH}targetClass> ?c`) },
  { key: "ruleTypesImplicit", what: "types that carry their own rules", query: rows(`?c a <${SH}NodeShape> . ?c a <${RDFS}Class>`) },
];
