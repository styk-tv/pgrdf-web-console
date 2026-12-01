// Display helpers with no DOM in them, so they can be tested on their own.

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 2 });
const full = new Intl.NumberFormat('en-US');

/** 1204880 → "1.2M". For the list, where the width is fixed. */
export const compactCount = (n) => (Number(n) < 1000 ? String(Number(n)) : compact.format(Number(n)));
/** 1204880 → "1,204,880". For the pane, where the number is the point. */
export const fullCount = (n) => full.format(Number(n));

/** Cuts a long name in the middle, since both ends of an IRI tell graphs apart. */
export function shortenMiddle(text, max) {
  if (text.length <= max) return text;
  const head = Math.ceil((max - 1) * 0.6);
  return `${text.slice(0, head)}…${text.slice(text.length - (max - 1 - head))}`;
}

const PREFIXES = [
  ['rdf', 'http://www.w3.org/1999/02/22-rdf-syntax-ns#'],
  ['rdfs', 'http://www.w3.org/2000/01/rdf-schema#'],
  ['owl', 'http://www.w3.org/2002/07/owl#'],
  ['xsd', 'http://www.w3.org/2001/XMLSchema#'],
  ['sh', 'http://www.w3.org/ns/shacl#'],
  ['skos', 'http://www.w3.org/2004/02/skos/core#'],
  ['prov', 'http://www.w3.org/ns/prov#'],
  ['dcterms', 'http://purl.org/dc/terms/'],
  ['dc', 'http://purl.org/dc/elements/1.1/'],
  ['foaf', 'http://xmlns.com/foaf/0.1/'],
  ['schema', 'http://schema.org/'],
];

/** A term in a well-known namespace, written with its usual prefix. Anything else as it is. */
export function abbreviate(term) {
  for (const [prefix, ns] of PREFIXES)
    if (term.startsWith(ns) && term.length > ns.length) return `${prefix}:${term.slice(ns.length)}`;
  return term;
}

/** Every word of the filter must appear somewhere in the name. Case is ignored. */
export function matches(name, filter) {
  const hay = name.toLowerCase();
  return filter.toLowerCase().split(/\s+/).filter(Boolean).every((word) => hay.includes(word));
}

/**
 * The four lifecycle steps of a graph, from a list row alone: no request is needed to draw it.
 * `mark` is 'done', 'half' or 'open'.
 */
export function lifecycleRail(row) {
  const tracked = row.state !== 'untracked' && row.state !== 'read-only';
  const untrackedNote = row.state === 'read-only' ? 'not tracked on a read-only door' : 'not recorded by this door';
  const validated = row.state === 'validated' || row.state === 'locked';
  return [
    { step: 'import', mark: row.asserted > 0 || tracked ? 'done' : 'open', ...(tracked || row.asserted > 0 ? {} : { note: 'empty' }) },
    { step: 'materialize', mark: row.materialization === 'current' ? 'done' : row.materialization === 'stale' ? 'half' : 'open',
      note: row.materialization },
    { step: 'validate', mark: validated ? 'done' : 'open', ...(tracked ? {} : { note: untrackedNote }) },
    { step: 'lock', mark: row.locked ? 'done' : 'open' },
  ];
}

/**
 * Work that should start only once the selection has stopped moving. Each call replaces
 * the one before it, so walking the list with a key held down starts nothing.
 */
export function untilSelectionRests(ms) {
  let timer = null;
  const rest = (work) => {
    clearTimeout(timer);
    timer = setTimeout(work, ms);
  };
  rest.cancel = () => clearTimeout(timer);
  return rest;
}

// ── helpers for the workbench ───────────────────────────────────────────────

/** What SPARQL allows between < and >. A graph named outside it cannot be put in a query. */
export const sparqlSafe = (iri) => typeof iri === 'string' && /^[^\x00-\x20<>"{}|^`\\]+$/.test(iri);

const looksLikeIri = (v) => typeof v === 'string' && /^(https?:\/\/|urn:)/.test(v);

/** 'select' (which also carries ASK), 'construct' or 'describe': the form the query tool is told. */
export function queryForm(text) {
  const body = text.replace(/^\s*(#[^\n]*\n|\s*(PREFIX|BASE)\b[^\n]*\n)*/i, '');
  const word = /^\s*([A-Za-z]+)/.exec(body)?.[1].toLowerCase();
  return word === 'construct' || word === 'describe' ? word : 'select';
}

/**
 * Query bindings as the results table wants them: named columns and rows of cells.
 * `variables` is the order the query named its columns in, when that is known.
 */
export function resultTable(bindings, variables) {
  const present = [...new Set(bindings.flatMap((b) => Object.keys(b)))].sort();
  // The query's own order, for the variables the answer carries. An empty answer cannot
  // say which those are, so it keeps every variable the query named.
  const names = !variables?.length ? present
    : bindings.length ? [...variables.filter((v) => present.includes(v)), ...present.filter((v) => !variables.includes(v))]
    : variables;
  // A CONSTRUCT answer is always subject, predicate, object.
  const spo = ['subject', 'predicate', 'object'];
  const order = names.length === 3 && spo.every((n) => names.includes(n)) ? spo : names;
  const cell = (v) => (v && typeof v === 'object' ? v.value ?? '' : v ?? '');
  const isIri = (v) => (v && typeof v === 'object' ? v.type === 'iri' : looksLikeIri(v));
  const cols = order.map((v) => {
    const values = bindings.map((b) => b[v]).filter((x) => x !== undefined && x !== null);
    return { v, label: v, type: values.length && values.every(isIri) ? 'iri' : 'literal' };
  });
  return { cols, rows: bindings.map((b) => order.map((v) => String(cell(b[v])))) };
}

/** The same quick queries for every graph, scoped to it. None for a name SPARQL cannot hold. */
export function quickQueries(iri) {
  if (!sparqlSafe(iri)) return [];
  const g = `GRAPH <${iri}>`;
  return [
    { key: 'browse', label: 'Browse triples', description: 'The first 25 triples of this graph.',
      sparql: `SELECT ?s ?p ?o WHERE { ${g} { ?s ?p ?o } } LIMIT 25` },
    { key: 'classes', label: 'Classes by instances', description: 'Every class with the number of its instances.',
      sparql: `SELECT ?class (COUNT(?s) AS ?instances) WHERE { ${g} { ?s a ?class } } GROUP BY ?class ORDER BY DESC(?instances) LIMIT 25` },
    { key: 'predicates', label: 'Predicates by use', description: 'Every predicate with the number of triples that use it. Slow on a large graph.',
      sparql: `SELECT ?predicate (COUNT(*) AS ?uses) WHERE { ${g} { ?s ?predicate ?o } } GROUP BY ?predicate ORDER BY DESC(?uses) LIMIT 25` },
    { key: 'count', label: 'Count triples', description: 'Counted by the query, to set beside the stored count.',
      sparql: `SELECT (COUNT(*) AS ?triples) WHERE { ${g} { ?s ?p ?o } }` },
  ];
}

const LIFECYCLE = ['locked', 'validated', 'materialized', 'ingested', 'untracked', 'read-only'];

/** Sidebar sections: graphs by where they stand in the lifecycle, furthest first. Empty sections are left out. */
export function groupGraphs(rows) {
  const key = (g) => (g.locked ? 'locked' : g.state);
  const keys = [...LIFECYCLE, ...new Set(rows.map(key).filter((k) => !LIFECYCLE.includes(k)))];
  return keys
    .map((k) => ({ key: k, title: k[0].toUpperCase() + k.slice(1), graphs: rows.filter((g) => key(g) === k) }))
    .filter((group) => group.graphs.length > 0);
}

/** One line for a status field. A refusal and a fault never read alike. */
export function outcomeLine(o) {
  if (o.outcome === 'refusal') {
    const what = [o.policy ?? o.class, o.sqlstate && `SQLSTATE ${o.sqlstate}`].filter(Boolean).join(' · ');
    return `REFUSED · ${what}: ${o.message}${o.cure ? ` (cure: ${o.cure})` : ''}`;
  }
  return `FAULT · no verdict was reached${o.sqlstate ? ` · SQLSTATE ${o.sqlstate}` : ''}: ${o.message}`;
}
