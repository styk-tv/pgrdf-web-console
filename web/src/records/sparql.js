// The questions Records asks, as SPARQL. The evidence pane shows them as they are, so a reader can
// see where every sentence came from. Every read names its graph: without GRAPH, pgRDF reads the
// union of all graphs. Kept apart from the screens: the words here are RDF's, not the reader's.

const OWL = "http://www.w3.org/2002/07/owl#";
const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const RDFS = "http://www.w3.org/2000/01/rdf-schema#";
const SH = "http://www.w3.org/ns/shacl#";
const DCT = "http://purl.org/dc/terms/";
const DC = "http://purl.org/dc/elements/1.1/";

import { sparqlSafe } from "../lib/lib.js";
import { SCAFFOLDING, NAMES, DEFINITIONS } from "./terms.js";
import { isIdentifier } from "./collection.js";

const LIMIT = 5000;
// A type is named and not the vocabulary scaffolding (owl:Thing, rdfs:Class, …). isIRI costs about
// 0.4 s across every collection (the bare count is 0.06 s); it keeps the home's "N types" equal to
// the list on the collection's page, where unions of types are unnamed classes.
const TYPE = `?c a ?k . FILTER(?k IN (<${OWL}Class>, <${RDFS}Class>) && isIRI(?c) && ?c NOT IN (${SCAFFOLDING.map((t) => `<${t}>`).join(", ")}))`;
const words = (p) => `SELECT ?g ?o ?t (LANG(?t) AS ?lang) WHERE { GRAPH ?g { ?o a <${OWL}Ontology> . ?o <${p}> ?t } } LIMIT ${LIMIT}`;
const rows = (pattern) => `SELECT DISTINCT ?g ?c WHERE { GRAPH ?g { ${pattern} } } LIMIT ${LIMIT}`;
const count = (pattern, v) => `SELECT ?g (COUNT(DISTINCT ?${v}) AS ?n) WHERE { GRAPH ?g { ${pattern} } } GROUP BY ?g LIMIT ${LIMIT}`;

/**
 * The home's twelve reads across every collection (measured on pgRDF 0.6.44, 151 graphs: each
 * ≤ 0.16 s, the type count 0.45 s). A title is its own read: OPTIONAL beside the ontology took 1.9 s. The three kinds of
 * field are three reads: one FILTER IN over them took 1.3 s; a field typed both the plain way and
 * an OWL way (DCAT 37, FOAF 60, ODRL 50) is read apart and taken off once. The rules' types come
 * back as rows (few), so a type both aimed at and carrying its own rules counts once.
 */
export const HOME_READS = [
  { key: "ontologies", what: "which collections describe themselves", query: `SELECT DISTINCT ?g ?o WHERE { GRAPH ?g { ?o a <${OWL}Ontology> } } LIMIT ${LIMIT}` },
  { key: "titles", what: "their titles", query: words(`${DCT}title`) },
  { key: "dcTitles", what: "their titles, older style", query: words(`${DC}title`) },
  { key: "labels", what: "their names", query: words(`${RDFS}label`) },
  { key: "types", what: "how many types each defines", query: count(TYPE, "c") },
  { key: "datatypeFields", what: "how many fields hold values", query: count(`?p a <${OWL}DatatypeProperty>`, "p") },
  { key: "linkFields", what: "how many fields link records", query: count(`?p a <${OWL}ObjectProperty>`, "p") },
  { key: "plainFields", what: "how many fields of the plain kind", query: count(`?p a <${RDF}Property>`, "p") },
  { key: "fieldsTypedTwice", what: "fields described both ways, counted once", query: count(`?p a <${RDF}Property> . ?p a ?k . FILTER(?k IN (<${OWL}DatatypeProperty>, <${OWL}ObjectProperty>))`, "p") },
  { key: "rules", what: "how many rules each holds", query: count(`?s a <${SH}NodeShape>`, "s") },
  { key: "ruleTypes", what: "which types the rules are aimed at", query: rows(`?s <${SH}targetClass> ?c`) },
  { key: "ruleTypesImplicit", what: "types that carry their own rules", query: rows(`?c a <${SH}NodeShape> . ?c a <${RDFS}Class>`) },
];

/**
 * One collection's reads (measured on pgRDF 0.6.44: each 8–12 ms on PROV, DCAT and a 6M-fact data
 * collection), all at once; its words are read after them, for the types and fields found.
 */
export function collectionReads(iri) {
  if (!sparqlSafe(iri)) return [];
  const g = (pattern, vars) => `SELECT ${vars} WHERE { GRAPH <${iri}> { ${pattern} } } LIMIT ${LIMIT}`;
  return [
    { key: "types", what: "the types it defines", query: g(TYPE, "DISTINCT ?c") },
    { key: "props", what: "its fields and links", query: g(`?p a ?k . FILTER(?k IN (<${OWL}DatatypeProperty>, <${OWL}ObjectProperty>, <${RDF}Property>))`, "?p ?k") },
    { key: "domains", what: "which types each field is used on", query: g(`?p <${RDFS}domain> ?d`, "?p ?d") },
    { key: "unionDomains", what: "fields used on any of several types", query: g(`?p <${RDFS}domain> ?u . ?u <${OWL}unionOf> ?l . ?l <${RDF}rest>*/<${RDF}first> ?m`, "?p ?m") },
    { key: "ranges", what: "what each field holds or leads to", query: g(`?p <${RDFS}range> ?r`, "?p ?r") },
    { key: "ruleTypes", what: "which types its rules are aimed at", query: g(`?s <${SH}targetClass> ?c`, "DISTINCT ?c") },
    { key: "ruleTypesImplicit", what: "types that carry their own rules", query: g(`?c a <${SH}NodeShape> . ?c a <${RDFS}Class>`, "DISTINCT ?c") },
  ];
}

/** The names and definitions of `subjects` in the collection (asked after its other reads). */
export function wordsRead(iri, subjects) {
  if (!sparqlSafe(iri) || !subjects.length) return null;
  const these = subjects.filter(sparqlSafe).map((s) => `<${s}>`).join(", ");
  return {
    key: "words", what: "their names and definitions",
    query: `SELECT ?s ?p ?t (LANG(?t) AS ?lang) WHERE { GRAPH <${iri}> { ?s ?p ?t . FILTER(?p IN (${[...NAMES, ...DEFINITIONS].map((p) => `<${p}>`).join(", ")}) && ?s IN (${these})) } } LIMIT ${LIMIT}`,
  };
}

/**
 * One type's reads (measured on pgRDF 0.6.44, warm): where it is declared (27 ms) and which rules
 * aim at it, across every collection; then, in each collection that declares it, its kinds and the
 * fields declared on it or on a kind it is (each ≈10 ms; the first on PROV 100–280 ms). None when
 * either name could not be written into a read.
 */
export function typeReads(collection, type) {
  if (!sparqlSafe(collection) || !sparqlSafe(type)) return null;
  const T = `<${type}>`;
  const up = `${T} <${RDFS}subClassOf>* ?a`;
  return {
    declaredIn: { key: "declaredIn", what: "which collections define this type", query: `SELECT DISTINCT ?g WHERE { GRAPH ?g { ${T} a ?k . FILTER(?k IN (<${OWL}Class>, <${RDFS}Class>)) } } LIMIT 200` },
    rulesIn: { key: "rulesIn", what: "which collections hold rules for it", query: `SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s <${SH}targetClass> ${T} } } LIMIT 200` },
    rulesImplicit: { key: "rulesImplicit", what: "collections where the type carries its own rules", query: `SELECT DISTINCT ?g WHERE { GRAPH ?g { ${T} a <${SH}NodeShape> . ${T} a <${RDFS}Class> } } LIMIT 200` },
    elsewhere: { key: "elsewhere", what: "records of this type in other collections", query: `SELECT ?g (COUNT(?s) AS ?n) WHERE { GRAPH ?g { ?s a ${T} } } GROUP BY ?g ORDER BY DESC(?n) LIMIT 50` },
    perDeclarer(g) {
      if (!sparqlSafe(g)) return [];
      const q = (pattern, vars) => `SELECT ${vars} WHERE { GRAPH <${g}> { ${pattern} } } LIMIT ${LIMIT}`;
      return [
        { key: "edges", what: "the kinds it is", query: q(`${up} . ?a <${RDFS}subClassOf> ?d`, "DISTINCT (?a AS ?c) ?d") },
        { key: "domains", what: "fields declared on it or on a kind it is", query: q(`${up} . ?p <${RDFS}domain> ?a`, "DISTINCT ?p (?a AS ?d)") },
        { key: "unionDomains", what: "fields declared on several types, it among them", query: q(`${up} . ?p <${RDFS}domain> ?u . ?u <${OWL}unionOf> ?l . ?l <${RDF}rest>*/<${RDF}first> ?a`, "DISTINCT ?p (?a AS ?m)") },
        { key: "kinds", what: "what kind of field each is", query: q(`?p a ?k . FILTER(?k IN (<${OWL}DatatypeProperty>, <${OWL}ObjectProperty>, <${RDF}Property>, <${OWL}FunctionalProperty>))`, "?p ?k") },
        { key: "ranges", what: "what each field holds or leads to", query: q(`?p <${RDFS}range> ?r`, "?p ?r") },
        { key: "noDomain", what: "fields declared on no type", query: q(`?p a ?k . FILTER(?k IN (<${OWL}DatatypeProperty>, <${OWL}ObjectProperty>, <${RDF}Property>)) OPTIONAL { ?p <${RDFS}domain> ?d } FILTER(!BOUND(?d))`, "DISTINCT ?p") },
        { key: "children", what: "its more specific kinds", query: q(`?c <${RDFS}subClassOf> ${T}`, "DISTINCT ?c") },
      ];
    },
  };
}

/** The field profile's question (S1), for the evidence pane: the console asks it once per content and keeps it. */
export const fieldsQuery = (collection, type) => `POST /api/graphs/fields?iri=${collection}&class=${type}&top=60

SELECT ?p (COUNT(DISTINCT ?s) AS ?records) (COUNT(?o) AS ?values)
WHERE { GRAPH <${collection}> { ?s a <${type}> . ?s ?p ?o } } GROUP BY ?p ORDER BY DESC(?records)`;

/** At most this many words come back from a search; as many back means more may exist. */
export const SEARCH_LIMIT = 50;
const KINDS = [`${OWL}Class`, `${RDFS}Class`, `${OWL}DatatypeProperty`, `${OWL}ObjectProperty`, `${RDF}Property`];

/**
 * The search across every collection, three reads at once (measured on pgRDF 0.6.44, 151
 * collections): names equal to `text` (0.38 s, a whole scan), names holding it (0.10 s with hits,
 * 0.39 s with none), definitions holding it (15–45 ms with hits, 0.22 s with none). Names come
 * apart from definitions so that a word in many definitions does not crowd out the terms named
 * by it. Then, for the terms `found`, what kind of thing each is. `text` is searchText's answer.
 */
export function searchReads(text, found = []) {
  if (!text) return [];
  const among = (preds) => preds.map((p) => `<${p}>`).join(", ");
  const words = (key, what, preds, test) => ({
    key, what,
    query: `SELECT ?g ?s ?p ?t (LANG(?t) AS ?lang) WHERE { GRAPH ?g { ?s ?p ?t FILTER(?p IN (${among(preds)})) FILTER(${test}) } } LIMIT ${SEARCH_LIMIT}`,
  });
  const reads = [
    words("exact", "names that are exactly it, in every collection", NAMES, `LCASE(STR(?t)) = "${text}"`),
    words("names", "names that hold it, in every collection", NAMES, `CONTAINS(LCASE(STR(?t)), "${text}")`),
    words("definitions", "definitions that hold it, in every collection", DEFINITIONS, `CONTAINS(LCASE(STR(?t)), "${text}")`),
  ];
  const these = [...new Set(found)].filter((s) => isIdentifier(s) && sparqlSafe(s));
  if (!these.length) return reads;
  return [...reads, {
    key: "kinds", what: "what kind of thing each one found is",
    query: `SELECT DISTINCT ?g ?s ?k WHERE { GRAPH ?g { ?s a ?k FILTER(?k IN (${among(KINDS)})) FILTER(?s IN (${these.map((s) => `<${s}>`).join(", ")})) } } LIMIT 500`,
  }];
}
