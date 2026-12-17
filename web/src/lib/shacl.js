// SHACL constraint layers: read the shapes of one graph, group their constraints by kind,
// and flatten a validation report into results that point at their focus nodes.
//
// The engine answers with plain strings: a literal is its lexical form (its DATATYPE is
// asked for alongside), a blank node is its bare label with no "_:". The validation report
// writes blank nodes as "_:label"; the prefix is dropped here so the two read alike.
// isBlank() cannot be projected, so a term with no datatype and no IRI scheme is taken to be
// a blank node.
//
// Read on a bench from a shapes graph of 206 triples: statements
// 7 ms, types 2 ms, lists 6 ms; on shapes graphs of 1,388 and 256 triples: statements 17 ms,
// lists 46 ms. No path was truncated.
// RDF lists (sh:in, sh:or, sequence paths, …) are read cell by cell with rdf:rest*, so their
// order survives; a list whose chain does not reach rdf:nil is marked incomplete.

import { abbreviate, sparqlSafe } from './lib.js';

const SH = 'http://www.w3.org/ns/shacl#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const NIL = `${RDF}nil`;
const XSD = 'http://www.w3.org/2001/XMLSchema#';

/** The layers, in the order the viewer shows them, with the SHACL parameters each holds. */
export const LAYERS = [
  { key: 'targets', label: 'Targets', components: ['targetClass', 'targetNode', 'targetSubjectsOf', 'targetObjectsOf'] },
  { key: 'cardinality', label: 'Cardinality', components: ['minCount', 'maxCount', 'qualifiedMinCount', 'qualifiedMaxCount'] },
  { key: 'valueType', label: 'Value type', components: ['datatype', 'class', 'nodeKind'] },
  { key: 'range', label: 'Value range & string', components: ['minInclusive', 'maxInclusive', 'minExclusive', 'maxExclusive',
    'minLength', 'maxLength', 'pattern', 'flags', 'languageIn', 'uniqueLang'] },
  { key: 'logic', label: 'Enumerations & logic', components: ['in', 'hasValue', 'and', 'or', 'not', 'xone', 'node',
    'qualifiedValueShape', 'qualifiedValueShapesDisjoint', 'closed', 'ignoredProperties'] },
  { key: 'other', label: 'Property pairs & SPARQL', components: ['equals', 'disjoint', 'lessThan', 'lessThanOrEquals', 'sparql'] },
  { key: 'results', label: 'Results', components: [] },
];

const CONSTRAINTS = LAYERS.slice(1, -1).flatMap((l) => l.components);
const TARGETS = LAYERS[0].components;
const META = ['property', 'path', 'severity', 'message', 'name', 'description', 'deactivated', 'order', 'group', 'defaultValue', 'select'];
const PATHS = ['inversePath', 'alternativePath', 'zeroOrMorePath', 'oneOrMorePath', 'zeroOrOnePath'];
const LIST_PARAMS = ['in', 'languageIn', 'ignoredProperties'];
const SHAPE_PARAMS = ['node', 'not', 'qualifiedValueShape'];
const SHAPE_LIST_PARAMS = ['and', 'or', 'xone'];
const NUMBER_PARAMS = ['minCount', 'maxCount', 'qualifiedMinCount', 'qualifiedMaxCount', 'minLength', 'maxLength'];
const BOOLEAN_PARAMS = ['closed', 'uniqueLang', 'qualifiedValueShapesDisjoint', 'deactivated'];

/** The layer a constraint parameter (or a result's component) belongs to. */
export const layerOf = (component) => LAYERS.find((l) => l.components.includes(component))?.key ?? 'other';

/** Severities, most serious first. */
export const SEVERITIES = ['Violation', 'Warning', 'Info'];

// ── the reads ───────────────────────────────────────────────────────────────

/**
 * The SELECTs that read every shape of a shapes graph. Run each with `limit_rows: limit`
 * and hand the answers to layersFrom, in any order. None for a name SPARQL cannot hold.
 */
export function shapeQueries(graphIri) {
  if (!sparqlSafe(graphIri)) return [];
  const g = `GRAPH <${graphIri}>`;
  const prefixes = `PREFIX rdf: <${RDF}>\nPREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>\nPREFIX owl: <http://www.w3.org/2002/07/owl#>\nPREFIX sh: <${SH}>\n`;
  const preds = [...TARGETS, ...CONSTRAINTS, ...META, ...PATHS, 'sparql'].filter((p, i, all) => all.indexOf(p) === i);
  // Lists hang off these parameters; rdf:first catches a list inside a list (a sequence path
  // inside an alternative path).
  const listOwners = [...LIST_PARAMS, ...SHAPE_LIST_PARAMS, 'path', 'alternativePath'].map((p) => `sh:${p}`).concat('rdf:first');
  return [
    { key: 'statements', label: 'shape statements', limit: 5000,
      sparql: `${prefixes}SELECT ?s ?p ?o (DATATYPE(?o) AS ?dt) WHERE { ${g} { ?s ?p ?o FILTER(?p IN (${preds.map((p) => `sh:${p}`).join(', ')})) } } LIMIT 5000` },
    { key: 'types', label: 'shape types', limit: 2000,
      sparql: `${prefixes}SELECT ?shape ?type ?class WHERE { ${g} { ?shape a ?type FILTER(?type IN (sh:NodeShape, sh:PropertyShape)) OPTIONAL { ?shape a ?class FILTER(?class IN (rdfs:Class, owl:Class)) } } } LIMIT 2000` },
    { key: 'lists', label: 'list cells', limit: 2000,
      sparql: `${prefixes}SELECT ?head ?cell ?first ?rest (DATATYPE(?first) AS ?dt) WHERE { ${g} { ?owner ?lp ?head FILTER(?lp IN (${listOwners.join(', ')})) ?head rdf:rest* ?cell . ?cell rdf:first ?first . ?cell rdf:rest ?rest } } LIMIT 2000` },
  ];
}

// ── terms ───────────────────────────────────────────────────────────────────

const hasScheme = (v) => /^[A-Za-z][A-Za-z0-9+.-]*:/.test(v);
const bare = (v) => (typeof v === 'string' && v.startsWith('_:') ? v.slice(2) : v);
const local = (iri) => (typeof iri === 'string' && iri.startsWith(SH) ? iri.slice(SH.length) : iri);
const isBlankTerm = (t) => !t.dt && !hasScheme(t.v);

/** A term for one line of text: prefixed when the namespace is known, a literal in quotes. */
function termText(t) {
  if (t.dt) {
    if (t.dt === `${XSD}string` || t.dt === `${RDF}langString`) return JSON.stringify(t.v);
    return [`${XSD}integer`, `${XSD}decimal`, `${XSD}double`, `${XSD}boolean`].includes(t.dt) ? t.v : `"${t.v}"^^${abbreviate(t.dt)}`;
  }
  if (!hasScheme(t.v)) return `_:${t.v}`;
  const short = abbreviate(t.v);
  return short === t.v ? `<${t.v}>` : short;
}

const rowsOf = (x) => (Array.isArray(x) ? x : Array.isArray(x?.rows) ? x.rows : Array.isArray(x?.data?.rows) ? x.data.rows : []);
const cappedOf = (x) => !Array.isArray(x) && !!(x?.capped ?? x?.data?.capped);

// ── layers ──────────────────────────────────────────────────────────────────

/**
 * Shapes and layers from the answers to shapeQueries (row arrays, or the query tool's data
 * or envelope, in any order). Answers:
 * `{ shapes: [{ iri, kind, anonymous, name, message, deactivated, targets, severity, path?,
 *    predicate?, constraints, properties: [{ iri, path, predicate, name, message, severity,
 *    deactivated, constraints }] }],
 *   layers: { targets, cardinality, valueType, range, logic, other: [{ shape, property, path,
 *    component, value, text, severity }] },
 *   capped, incompleteLists }`.
 */
export function layersFrom(...answers) {
  const stmts = new Map(); // subject → parameter → [{ v, dt }]
  const typed = new Map(); // shape → { node, property, cls }
  const cells = new Map(); // list cell → { first: { v, dt }, rest }
  for (const answer of answers) {
    for (const r of rowsOf(answer)) {
      if (r && 's' in r && 'p' in r && 'o' in r) {
        const p = local(r.p);
        if (p === r.p || r.o == null) continue;
        const bySubject = stmts.get(r.s) ?? new Map();
        stmts.set(r.s, bySubject);
        bySubject.set(p, [...(bySubject.get(p) ?? []), { v: r.o, dt: r.dt ?? undefined }]);
      } else if (r && 'shape' in r && 'type' in r) {
        const t = typed.get(r.shape) ?? { node: false, property: false, cls: false };
        if (r.type === `${SH}NodeShape`) t.node = true;
        if (r.type === `${SH}PropertyShape`) t.property = true;
        if (r.class) t.cls = true;
        typed.set(r.shape, t);
      } else if (r && 'cell' in r && 'first' in r) {
        cells.set(r.cell, { first: { v: r.first, dt: r.dt ?? undefined }, rest: r.rest });
      }
    }
  }
  const capped = answers.some(cappedOf);
  const incompleteLists = new Set();

  const values = (id, p) => stmts.get(id)?.get(p) ?? [];
  const one = (id, p) => values(id, p)[0];

  function listItems(head) {
    const items = [];
    const seen = new Set();
    let at = head;
    while (at !== NIL) {
      const cell = cells.get(at);
      if (!cell || seen.has(at)) { incompleteLists.add(head); break; }
      seen.add(at);
      items.push(cell.first);
      at = cell.rest;
    }
    return items;
  }

  // A path as SPARQL writes it: ^p, p/q, (p|q), p*, p+, p?.
  function pathSyntax(t, depth = 0) {
    if (!isBlankTerm(t)) return termText(t);
    if (depth > 8) return '…';
    // Brackets only around a sequence or a choice; a slash inside <…> is part of an IRI.
    const wrap = (s) => {
      const outside = s.replace(/<[^>]*>/g, '');
      return /[/|]/.test(outside) && !/^\(.*\)$/.test(outside) ? `(${s})` : s;
    };
    const inner = (x) => pathSyntax(x, depth + 1);
    const inv = one(t.v, 'inversePath');
    if (inv) return `^${wrap(inner(inv))}`;
    const alt = one(t.v, 'alternativePath');
    if (alt) return `(${listItems(alt.v).map(inner).join('|')})`;
    for (const [p, mark] of [['zeroOrMorePath', '*'], ['oneOrMorePath', '+'], ['zeroOrOnePath', '?']]) {
      const x = one(t.v, p);
      if (x) return `${wrap(inner(x))}${mark}`;
    }
    if (cells.has(t.v)) return listItems(t.v).map(inner).join('/');
    return `_:${t.v}`;
  }
  // The path: one predicate IRI as it is, anything longer in SPARQL syntax. `predicate` is
  // the IRI the path walks when it is one predicate or the inverse of one, so a stage can
  // find the edge it constrains.
  function pathOf(t) {
    if (!t) return { text: null, predicate: null };
    if (!isBlankTerm(t)) return { text: t.v, predicate: t.v };
    const inv = one(t.v, 'inversePath');
    return { text: pathSyntax(t), predicate: inv && !isBlankTerm(inv) ? inv.v : null, ...(inv ? { inverse: true } : {}) };
  }

  const severityOf = (id) => normalSeverity(one(id, 'severity')?.v);
  const flag = (id, p) => one(id, p)?.v === 'true';
  const text = (id, p) => one(id, p)?.v ?? null;

  // A shape referred to from a constraint: its path, constraints and property shapes.
  function nested(id, depth) {
    const path = one(id, 'path');
    const out = { shape: id };
    if (path) out.path = pathOf(path).text;
    out.constraints = depth > 4 ? [] : constraintsOf(id, depth + 1);
    const props = depth > 4 ? [] : values(id, 'property').map((p) => nested(p.v, depth + 1));
    if (props.length) out.properties = props;
    return out;
  }
  const nestedText = (n) => {
    const path = one(n.shape, 'path');
    const parts = [...(path ? [`path ${pathSyntax(path)}`] : []), ...n.constraints.map((c) => `${c.component} ${c.text}`),
      ...(n.properties ?? []).map((p) => `property ${nestedText(p)}`)];
    return parts.length ? `[${parts.join(' · ')}]` : termText({ v: n.shape });
  };

  function constraintsOf(id, depth = 0) {
    const out = [];
    for (const component of CONSTRAINTS) {
      for (const t of values(id, component)) {
        let value;
        let shown;
        if (LIST_PARAMS.includes(component)) {
          const items = listItems(t.v);
          value = items.map((i) => i.v);
          shown = `(${items.map(termText).join(' ')})`;
        } else if (SHAPE_LIST_PARAMS.includes(component)) {
          const items = listItems(t.v).map((i) => nested(i.v, depth));
          value = items;
          shown = items.map(nestedText).join(component === 'and' ? ' & ' : ' | ');
        } else if (SHAPE_PARAMS.includes(component)) {
          value = nested(t.v, depth);
          shown = isBlankTerm(t) ? nestedText(value) : termText(t);
        } else if (component === 'sparql') {
          value = text(t.v, 'select');
          shown = text(t.v, 'message') ?? 'SPARQL constraint';
        } else if (NUMBER_PARAMS.includes(component) && /^-?\d+$/.test(t.v)) {
          value = Number(t.v);
          shown = t.v;
        } else if (BOOLEAN_PARAMS.includes(component)) {
          value = t.v === 'true';
          shown = String(value);
        } else {
          value = t.v;
          shown = termText(t);
        }
        out.push({ component, value, text: shown });
      }
    }
    return out;
  }

  const TARGET_KIND = { targetClass: 'class', targetNode: 'node', targetSubjectsOf: 'subjectsOf', targetObjectsOf: 'objectsOf' };
  const targetsOf = (id) => [
    ...TARGETS.flatMap((p) => values(id, p).map((t) => ({ kind: TARGET_KIND[p], value: t.v }))),
    ...(typed.get(id)?.cls ? [{ kind: 'class', value: id, implicit: true }] : []),
  ];

  // Which subjects are shapes in their own right, and which only live inside another.
  const propertyRefs = new Set();
  const shapeRefs = new Set();
  for (const [, params] of stmts) {
    for (const t of params.get('property') ?? []) propertyRefs.add(t.v);
    for (const p of SHAPE_PARAMS) for (const t of params.get(p) ?? []) shapeRefs.add(t.v);
    for (const p of SHAPE_LIST_PARAMS) for (const t of params.get(p) ?? []) for (const i of listItems(t.v)) shapeRefs.add(i.v);
  }
  const ids = new Set([...stmts.keys(), ...typed.keys()]);
  const topLevel = [...ids].filter((id) => {
    const t = typed.get(id) ?? {};
    const named = hasScheme(id);
    if (targetsOf(id).length || t.node) return true;
    if (propertyRefs.has(id)) return false;
    if (t.property) return true;
    if (shapeRefs.has(id)) return named;
    return named && (values(id, 'property').length > 0 || CONSTRAINTS.some((c) => values(id, c).length > 0));
  });

  const propertyShape = (id) => {
    const path = pathOf(one(id, 'path'));
    return {
      iri: id, path: path.text, predicate: path.predicate, ...(path.inverse ? { inverse: true } : {}),
      name: text(id, 'name'), message: text(id, 'message'), severity: severityOf(id),
      deactivated: flag(id, 'deactivated'), order: one(id, 'order') ? Number(one(id, 'order').v) : null,
      constraints: constraintsOf(id),
    };
  };
  // sh:order first (shapes without one last), then by path.
  const rank = (p) => (p.order === null || Number.isNaN(p.order) ? Number.MAX_SAFE_INTEGER : p.order);
  const byOrderThenPath = (a, b) => rank(a) - rank(b) || String(a.path).localeCompare(String(b.path));

  const shapes = topLevel
    .map((id) => {
      const isProperty = values(id, 'path').length > 0;
      const shape = {
        iri: id, kind: isProperty ? 'property' : 'node', anonymous: !hasScheme(id),
        name: text(id, 'name'), message: text(id, 'message'), deactivated: flag(id, 'deactivated'),
        targets: targetsOf(id), severity: severityOf(id),
        constraints: constraintsOf(id),
        properties: values(id, 'property').map((p) => propertyShape(p.v)).sort(byOrderThenPath),
      };
      if (isProperty) {
        const path = pathOf(one(id, 'path'));
        Object.assign(shape, { path: path.text, predicate: path.predicate });
      }
      return shape;
    })
    .sort((a, b) => Number(a.anonymous) - Number(b.anonymous) || a.iri.localeCompare(b.iri));

  const layers = Object.fromEntries(LAYERS.filter((l) => l.key !== 'results').map((l) => [l.key, []]));
  for (const s of shapes) {
    for (const t of s.targets) {
      const component = Object.keys(TARGET_KIND).find((k) => TARGET_KIND[k] === t.kind);
      layers.targets.push({ shape: s.iri, property: null, path: null, component, value: t.value,
        text: termText({ v: t.value }), severity: s.severity, ...(t.implicit ? { implicit: true } : {}) });
    }
    const add = (owner, c) => layers[layerOf(c.component)].push({ shape: s.iri, ...owner, ...c });
    for (const c of s.constraints) add({ property: s.kind === 'property' ? s.iri : null, path: s.path ?? null, severity: s.severity }, c);
    for (const p of s.properties) for (const c of p.constraints) add({ property: p.iri, path: p.path, severity: p.severity }, c);
  }
  return { shapes, layers, capped, incompleteLists: [...incompleteLists] };
}

// ── results ─────────────────────────────────────────────────────────────────

function normalSeverity(v) {
  if (v == null || v === '') return 'Violation';
  const name = String(v).replace(/^sh:/, '').replace(SH, '');
  return SEVERITIES.includes(name) ? name : String(v);
}

/** sh:MinCountConstraintComponent → minCount, the parameter the layers are keyed by. */
function componentName(v) {
  if (!v) return null;
  const name = String(v).replace(/^sh:/, '').replace(SH, '').replace(/ConstraintComponent$/, '');
  if (name === 'SPARQL') return 'sparql';
  return name ? name[0].toLowerCase() + name.slice(1) : null;
}

const pick = (r, ...keys) => {
  for (const k of keys) if (r[k] !== undefined && r[k] !== null) return r[k];
  return null;
};

/**
 * The validation results as a flat list, most serious first:
 * `{ focus, path, value, severity, message, component, componentIri, layer, shape }`.
 * Takes the validate tool's answer (envelope or data), the engine's report itself, or the
 * admit tool's validate stage. Blank nodes come out as bare labels, like the shape reads.
 */
export function resultsFrom(answer) {
  let d = answer;
  if (d && typeof d === 'object' && 'outcome' in d) {
    if (d.outcome !== 'result') return [];
    d = d.data;
  }
  let list = [d?.report?.results, d?.results, d?.violations, d?.stages?.validate?.violations, d?.report?.violations]
    .find((x) => x !== undefined && x !== null);
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = []; }
  }
  if (!Array.isArray(list)) return [];
  const rank = (s) => (SEVERITIES.includes(s) ? SEVERITIES.indexOf(s) : SEVERITIES.length);
  return list
    .filter((r) => r && typeof r === 'object')
    .map((r) => {
      const iri = pick(r, 'sourceConstraintComponent', 'constraint_component', 'component');
      const component = componentName(iri);
      const message = pick(r, 'resultMessage', 'message');
      return {
        focus: bare(pick(r, 'focusNode', 'focus_node', 'focus')),
        path: bare(pick(r, 'resultPath', 'result_path', 'path')),
        value: bare(pick(r, 'value')),
        severity: normalSeverity(pick(r, 'resultSeverity', 'severity')),
        message: Array.isArray(message) ? message.join('; ') : message,
        component,
        componentIri: iri ? String(iri).replace(/^sh:/, SH) : null,
        layer: component ? layerOf(component) : null,
        shape: bare(pick(r, 'sourceShape', 'source_shape', 'shape')),
      };
    })
    .sort((a, b) => rank(a.severity) - rank(b.severity) || String(a.focus).localeCompare(String(b.focus)));
}

// ── badges ──────────────────────────────────────────────────────────────────

/** The constraint layers a class box counts on its badge, each with the letter it shows. */
export const BADGE_LAYERS = [
  { key: 'cardinality', letter: 'C' },
  { key: 'valueType', letter: 'T' },
  { key: 'range', letter: 'R' },
  { key: 'logic', letter: 'L' },
  { key: 'other', letter: 'P' },
];

/** What a shape's targets name directly: its classes (sh:targetClass) and nodes (sh:targetNode). */
export const namedTargets = (shape) => (shape.targets || []).filter((t) => t.kind === 'class' || t.kind === 'node').map((t) => t.value);

/**
 * For every class or node the shapes target: how many constraints each layer holds over it,
 * from layersFrom's answer. Map IRI → { cardinality?: n, valueType?: n, … }.
 */
export function badgesFrom({ shapes = [], layers = {} } = {}) {
  const classesOf = new Map(shapes.map((s) => [s.iri, namedTargets(s)]));
  const out = new Map();
  for (const { key } of BADGE_LAYERS) {
    for (const e of layers[key] || []) {
      for (const c of classesOf.get(e.shape) || []) {
        const counts = out.get(c) ?? {};
        counts[key] = (counts[key] || 0) + 1;
        out.set(c, counts);
      }
    }
  }
  // A targeted class with no constraints still gets a badge: targeted, nothing more.
  for (const cs of classesOf.values()) for (const c of cs) if (!out.has(c)) out.set(c, {});
  return out;
}

/**
 * The links the shapes constrain: for each class or node a shape targets, each predicate one
 * of its property shapes walks forward (an inverse or longer path is left out), with the
 * constraints as lines. Map "targetIRI predicateIRI" → ["minCount 1", "datatype xsd:string", …].
 */
export function constrainedLinks({ shapes = [] } = {}) {
  const out = new Map();
  for (const s of shapes) {
    if (s.deactivated) continue;
    const classes = namedTargets(s);
    for (const p of s.properties || []) {
      if (!p.predicate || p.inverse || p.deactivated) continue;
      const lines = (p.constraints || []).map((c) => `${c.component} ${c.text}`.trim());
      for (const c of classes) {
        const k = `${c} ${p.predicate}`;
        out.set(k, [...(out.get(k) || []), ...lines]);
      }
    }
  }
  return out;
}

/** A badge as the stage draws it ("C3 T2 R1", or "target" alone) and its tooltip line. */
export function badgeText(counts) {
  const parts = BADGE_LAYERS.filter((l) => counts?.[l.key]).map((l) => `${l.letter}${counts[l.key]}`);
  const title = BADGE_LAYERS.filter((l) => counts?.[l.key])
    .map((l) => `${LAYERS.find((x) => x.key === l.key).label}: ${counts[l.key]}`).join('\n');
  return { text: parts.length ? parts.join(' ') : 'target', title: title || 'targeted by a shape, with no constraints' };
}

// ── where they apply ────────────────────────────────────────────────────────

/**
 * Where a shapes graph's shapes would judge something: the graphs holding instances of the
 * classes they target, or the nodes they target by name as subjects. One SELECT each (null
 * when there is none), each row `?g ?n`; at most 60 targets of a kind.
 */
export function applyQueries({ shapes = [] } = {}) {
  const of = (kind) => [...new Set(shapes.filter((s) => !s.deactivated).flatMap((s) => (s.targets || []).filter((t) => t.kind === kind).map((t) => t.value)))]
    .filter((v) => sparqlSafe(v) && hasScheme(v)).slice(0, 60);
  const classes = of('class');
  const nodes = of('node');
  // No FILTER on ?g: the engine cannot translate one on a graph variable (0.6.44); appliesFrom leaves the shapes graph out.
  // FILTER IN on the term, not VALUES: VALUES joins as "v IS NULL OR v = id" and scans every
  // quad in the store (12 named nodes: 10.5 s), IN keeps to the index (22 ms, the same answer).
  const list = (xs) => xs.map((x) => `<${x}>`).join(', ');
  const q = (pattern) => `SELECT ?g (COUNT(DISTINCT ?s) AS ?n) WHERE { GRAPH ?g { ${pattern} } } GROUP BY ?g ORDER BY DESC(?n) LIMIT 31`;
  return {
    classes: classes.length ? q(`?s a ?c FILTER(?c IN (${list(classes)}))`) : null,
    nodes: nodes.length ? q(`?s ?p ?o FILTER(?s IN (${list(nodes)}))`) : null,
  };
}

/** The answers of applyQueries, merged: [{ g, classes, nodes }] by how much each graph holds; `skip` (the shapes graph) left out. */
export function appliesFrom(classAnswer, nodeAnswer, skip = null) {
  const by = new Map();
  const add = (answer, key) => {
    for (const r of rowsOf(answer)) {
      const g = r.g ?? r[0];
      const n = Number(r.n ?? r[1]) || 0;
      if (typeof g !== 'string' || !g || g === skip) continue;
      const e = by.get(g) ?? { g, classes: 0, nodes: 0 };
      e[key] += n;
      by.set(g, e);
    }
  };
  add(classAnswer, 'classes');
  add(nodeAnswer, 'nodes');
  return [...by.values()].sort((a, b) => b.classes + b.nodes - (a.classes + a.nodes) || a.g.localeCompare(b.g)).slice(0, 30);
}

/** A lens from one shapes graph's reads: what it marks (named targets), its badges and its constrained links. */
export function lensFromRead(read, shapesGraph) {
  // A deactivated shape judges nothing: no target, no badge, no constrained link.
  const live = { ...(read || {}), shapes: (read?.shapes || []).filter((s) => !s.deactivated) };
  return {
    shapes: shapesGraph,
    targets: new Set(live.shapes.flatMap(namedTargets)),
    badges: badgesFrom(live),
    links: constrainedLinks(live),
    failing: null,
  };
}
