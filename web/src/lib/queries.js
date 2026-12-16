// Ready-made SPARQL reads: each one scoped to one named graph, each one LIMITed.
//
// Every template was run once on a bench (pgRDF 0.6.44) through the query tool. The graph it
// ran on, its size in triples, and the elapsed time:
//   outbound, inbound, labels     FOAF vocabulary (631), node foaf:Person         2 ms each
//   instances, class-predicates   http://example.org/demo/data (16), foaf:Person  2 ms each
//   browse                        FOAF vocabulary (631)                           3 ms
//   classes, predicates           FOAF vocabulary (631)                           2 ms each
//   declared-classes              FOAF vocabulary (631)                           2 ms
//   declared-properties           FOAF vocabulary (631)                           4 ms
//   hierarchy                     FOAF vocabulary (631)                           2 ms
//   node-shapes                   a shapes graph (206)                            2 ms
//   imports                       an ontology with owl:imports (553)              1 ms
//   datatypes                     FOAF vocabulary (631)                           3 ms
//   languages                     W3C DCAT (1,695)                                7 ms
//   untyped                       a shapes graph (206)                            3 ms
//   count                         FOAF vocabulary (631)                           1 ms
// At scale: on a 118k-triple graph the heavy reads took 184 ms (predicates), 204 ms (classes)
// and 312 ms (untyped). On a 432k-triple ontology declared-classes took 304 ms and
// declared-properties 1 s: they read only declarations, but group every declared term.
//
// What the engine refuses, and how these templates avoid it:
// - GROUP BY over a computed term (DATATYPE(?o), LANG(?o)), even when BIND or a subquery
//   names it first: "GROUP BY variable ?datatype not bound in any BGP pattern". Datatypes and
//   language tags are therefore grouped by predicate, with GROUP_CONCAT(DISTINCT …).
// - BIND inside a UNION branch: "unsupported algebra inside UNION branch: BIND". Kinds are
//   matched with FILTER(?kind IN (…)) instead, which also runs as an indexed lookup.
// - FILTER NOT EXISTS: untyped subjects use OPTIONAL { … } FILTER(!BOUND(…)).
// - ORDER BY makes the engine sort every match before LIMIT applies, so node and class
//   reads leave it out: on a large graph they stop at the limit.
// Answers carry plain strings: an unbound OPTIONAL is null, a blank node is its bare label.

import { sparqlSafe } from './lib.js';

/** A query marked heavy reads the whole graph; above this many triples the UI should warn. */
export const HEAVY_ABOVE = 2_000_000;

const NS = {
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  rdfs: 'http://www.w3.org/2000/01/rdf-schema#',
  owl: 'http://www.w3.org/2002/07/owl#',
  sh: 'http://www.w3.org/ns/shacl#',
  skos: 'http://www.w3.org/2004/02/skos/core#',
  dcterms: 'http://purl.org/dc/terms/',
};

/** The query with the PREFIX lines it uses, one per line so the form can still be read. */
const withPrefixes = (names, body) => `${names.map((n) => `PREFIX ${n}: <${NS[n]}>\n`).join('')}${body}`;

/** The value of each slot, or null when any slot is missing or cannot be written in SPARQL. */
function filled(slots, args) {
  const out = {};
  for (const slot of slots) {
    const v = args?.[slot];
    if (!sparqlSafe(v)) return null;
    out[slot] = v;
  }
  return out;
}

/** A template: its SPARQL function answers null unless every slot holds a safe IRI. */
function template({ key, label, why, scope, heavy = false, limit, vars, body }) {
  const slots = scope === 'graph' ? ['graph'] : ['graph', scope];
  return {
    key, label, why, scope, slots, heavy, limit, vars,
    sparql(args) {
      const s = filled(slots, args);
      return s && body({ g: `GRAPH <${s.graph}>`, node: s.node, cls: s.class, limit });
    },
  };
}

// ── by graph ────────────────────────────────────────────────────────────────

const graphTemplates = [
  template({
    key: 'browse', label: 'Browse triples', why: 'The first triples of the graph, as stored.',
    scope: 'graph', limit: 100, vars: ['s', 'p', 'o'],
    body: ({ g, limit }) => `SELECT ?s ?p ?o WHERE { ${g} { ?s ?p ?o } } LIMIT ${limit}`,
  }),
  template({
    key: 'classes', label: 'Classes by instances', why: 'Every class in use, with how many subjects carry it.',
    scope: 'graph', heavy: true, limit: 200, vars: ['class', 'instances'],
    body: ({ g, limit }) =>
      `SELECT ?class (COUNT(?s) AS ?instances) WHERE { ${g} { ?s a ?class } } GROUP BY ?class ORDER BY DESC(?instances) LIMIT ${limit}`,
  }),
  template({
    key: 'predicates', label: 'Predicates by use', why: 'Every predicate, with the number of triples that use it.',
    scope: 'graph', heavy: true, limit: 200, vars: ['predicate', 'uses'],
    body: ({ g, limit }) =>
      `SELECT ?predicate (COUNT(*) AS ?uses) WHERE { ${g} { ?s ?predicate ?o } } GROUP BY ?predicate ORDER BY DESC(?uses) LIMIT ${limit}`,
  }),
  template({
    key: 'declared-classes', label: 'Classes declared', why: 'Terms declared owl:Class or rdfs:Class, with a label.',
    scope: 'graph', limit: 500, vars: ['class', 'declared_as', 'label'],
    body: ({ g, limit }) => withPrefixes(['rdfs', 'owl'],
      `SELECT ?class (GROUP_CONCAT(DISTINCT ?kind; separator=' ') AS ?declared_as) (SAMPLE(?l) AS ?label) WHERE { ${g} { ?class a ?kind FILTER(?kind IN (owl:Class, rdfs:Class)) OPTIONAL { ?class rdfs:label ?l } } } GROUP BY ?class ORDER BY ?class LIMIT ${limit}`),
  }),
  template({
    key: 'declared-properties', label: 'Properties declared', why: 'Object, datatype, annotation and RDF properties, with domain and range.',
    scope: 'graph', limit: 500, vars: ['property', 'declared_as', 'domain', 'range', 'label'],
    body: ({ g, limit }) => withPrefixes(['rdf', 'rdfs', 'owl'],
      `SELECT ?property (GROUP_CONCAT(DISTINCT ?kind; separator=' ') AS ?declared_as) (SAMPLE(?d) AS ?domain) (SAMPLE(?r) AS ?range) (SAMPLE(?l) AS ?label) WHERE { ${g} { ?property a ?kind FILTER(?kind IN (owl:ObjectProperty, owl:DatatypeProperty, owl:AnnotationProperty, rdf:Property)) OPTIONAL { ?property rdfs:domain ?d } OPTIONAL { ?property rdfs:range ?r } OPTIONAL { ?property rdfs:label ?l } } } GROUP BY ?property ORDER BY ?property LIMIT ${limit}`),
  }),
  template({
    key: 'hierarchy', label: 'Subclass links', why: 'Each rdfs:subClassOf statement: the class tree of the graph.',
    scope: 'graph', limit: 500, vars: ['class', 'parent'],
    body: ({ g, limit }) => withPrefixes(['rdfs'],
      `SELECT ?class ?parent WHERE { ${g} { ?class rdfs:subClassOf ?parent } } LIMIT ${limit}`),
  }),
  template({
    key: 'node-shapes', label: 'SHACL node shapes', why: 'Each sh:NodeShape, what it targets, and how many property shapes it holds.',
    scope: 'graph', limit: 500, vars: ['shape', 'target_kind', 'target', 'property_shapes'],
    body: ({ g, limit }) => withPrefixes(['sh'],
      `SELECT ?shape ?target_kind ?target (COUNT(DISTINCT ?ps) AS ?property_shapes) WHERE { ${g} { ?shape a sh:NodeShape OPTIONAL { ?shape ?target_kind ?target FILTER(?target_kind IN (sh:targetClass, sh:targetNode, sh:targetSubjectsOf, sh:targetObjectsOf)) } OPTIONAL { ?shape sh:property ?ps } } } GROUP BY ?shape ?target_kind ?target ORDER BY ?shape LIMIT ${limit}`),
  }),
  template({
    key: 'imports', label: 'owl:imports', why: 'The ontologies this graph says it imports.',
    scope: 'graph', limit: 200, vars: ['ontology', 'imports'],
    body: ({ g, limit }) => withPrefixes(['owl'],
      `SELECT ?ontology ?imports WHERE { ${g} { ?ontology owl:imports ?imports } } LIMIT ${limit}`),
  }),
  template({
    key: 'datatypes', label: 'Literal datatypes', why: 'For each predicate with literal values: the datatypes it holds and how often.',
    scope: 'graph', heavy: true, limit: 200, vars: ['predicate', 'datatypes', 'uses'],
    body: ({ g, limit }) =>
      `SELECT ?predicate (GROUP_CONCAT(DISTINCT STR(DATATYPE(?o)); separator=' ') AS ?datatypes) (COUNT(*) AS ?uses) WHERE { ${g} { ?s ?predicate ?o FILTER(isLiteral(?o)) } } GROUP BY ?predicate ORDER BY DESC(?uses) LIMIT ${limit}`,
  }),
  template({
    key: 'languages', label: 'Language tags', why: 'For each predicate with tagged text: the languages it holds and how often.',
    scope: 'graph', heavy: true, limit: 200, vars: ['predicate', 'languages', 'uses'],
    body: ({ g, limit }) =>
      `SELECT ?predicate (GROUP_CONCAT(DISTINCT LANG(?o); separator=' ') AS ?languages) (COUNT(*) AS ?uses) WHERE { ${g} { ?s ?predicate ?o FILTER(isLiteral(?o) && LANG(?o) != '') } } GROUP BY ?predicate ORDER BY DESC(?uses) LIMIT ${limit}`,
  }),
  template({
    key: 'untyped', label: 'Untyped subjects', why: 'Subjects with no rdf:type in this graph, with how many triples each has.',
    scope: 'graph', heavy: true, limit: 200, vars: ['subject', 'triples', 'a_predicate'],
    body: ({ g, limit }) =>
      `SELECT ?subject (COUNT(*) AS ?triples) (SAMPLE(?p) AS ?a_predicate) WHERE { ${g} { ?subject ?p ?o OPTIONAL { ?subject a ?type } } FILTER(!BOUND(?type)) } GROUP BY ?subject LIMIT ${limit}`,
  }),
  template({
    key: 'count', label: 'Count triples', why: 'Counted by the query, to set beside the stored count.',
    scope: 'graph', heavy: true, limit: 1, vars: ['triples'],
    body: ({ g }) => `SELECT (COUNT(*) AS ?triples) WHERE { ${g} { ?s ?p ?o } } LIMIT 1`,
  }),
];

// ── by class ────────────────────────────────────────────────────────────────

const classTemplates = [
  template({
    key: 'instances', label: 'Instances of the class', why: 'Subjects typed with the selected class, with a label when there is one.',
    scope: 'class', limit: 200, vars: ['instance', 'label'],
    body: ({ g, cls, limit }) => withPrefixes(['rdfs'],
      `SELECT ?instance ?label WHERE { ${g} { ?instance a <${cls}> OPTIONAL { ?instance rdfs:label ?label } } } LIMIT ${limit}`),
  }),
  template({
    key: 'class-predicates', label: 'What its instances say', why: 'The predicates used by instances of the class, by use.',
    scope: 'class', heavy: true, limit: 200, vars: ['predicate', 'uses', 'instances'],
    body: ({ g, cls, limit }) =>
      `SELECT ?predicate (COUNT(*) AS ?uses) (COUNT(DISTINCT ?s) AS ?instances) WHERE { ${g} { ?s a <${cls}> . ?s ?predicate ?o } } GROUP BY ?predicate ORDER BY DESC(?uses) LIMIT ${limit}`,
  }),
];

// ── by node ─────────────────────────────────────────────────────────────────

const nodeTemplates = [
  template({
    key: 'outbound', label: 'Outbound links', why: 'Every triple with the selected node as subject.',
    scope: 'node', limit: 200, vars: ['predicate', 'object'],
    body: ({ g, node, limit }) => `SELECT ?predicate ?object WHERE { ${g} { <${node}> ?predicate ?object } } LIMIT ${limit}`,
  }),
  template({
    key: 'inbound', label: 'Inbound links', why: 'Every triple that points at the selected node.',
    scope: 'node', limit: 200, vars: ['subject', 'predicate'],
    body: ({ g, node, limit }) => `SELECT ?subject ?predicate WHERE { ${g} { ?subject ?predicate <${node}> } } LIMIT ${limit}`,
  }),
  template({
    key: 'labels', label: 'Labels and notes', why: 'rdfs:label, skos labels, title, comment and definition of the selected node.',
    scope: 'node', limit: 100, vars: ['property', 'value', 'lang'],
    body: ({ g, node, limit }) => withPrefixes(['rdfs', 'skos', 'dcterms'],
      `SELECT ?property ?value (LANG(?value) AS ?lang) WHERE { ${g} { <${node}> ?property ?value FILTER(?property IN (rdfs:label, skos:prefLabel, skos:altLabel, dcterms:title, rdfs:comment, skos:definition)) } } LIMIT ${limit}`),
  }),
];

/** Every template, most specific first: node, then class, then graph. */
export const templates = [...nodeTemplates, ...classTemplates, ...graphTemplates];

/** The template with this key, or undefined. */
export const byKey = (key) => templates.find((t) => t.key === key);

/**
 * The templates that apply to what is selected, with their SPARQL written out, most specific
 * first; the UI binds the first four to keys 1–4. Each item has `sparql` as a string and
 * `description` (the same as `why`), like the workbench's quick queries. With `triples` (the
 * graph's size) a heavy query on a large graph carries a `warning`.
 */
export function forSelection({ graphIri, nodeIri, classIri, triples } = {}) {
  if (!sparqlSafe(graphIri)) return [];
  const args = { graph: graphIri, node: nodeIri, class: classIri };
  const large = Number(triples) > HEAVY_ABOVE;
  const out = [];
  for (const t of templates) {
    const sparql = t.sparql(args);
    if (!sparql) continue;
    const { key, label, why, scope, slots, heavy, limit, vars } = t;
    out.push({
      key, label, why, description: why, scope, slots, heavy, limit, vars, sparql,
      ...(heavy && large ? { warning: `reads all ${Number(triples).toLocaleString('en-US')} triples of the graph` } : {}),
    });
  }
  return out;
}
