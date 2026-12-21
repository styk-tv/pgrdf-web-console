// The levels below the catalog. Each level is one graph seen closer:
//   schema — the graph, its classes and its predicates (from the class and predicate summary);
//   class  — one class and some of its instances;
//   iri    — one term and its links, out and in, inside that graph.
// Every query names its graph: without GRAPH, pgRDF reads the union of all graphs.
import { abbreviate, compactCount, matches, sparqlSafe } from "../lib/lib.js";
import { namespaceOf, localName, sizeNodes } from "./model.js";
import { OWL_THING, NS } from "./flags.js";

export const INSTANCES = 40;
// A predicate shows this many terms; the rest are one "+ N more" box.
export const PER_HUB = 12;
export const LINKS = 100;

// A term is taken as an IRI when it has a scheme, no spaces and nothing SPARQL cannot write
// between < and >. Where a row carries ?dt / ?lang, those decide instead (isLiteralRow).
export const isIri = (t) => typeof t === "string" && /^[a-z][a-z0-9+.-]*:\S+$/i.test(t) && sparqlSafe(t);

// An object read with DATATYPE (?dt) and LANG (?lang): a literal has one or the other. Rows
// without those columns fall back to the shape of the text.
export function isLiteralRow(r, value = r.o) {
  if ("dt" in r || "lang" in r) return (r.dt != null && r.dt !== "") || (typeof r.lang === "string" && r.lang !== "");
  return !isIri(value);
}

// What a literal box says under its value: its datatype or its language.
export function literalSub(r) {
  if (typeof r?.lang === "string" && r.lang) return `@${r.lang}`;
  if (typeof r?.dt === "string" && r.dt) return abbreviate(r.dt);
  return "literal";
}

// A term's own words: its names first, then what it says it is for. Predicates in this order.
const WORDS = [
  [`${NS.rdfs}label`, "label"],
  [`${NS.skos}prefLabel`, "label"],
  [`${NS.skos}definition`, "definition"],
  ["http://www.w3.org/ns/prov#definition", "definition"],
  [`${NS.rdfs}comment`, "comment"],
  ["http://purl.org/dc/terms/description", "description"],
  ["http://purl.org/dc/elements/1.1/description", "description"],
];
const WORD_RANK = new Map(WORDS.map(([p], i) => [p, i]));
/**
 * Up to `max` of a term's own words from its outgoing rows: literals of the predicates above,
 * names first, English or untagged before other languages, each text once.
 */
export function termWords(outRows, max = 4) {
  const kind = new Map(WORDS);
  const seen = new Set();
  const out = [];
  for (const r of outRows || []) {
    if (!WORD_RANK.has(r?.p) || typeof r.o !== "string" || !isLiteralRow(r) || seen.has(r.o)) continue;
    seen.add(r.o);
    out.push({ p: r.p, kind: kind.get(r.p), text: r.o, lang: typeof r.lang === "string" ? r.lang : "" });
  }
  const langRank = (l) => (l === "" || l.startsWith("en") ? 0 : 1);
  return out.sort((a, b) => WORD_RANK.get(a.p) - WORD_RANK.get(b.p) || langRank(a.lang) - langRank(b.lang)).slice(0, max);
}

// GROUP BY ?p rows as a map predicate → count.
export const degreeMap = (rows) => new Map((rows || []).filter((r) => typeof r.p === "string").map((r) => [r.p, Number(r.n) || 0]));

// A level still being read pulses its centre box (stepped), where the eye already is.
export const READING = "reading…";
const readingState = (note) => (note === READING ? "reading" : undefined);

// A well-known namespace is written as its prefix (rdf:type) and needs no sub-line.
const nsOf = (iri) => (abbreviate(iri) !== iri ? "" : namespaceOf(iri) || "");
const short = (iri) => {
  const known = abbreviate(iri);
  if (known !== iri) return known;
  const ns = namespaceOf(iri);
  return ns && ns !== iri ? localName(iri, ns) : iri;
};

/**
 * The classes a graph's summary already holds, biggest first, read from a glance's `shape`
 * (which never computes one): `{ state, rows: [{ iri, n, name }], more, at }`. `state` is the
 * server's word: `cached`, `stale` (from before the last change), `absent` or `computing`.
 */
export function heldClasses(shape, max = 6) {
  const rows = (Array.isArray(shape?.classes?.rows) ? shape.classes.rows : [])
    .filter((r) => Array.isArray(r) && typeof r[0] === "string" && isIri(r[0]))
    .map(([iri, n]) => ({ iri, n: Number(n) || 0, name: short(iri) }))
    .sort((a, b) => b.n - a.n);
  // An entry may hold another part (predicates, the class map, a field profile) and not this one;
  // one being counted for the first time holds none yet and says so.
  const state = shape?.state === "computing" ? "computing" : shape?.classes ? shape.state || "absent" : "absent";
  return { state, rows: rows.slice(0, max), more: Math.max(0, rows.length - max), at: shape?.classes?.computed_at || null };
}

export const drillQueries = {
  // Only a term's own words (the predicates termWords reads), for a box that is not the centre.
  words: (graph, iri) => `SELECT ?p ?o (DATATYPE(?o) AS ?dt) (LANG(?o) AS ?lang) WHERE { GRAPH <${graph}> { VALUES ?p { ${WORDS.map(([p]) => `<${p}>`).join(" ")} } <${iri}> ?p ?o } } LIMIT 24`,
  // A page further on reads from `offset` (no ORDER BY: sorting a big class costs more than the
  // page is worth; a term met twice is drawn once).
  instances: (graph, cls, limit = INSTANCES, offset = 0) => `SELECT ?s WHERE { GRAPH <${graph}> { ?s a <${cls}> } } LIMIT ${limit}${offset > 0 ? ` OFFSET ${offset}` : ""}`,
  classCount: (graph, cls) => `SELECT (COUNT(DISTINCT ?s) AS ?n) WHERE { GRAPH <${graph}> { ?s a <${cls}> } }`,
  // DATATYPE and LANG say which objects are literals (a language-tagged literal has no
  // DATATYPE on pgRDF 0.6.44, so both are read).
  out: (graph, iri, limit = LINKS) => `SELECT ?p ?o (DATATYPE(?o) AS ?dt) (LANG(?o) AS ?lang) WHERE { GRAPH <${graph}> { <${iri}> ?p ?o } } LIMIT ${limit}`,
  in: (graph, iri, limit = LINKS) => `SELECT ?s ?p WHERE { GRAPH <${graph}> { ?s ?p <${iri}> } } LIMIT ${limit}`,
  // How many links each predicate really has, out of and into one term (the drawn rows are capped).
  degreeOut: (graph, iri, limit = 300) => `SELECT ?p (COUNT(*) AS ?n) WHERE { GRAPH <${graph}> { <${iri}> ?p ?o } } GROUP BY ?p LIMIT ${limit}`,
  degreeIn: (graph, iri, limit = 300) => `SELECT ?p (COUNT(*) AS ?n) WHERE { GRAPH <${graph}> { ?s ?p <${iri}> } } GROUP BY ?p LIMIT ${limit}`,
  // The links of several terms at once (a frontier), out of and into them. FILTER IN, not
  // VALUES: on 0.6.44 VALUES joins as "v IS NULL OR v = id", which scans the whole graph
  // (3 terms in a 12M-triple graph: 1.66 s), while IN keeps to the index (4 ms, same rows).
  frontierOut: (graph, iris, limit = 600) => `SELECT ?x ?p ?o (DATATYPE(?o) AS ?dt) (LANG(?o) AS ?lang) WHERE { GRAPH <${graph}> { ?x ?p ?o FILTER(?x IN (${iris.map((i) => `<${i}>`).join(", ")})) } } LIMIT ${limit}`,
  frontierIn: (graph, iris, limit = 600) => `SELECT ?x ?s ?p WHERE { GRAPH <${graph}> { ?s ?p ?x FILTER(?x IN (${iris.map((i) => `<${i}>`).join(", ")})) } } LIMIT ${limit}`,
  uses: (graph, pred, limit = 50) => `SELECT ?s ?o WHERE { GRAPH <${graph}> { ?s <${pred}> ?o } } LIMIT ${limit}`,
  // Every link of one predicate from (out) or to (in) one term.
  along: (graph, iri, pred, dir, limit = 500) => (dir === "in"
    ? `SELECT ?s WHERE { GRAPH <${graph}> { ?s <${pred}> <${iri}> } } LIMIT ${limit}`
    : `SELECT ?o WHERE { GRAPH <${graph}> { <${iri}> <${pred}> ?o } } LIMIT ${limit}`),
};

// Which graphs hold a term, as subject (out) and as object (in). These two read every graph on
// purpose (GRAPH ?g), backups included: the answer is where to look.
export const whereQueries = (iri, limit = 20) => ({
  out: `SELECT ?g (COUNT(*) AS ?n) WHERE { GRAPH ?g { <${iri}> ?p ?o } } GROUP BY ?g LIMIT ${limit}`,
  in: `SELECT ?g (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p <${iri}> } } GROUP BY ?g LIMIT ${limit}`,
});

// The two answers as one list per graph, the graph in focus first, then the most links.
export function whereFrom(outRows, inRows, focus = null) {
  const by = new Map();
  for (const [rows, key] of [[outRows, "out"], [inRows, "in"]]) {
    for (const r of rows || []) {
      if (typeof r.g !== "string") continue;
      const e = by.get(r.g) || { g: r.g, out: 0, in: 0 };
      e[key] += Number(r.n) || 0;
      by.set(r.g, e);
    }
  }
  return [...by.values()].sort((a, b) => (b.g === focus) - (a.g === focus) || (b.out + b.in) - (a.out + a.in) || a.g.localeCompare(b.g));
}

// Whether a level can be asked for at all: every name in it must be writable in SPARQL.
export function drillable(level) {
  return [level.graph, level.cls, level.iri, level.a, level.b].filter(Boolean).every(sparqlSafe);
}

// A label for each step of the trail.
export function crumb(level) {
  if (level.kind === "rows") return `rows: ${level.label}`;
  if (level.kind === "diff") return distinctNames(level.a, level.b).join(" ↔ ");
  if (level.kind === "schema") return short(level.graph);
  if (level.kind === "class") return short(level.cls);
  return short(level.iri);
}

const size = (nodes, rows) => {
  const most = Math.log10(Math.max(10, ...rows));
  for (const n of nodes) if (n.n != null) n.size = Math.log10(Math.max(1, n.n)) / most;
};

// Where a list's boxes go: columns of up to LIST_ROWS on `side` (-1 left, 1 right) of the
// graph, filled down then outward, so the biggest sit nearest it. `tx/ty` side by side; `ux/uy`
// stacked (an upright room: -1 above, 1 below, two columns). Stage units, before spacing.
export const LIST_ROWS = 14;
const LIST_COL = 230, LIST_ROW = 40, LIST_GAP = 200;
function listSpots(count, side) {
  const cols = Math.max(1, Math.ceil(count / LIST_ROWS));
  const rows = Math.ceil(count / cols) || 1;
  const up = 2;
  return {
    hub: { tx: side * (LIST_GAP - 80), ty: 0, ux: 0, uy: side * (LIST_GAP - 110) },
    at: (i) => {
      const col = Math.floor(i / rows), row = i % rows;
      const ucol = i % up, urow = Math.floor(i / up);
      return {
        tx: side * (LIST_GAP + (col + 0.5) * LIST_COL), ty: (row - (rows - 1) / 2) * LIST_ROW,
        ux: (ucol - (Math.min(up, count) - 1) / 2) * LIST_COL, uy: side * (LIST_GAP - 40 + (urow + 0.5) * LIST_ROW),
      };
    },
  };
}

/**
 * The two lists narrowed by a few letters: the class and predicate boxes whose name (short or
 * full) holds every word stay lit, the rest fade. `hits` in list order; null when nothing is typed.
 */
export function listNarrow(nodes, text) {
  if (!text?.trim()) return null;
  const leaves = (nodes || []).filter((n) => (n.role === "class" || n.role === "pred") && n.tx != null);
  const hits = [];
  const faded = new Set();
  for (const n of leaves) {
    if (matches(`${n.label || ""} ${n.iri || ""}`, text)) hits.push(n.id);
    else faded.add(n.id);
  }
  return { hits, faded, of: leaves.length };
}

// The graph in the middle, two hubs, and a box per class and per predicate.
export function schemaModel(graph, classes, predicates, note = "", complete = null) {
  const g = graph || {};
  const center = {
    id: "c", kind: "door", role: "graph", iri: g.iri, label: short(g.iri || "graph"),
    sub: note || `${compactCount(g.asserted || 0)} asserted`, val: "", w: 0, h: 38, graph: g, state: readingState(note),
  };
  const nodes = [center];
  const edges = [];
  const part = (key, label, rows, role) => {
    if (!rows) return;
    // A list read up to its top that may hold more says it holds the biggest.
    const cut = complete?.[key] === false;
    const one = { classes: "class", predicates: "predicate" }[key] || key;
    const sub = cut ? `the ${rows.length} biggest` : `${rows.length} ${rows.length === 1 ? one : key}`;
    // Laid out as lists: classes in columns on one side of the graph, predicates on the other
    // (stacked above and below in an upright room), the biggest nearest the graph.
    const side = key === "classes" ? -1 : 1;
    const spot = listSpots(rows.length, side);
    const hub = { id: `h:${key}`, kind: "ns", role: "hub", label, sub, val: "", w: 0, h: 34, count: rows.length, open: true, state: "open", cut, ...spot.hub };
    nodes.push(hub);
    edges.push({ id: `c>${hub.id}`, from: "c", to: hub.id });
    const leaves = rows.map(([iri, n], i) => ({
      id: `${role}:${iri}`, kind: "graph", role, iri, label: short(iri), sub: nsOf(iri), val: compactCount(n), n,
      w: 0, h: 30, state: role, group: hub.id, ...spot.at(i),
    }));
    size(leaves, rows.map((r) => r[1]));
    for (const leaf of leaves) {
      nodes.push(leaf);
      // The frame round the list says a leaf is in it; the line is kept (Tab walks it, a
      // selected hub lights its leaves) but not drawn.
      edges.push({ id: `${hub.id}>${leaf.id}`, from: hub.id, to: leaf.id, kind: "list", hidden: true });
    }
  };
  part("classes", "classes", classes, "class");
  part("predicates", "predicates", predicates, "pred");
  sizeNodes(nodes);
  return { key: `schema:${g.iri}:${classes?.length ?? "-"}:${predicates?.length ?? "-"}`, nodes, edges };
}

// ─── the class map ───
// A graph's classes and how they connect, from the summary's class-map part: data graphs by
// the links their instances make (class —p→ class, with counts), ontologies by what they
// declare (domain —property→ range) and their subclass tree. W3C vocabulary links the flags
// fold (owl:Class —rdfs:domain→ …) are meta, not the map: they are left out.
export const MAP_CLASSES = 80;
const SUBCLASS = `${NS.rdfs}subClassOf`;
const META = [NS.rdf, NS.rdfs, NS.owl];
const isDatatype = (t) => typeof t === "string" && (t.startsWith(NS.xsd) || t === `${NS.rdfs}Literal` || t === `${NS.rdf}langString` || t === `${NS.rdf}PlainLiteral` || t === `${NS.rdf}HTML` || t === `${NS.rdf}XMLLiteral`);

export function classMapModel(graph, part, counts = null, flag = null) {
  const g = graph || {};
  const pairs = new Map();
  const degree = new Map();
  const loops = new Map();
  const dataProps = new Map();
  const bump = (m, k, by = 1) => m.set(k, (m.get(k) || 0) + by);
  const add = (from, to, kind, p, n = 0) => {
    if (!isIri(from) || !isIri(to) || isDatatype(to)) return;
    if (flag?.dropThing && (from === OWL_THING || to === OWL_THING)) return;
    if (from === to) { loops.set(from, [...new Set([...(loops.get(from) || []), p])]); bump(degree, from); return; }
    const key = `${kind}|${from}|${to}`;
    const e = pairs.get(key) || { from, to, kind, ps: new Map(), n: 0 };
    e.ps.set(p, (e.ps.get(p) || 0) + n);
    e.n += n;
    pairs.set(key, e);
    bump(degree, from);
    bump(degree, to);
  };
  const folded = new Map();
  const offAs = new Map();
  for (const r of part?.links || []) {
    const [a, p, b, n] = r;
    const st = flag ? flag(p, "out") : "show";
    if (st === "hide" || st === "fold") { if (isIri(a) && isIri(b)) { bump(folded, p, Number(n) || 0); offAs.set(p, st); } continue; }
    add(a, b, "uses", p, Number(n) || 0);
  }
  for (const [p, dom, rng] of part?.declared || []) {
    if (!isIri(dom)) continue;
    if (!rng || isDatatype(rng)) { bump(dataProps, dom); bump(degree, dom, 0.5); continue; }
    add(dom, rng, "decl", p);
  }
  for (const [c, sup] of part?.subclass || []) add(c, sup, "sub", SUBCLASS);

  const count = new Map((counts || []).map(([iri, n]) => [iri, Number(n) || 0]));
  // A class with instances but no link to another class (its instances hold only literals)
  // still gets a box: a reader, or a lens targeting it, would otherwise find nothing.
  // RDF, RDFS and OWL metaclasses (owl:Class, rdf:Property, …) describe, they are not the map.
  for (const [iri, n] of count) {
    if (n > 0 && isIri(iri) && !degree.has(iri) && !META.some((ns) => iri.startsWith(ns))) degree.set(iri, 0);
  }
  const all = [...degree.keys()];
  // Linked classes first (the map is how classes connect), then the lone ones, biggest first.
  const rank = (c) => (degree.get(c) ? 1e12 : 0) + (count.get(c) || 0) + 1000 * (degree.get(c) || 0);
  const kept = new Set(all.sort((a, b) => rank(b) - rank(a)).slice(0, MAP_CLASSES));
  const nodes = [...kept].map((iri) => {
    const n = count.get(iri);
    const bits = [nsOf(iri), dataProps.get(iri) ? `${dataProps.get(iri)} data propert${dataProps.get(iri) === 1 ? "y" : "ies"}` : "", loops.get(iri) ? `↺ ${loops.get(iri).map(short).join(", ")}` : ""].filter(Boolean);
    return { id: `class:${iri}`, kind: "graph", role: "class", iri, label: short(iri), sub: bits.join(" · "), ns: nsOf(iri), val: n ? compactCount(n) : "", n: n ?? null, w: 0, h: 30, state: "class" };
  });
  size(nodes, nodes.map((x) => x.n || 0));
  const edges = [];
  for (const e of pairs.values()) {
    if (!kept.has(e.from) || !kept.has(e.to)) continue;
    const ps = [...e.ps.keys()];
    const label = e.kind === "sub" ? short(SUBCLASS) : `${short(ps[0])}${ps.length > 1 ? ` +${ps.length - 1}` : ""}${e.kind === "uses" && e.n ? ` · ${compactCount(e.n)}` : ""}`;
    const title = e.kind === "sub" ? `${short(e.from)} is a kind of ${short(e.to)}`
      : `${ps.map((p) => `${short(p)}${e.kind === "uses" ? ` (${e.ps.get(p)} links)` : " (declared domain → range)"}`).join("\n")}`;
    edges.push({ id: `m:${e.kind}:${e.from}>${e.to}`, from: `class:${e.from}`, to: `class:${e.to}`, kind: e.kind === "uses" ? "rel" : e.kind === "decl" ? "rel decl" : "sub", p: ps[0], ps, n: e.n || 0, label, title });
  }
  // The subclass tree reads top-down: each class a row below its superclass.
  const layers = subLayers(edges);
  for (const n of nodes) if (layers.has(n.id)) n.layer = layers.get(n.id);
  sizeNodes(nodes);
  return {
    key: `map:${g.iri}:${nodes.length}:${edges.length}:${flag?.sig || ""}`, nodes, edges,
    left: all.length - kept.size, truncated: part?.truncated || [],
    // Links between classes the flags leave out (W3C vocabulary in the data preset): said on the line.
    folded: folded.size ? {
      preds: [...folded.keys()], links: [...folded.values()].reduce((x, y) => x + y, 0),
      folded: [...offAs.values()].filter((st) => st === "fold").length, hidden: [...offAs.values()].filter((st) => st === "hide").length,
    } : null,
  };
}

/** The predicates linking classes on a class map (the summary's links part), most links first: for the predicates panel. */
// Does a class box have a line to another class in this model (a section may have cut it)?
export function classLinked(model, id) {
  const role = new Map((model?.nodes || []).map((n) => [n.id, n.role]));
  return (model?.edges || []).some((e) => {
    const other = e.from === id ? e.to : e.to === id ? e.from : null;
    return other != null && other !== id && role.get(other) === "class";
  });
}

export function mapPredList(part) {
  const by = new Map();
  for (const [a, p, b, n] of part?.links || []) {
    if (!isIri(a) || !isIri(b) || typeof p !== "string") continue;
    by.set(p, (by.get(p) || 0) + (Number(n) || 0));
  }
  return [...by].map(([p, n]) => ({ p, dir: "out", n })).sort((x, y) => y.n - x.n);
}

/**
 * Rows of the subclass tree: a class with no superclass drawn is row 0, a subclass one row
 * below its deepest superclass. Only classes in the tree get a row. A link that closes a
 * cycle (two classes each a subclass of the other, as ontologies write equivalence) is
 * not followed, so the cycle sits together instead of sinking to the bottom row.
 */
export const MAX_LAYER = 6;
export function subLayers(edges) {
  const supers = new Map();
  for (const e of edges) {
    if (e.kind !== "sub") continue;
    if (!supers.has(e.from)) supers.set(e.from, []);
    if (!supers.has(e.to)) supers.set(e.to, []);
    supers.get(e.from).push(e.to);
  }
  const layer = new Map();
  const visiting = new Set();
  const depth = (n) => {
    if (layer.has(n)) return layer.get(n);
    if (visiting.has(n)) return null;
    visiting.add(n);
    let d = 0;
    for (const s of supers.get(n)) { const ds = depth(s); if (ds != null) d = Math.max(d, Math.min(MAX_LAYER, ds + 1)); }
    visiting.delete(n);
    layer.set(n, d);
    return d;
  };
  for (const n of supers.keys()) depth(n);
  return layer;
}

// ─── instances beside their class (the schema level) ───
// `e` on a class at a graph's schema level draws a few of its instances beside its box, so
// the map can be read down to examples without leaving it.
export const INSTANCES_BESIDE = 12;
/** The schema level with instances beside their classes: `opened` maps a class IRI to the rows read for it ({ s }). */
export function withInstances(base, opened) {
  if (!opened?.size) return base;
  const nodes = base.nodes.map((n) => ({ ...n }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = [...base.edges];
  const edgeIds = new Set(edges.map((e) => e.id));
  for (const [cls, rows] of opened) {
    const c = nodes.find((n) => n.role === "class" && n.iri === cls);
    if (!c) continue;
    const fresh = [];
    let drawn = 0;
    for (const r of rows || []) {
      if (drawn >= INSTANCES_BESIDE) break;
      const s = r?.s;
      if (typeof s !== "string") continue;
      // An instance that is itself a class on the map is that box, not a second one.
      const id = byId.has(`class:${s}`) ? `class:${s}` : `t:${s}`;
      if (!byId.has(id)) {
        const n = isIri(s)
          ? { id, kind: "graph", role: "iri", iri: s, label: short(s), sub: `a ${short(cls)}`, val: "", w: 0, h: 30, state: "iri" }
          : { id, kind: "graph", role: "blank", value: s, label: `_:${s.slice(0, 8)}${s.length > 8 ? "…" : ""}`, sub: `a ${short(cls)}`, val: "", w: 0, h: 30, state: "blank" };
        nodes.push(n);
        byId.set(id, n);
        fresh.push(n);
      }
      const eid = `inst:${id}>${c.id}`;
      if (!edgeIds.has(eid) && id !== c.id) { edgeIds.add(eid); edges.push({ id: eid, from: id, to: c.id, kind: "inst", p: `${NS.rdf}type`, label: "rdf:type", title: `a ${short(cls)}` }); }
      drawn += 1;
    }
    c.expanded = true;
    c.beside = drawn;
    c.besideMore = (rows || []).length > INSTANCES_BESIDE;
    if (c.tx != null && fresh.length) besideInList(nodes, c, fresh);
  }
  sizeNodes(nodes);
  let h = 5381;
  for (const ch of [...opened.keys()].join("|")) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return { ...base, key: `${base.key}:i${opened.size}.${h.toString(36)}`, nodes, edges };
}

// A class in a graph's lists opens its instances in a lane of their own: the list boxes beyond
// it move out by one column (side by side) or by the instances' rows (stacked), and the
// instances take the room made, so nothing has to push the list apart.
const BESIDE_ROW = LIST_ROW;
function besideInList(nodes, c, fresh) {
  const sx = Math.sign(c.tx) || -1, sy = Math.sign(c.uy) || -1;
  const band = Math.ceil(fresh.length / 2) * BESIDE_ROW + 6;
  for (const n of nodes) {
    if (n.tx == null || n === c || fresh.includes(n)) continue;
    if (Math.sign(n.tx) === sx && Math.abs(n.tx) > Math.abs(c.tx) + 1) n.tx += sx * LIST_COL;
    if (Math.sign(n.uy) === sy && Math.abs(n.uy) > Math.abs(c.uy) + 1) n.uy += sy * band;
  }
  const rows = fresh.length;
  fresh.forEach((n, j) => {
    n.tx = c.tx + sx * LIST_COL;
    n.ty = c.ty + (j - (rows - 1) / 2) * BESIDE_ROW;
    n.ux = ((j % 2) - 0.5) * LIST_COL;
    n.uy = c.uy + sy * (LIST_ROW / 2 + 6 + (Math.floor(j / 2) + 0.5) * BESIDE_ROW);
  });
}

// One class and the instances read for it.
/**
 * Zoom brings more: after a zoom in (near, k ≥ 0.9) the "+ N more" page box closest to the
 * middle of the view, if it is within 160 screen px of it and not already being read.
 */
export function zoomPage(nodes, pos, centre, k) {
  if (k < 0.9 || !centre) return false;
  const page = nodes.find((n) => n.role === "page" && n.state !== "reading");
  const p = page && pos?.get(page.id);
  return !!p && Math.hypot(p.x - centre.x, p.y - centre.y) * k < 160;
}

export function classModel(graph, cls, count, rows, note = "", { more = false, paging = false } = {}) {
  const shown = rows || [];
  const center = {
    id: "c", kind: "door", role: "class", iri: cls, label: short(cls),
    sub: note,
    val: count != null ? compactCount(count) : "", w: 0, h: 38, state: readingState(note),
  };
  const nodes = [center];
  const edges = [];
  for (const row of shown) {
    const s = row.s;
    if (typeof s !== "string") continue;
    const id = `t:${s}`;
    if (nodes.some((n) => n.id === id)) continue;
    // An instance without a name (a class expression, say) is a blank node: named as one.
    nodes.push(isIri(s)
      ? { id, kind: "graph", role: "iri", iri: s, label: short(s), sub: nsOf(s), val: "", w: 0, h: 30, state: "iri" }
      : { id, kind: "graph", role: "blank", value: s, label: `_:${s.slice(0, 8)}${s.length > 8 ? "…" : ""}`, sub: "blank node", val: "", w: 0, h: 30, state: "blank" });
    edges.push({ id: `${id}>c`, from: id, to: "c" });
  }
  const drawn = nodes.length - 1;
  // More than is drawn: a box that reads the next page (↵ or a click on its card's button).
  const rest = count != null ? count - shown.length : null;
  if (!note && (rest > 0 || (rest == null && more))) {
    const next = Math.min(INSTANCES, rest ?? INSTANCES);
    nodes.push({ id: "page", kind: "graph", role: "page", label: rest != null ? `+ ${compactCount(rest)} more` : "+ more",
      sub: paging ? READING : `↵ the next ${next}`, val: "", w: 0, h: 30, state: paging ? "reading" : "lit" });
    edges.push({ id: "page>c", from: "page", to: "c" });
  }
  if (!note) {
    center.sub = !drawn && Array.isArray(rows) ? "no instances here"
      : count != null ? `${drawn} of ${compactCount(count)} shown` : `${drawn} shown`;
  }
  sizeNodes(nodes);
  return { key: `class:${graph}:${cls}:${shown.length}:${count ?? "-"}`, nodes, edges, count: count ?? null };
}

// A term and its links inside the graph: out through one hub per predicate, and in
// through one hub per predicate. A term met twice is drawn once.
// `flag` (flags.js flagger) says per predicate and direction: show, fold (the hub and its count,
// no terms), hide, or tag (rdf:type out: the classes written on the term's own box).
export function iriModel(graph, iri, outRows, inRows, note = "", degrees = null, flag = null) {
  const center = { id: "c", kind: "door", role: "iri", iri, label: short(iri), sub: note || nsOf(iri), val: "", w: 0, h: 38, state: readingState(note) };
  // Read, and nothing either way: say so on the term itself, where the eye is.
  if (!note && Array.isArray(outRows) && Array.isArray(inRows) && !outRows.length && !inRows.length) center.sub = "no links here";
  const nodes = [center];
  const edges = [];
  const seen = new Map([["c", center]]);
  const edge = (from, to) => {
    const id = `${from}>${to}`;
    if (!edges.some((e) => e.id === id)) edges.push({ id, from, to });
  };
  const drawn = new Map();
  const hidden = new Map();
  const stateOf = (p, dir) => (flag ? flag(p, dir) : "show");
  const folded = new Set();
  const off = { preds: new Set(), links: 0 };
  const tags = [];
  const hub = (dir, p, count) => {
    const id = `h:${dir}:${p}`;
    if (!seen.has(id)) {
      const n = { id, kind: "ns", role: "pred", iri: p, label: `${dir === "in" ? "← " : ""}${short(p)}`, sub: dir === "in" ? "links in" : "links out", val: "", w: 0, h: 34, count: 0, open: true, state: "open" };
      seen.set(id, n);
      nodes.push(n);
      dir === "in" ? edge(id, "c") : edge("c", id);
    }
    const h = seen.get(id);
    h.count += count;
    h.val = String(h.count);
    return id;
  };
  let literals = 0;
  // A term is an IRI, a literal or a blank node. A subject is never a literal; an object
  // read with ?dt/?lang is a literal when it has either, and otherwise an IRI or a blank node.
  const kindOf = (term, row, side) => {
    if (side === "out" && row && ("dt" in row || "lang" in row)) return isLiteralRow(row, term) ? "lit" : isIri(term) ? "iri" : "blank";
    if (side === "in") return isIri(term) ? "iri" : "blank";
    return isIri(term) ? "iri" : "lit";
  };
  const leaf = (term, row = null, side = "out") => {
    const kind = kindOf(term, row, side);
    if (term === iri && kind === "iri") return "c";
    const id = kind === "iri" ? `t:${term}` : kind === "blank" ? `b:${term}` : `l:${literals++}`;
    if (!seen.has(id)) {
      const text = String(term);
      const n = kind === "iri"
        ? { id, kind: "graph", role: "iri", iri: term, label: short(term), sub: nsOf(term), val: "", w: 0, h: 30, state: "iri" }
        : kind === "blank"
          ? { id, kind: "graph", role: "blank", value: text, label: `_:${text.slice(0, 8)}${text.length > 8 ? "…" : ""}`, sub: "blank node", val: "", w: 0, h: 30, state: "blank" }
          : { id, kind: "graph", role: "lit", value: text, label: JSON.stringify(text.length > 40 ? `${text.slice(0, 38)}…` : text), sub: row ? literalSub(row) : "literal", val: "", w: 0, h: 30, state: "lit" };
      seen.set(id, n);
      nodes.push(n);
    }
    return id;
  };
  // Past PER_HUB terms a hub only counts: its "+ N more" box stands for the rest.
  const room = (h, term) => {
    if (term === iri || seen.has(`t:${term}`)) return true;
    const n = drawn.get(h) || 0;
    if (n < PER_HUB) { drawn.set(h, n + 1); return true; }
    hidden.set(h, (hidden.get(h) || 0) + 1);
    return false;
  };
  for (const r of outRows || []) {
    if (typeof r.p !== "string" || r.o == null) continue;
    const st = stateOf(r.p, "out");
    if (st === "hide") { off.preds.add(`out:${r.p}`); off.links += 1; continue; }
    if (flag?.dropThing && r.o === OWL_THING) continue;
    if (st === "tag") { if (!tags.includes(r.o)) tags.push(r.o); continue; }
    const h = hub("out", r.p, 1);
    if (st === "fold") { folded.add(h); continue; }
    if (room(h, r.o)) edge(h, leaf(r.o, r, "out"));
  }
  for (const r of inRows || []) {
    if (typeof r.p !== "string" || typeof r.s !== "string") continue;
    const st = stateOf(r.p, "in");
    if (st === "hide") { off.preds.add(`in:${r.p}`); off.links += 1; continue; }
    const h = hub("in", r.p, 1);
    if (st === "fold") { folded.add(h); continue; }
    if (room(h, r.s)) edge(leaf(r.s, null, "in"), h);
  }
  // With the true counts read, every predicate shows (even past the rows' cap), its box says
  // "drawn of total", and its "+ N more" knows N.
  if (degrees) {
    for (const dir of ["out", "in"]) {
      for (const [p, total] of degrees[dir] || []) {
        const st = stateOf(p, dir);
        if (st === "hide") {
          // The rows counted it already when they reached it; the true count wins.
          if (!off.preds.has(`${dir}:${p}`)) off.preds.add(`${dir}:${p}`);
          continue;
        }
        if (st === "tag") continue;
        const id = hub(dir, p, 0);
        if (st === "fold") folded.add(id);
        const h = seen.get(id);
        h.total = total;
        const shown = drawn.get(id) || 0;
        h.val = folded.has(id) ? compactCount(total) : total > shown ? `${shown} of ${compactCount(total)}` : String(total);
        if (total > shown && !folded.has(id)) hidden.set(id, total - shown);
        else hidden.delete(id);
      }
    }
  }
  // A folded hub keeps its count and says so; no terms, no "+ N more".
  for (const id of folded) {
    const h = seen.get(id);
    if (!h) continue;
    h.folded = true;
    h.state = "folded";
    h.sub = `${id.startsWith("h:in:") ? "links in" : "links out"} · folded`;
    hidden.delete(id);
  }
  // rdf:type as a tag: the classes on the term's own box.
  if (tags.length) {
    center.tags = tags;
    center.ns = nsOf(iri);
    center.sub = `a ${tags.slice(0, 2).map(short).join(", ")}${tags.length > 2 ? ` +${tags.length - 2}` : ""}`;
  }
  if (degrees) {
    off.links = 0;
    for (const k of off.preds) {
      const [dir, ...rest] = k.split(":");
      off.links += degrees[dir]?.get(rest.join(":")) || 0;
    }
  }
  for (const [h, n] of hidden) {
    const owner = seen.get(h);
    const id = `m:${h}`;
    nodes.push({ id, kind: "graph", role: "more", iri: owner.iri, dir: h.startsWith("h:in:") ? "in" : "out", label: `+ ${n} more`, sub: "click for all of them", val: "", w: 0, h: 30, state: "lit" });
    h.startsWith("h:in:") ? edge(id, h) : edge(h, id);
  }
  sizeNodes(nodes);
  return {
    key: `iri:${graph}:${iri}:${outRows?.length ?? "-"}:${inRows?.length ?? "-"}:${degrees ? "d" : ""}:${flag?.sig ?? ""}`,
    nodes, edges,
    hidden: { preds: off.preds.size, links: off.links },
  };
}

// A query's rows drawn as a graph: subject → object for each row, the predicate kept on the
// edge. Columns: s/p/o or subject/predicate/object by name, else the last three, else the two
// or one there are. A term with three or more links becomes a hub. At most ROWS_DRAWN boxes.
export const ROWS_DRAWN = 150;
export function rowsModel(cols, rows, label = "query") {
  const names = cols.map((c) => c.v);
  const pick = (...want) => (want.every((n) => names.includes(n)) ? want.map((n) => names.indexOf(n)) : null);
  const at = pick("s", "p", "o") || pick("subject", "predicate", "object")
    || (names.length >= 3 ? [names.length - 3, names.length - 2, names.length - 1] : names.length === 2 ? [0, null, 1] : [0, null, null]);
  const [si, pi, oi] = at;
  const nodes = new Map();
  const edges = new Map();
  const degree = new Map();
  let literals = 0;
  let dropped = 0;
  const term = (v) => {
    if (v == null || v === "") return null;
    if (isIri(v)) {
      const id = `t:${v}`;
      if (!nodes.has(id)) {
        if (nodes.size >= ROWS_DRAWN) return undefined;
        nodes.set(id, { id, kind: "graph", role: "iri", iri: v, label: short(v), sub: nsOf(v), val: "", w: 0, h: 30, state: "iri" });
      }
      return id;
    }
    if (nodes.size >= ROWS_DRAWN) return undefined;
    const text = String(v);
    const id = `l:${literals++}`;
    nodes.set(id, { id, kind: "graph", role: "lit", value: text, label: JSON.stringify(text.length > 40 ? `${text.slice(0, 38)}…` : text), sub: "literal", val: "", w: 0, h: 30, state: "lit" });
    return id;
  };
  for (const row of rows) {
    const a = term(row[si]);
    const b = oi == null ? null : term(row[oi]);
    if (a === undefined || b === undefined) { dropped++; continue; }
    if (!a || !b) continue;
    const id = `${a}>${b}`;
    if (!edges.has(id)) {
      const p = pi == null ? null : row[pi];
      edges.set(id, { id, from: a, to: b, p, label: typeof p === "string" && p ? short(p) : null });
      degree.set(a, (degree.get(a) || 0) + 1);
      degree.set(b, (degree.get(b) || 0) + 1);
    }
  }
  for (const [id, n] of degree) {
    const node = nodes.get(id);
    if (n >= 3 && node.role === "iri") Object.assign(node, { kind: "ns", h: 34, count: n, open: true, val: String(n), state: "open" });
  }
  const list = [...nodes.values()];
  sizeNodes(list);
  return { key: `rows:${label}:${rows.length}:${list.length}`, nodes: list, edges: [...edges.values()], dropped };
}

// The trail lives in the address as repeated `at` entries — g:<graph>, c:<class>, t:<term> —
// so a reload or a shared link lands on the same level.
export function trailToSearch(search, trail) {
  const params = new URLSearchParams(search);
  params.delete("at");
  // Drawn rows are data, not a place: the address keeps the trail up to them.
  for (const l of trail) {
    if (l.kind === "rows") break;
    params.append("at", l.kind === "diff" ? `d:${l.a} ${l.b}` : l.kind === "schema" ? `g:${l.graph}` : l.kind === "class" ? `c:${l.cls}` : `t:${l.iri}`);
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

export function trailFromSearch(search) {
  const out = [];
  let graph = null;
  for (const at of new URLSearchParams(search).getAll("at")) {
    const cut = at.indexOf(":");
    if (cut < 1) continue;
    const kind = at.slice(0, cut);
    const name = at.slice(cut + 1);
    if (kind === "d" && !out.length) { const [a, b] = name.split(" "); if (a && b) out.push({ kind: "diff", a, b }); }
    else if (kind === "g") { graph = name; out.push({ kind: "schema", graph }); }
    else if (graph && kind === "c") out.push({ kind: "class", graph, cls: name });
    else if (graph && kind === "t") out.push({ kind: "iri", graph, iri: name });
  }
  // A name that cannot be written in SPARQL ends the trail there.
  const ok = out.findIndex((l) => !drillable(l));
  return ok < 0 ? out.slice(-12) : out.slice(0, ok).slice(-12);
}


// ─── find by name ───
// Words typed in the go-to field, looked for in the graph in focus: labels first (rdfs:label,
// skos:prefLabel), then subjects with a type whose IRI holds the words. Case does not matter.
export const NAME_HITS = 50;
export const NAME_SCAN_MAX = 2_000_000;
/** A SPARQL string literal's body: backslash, quote and line breaks escaped. */
export const sparqlString = (t) => String(t).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r");
export function nameQueries(graph, text) {
  if (!isIri(graph)) return null;
  const w = sparqlString(String(text).trim().toLowerCase());
  return {
    labels: `SELECT ?s ?label WHERE { GRAPH <${graph}> { ?s ?p ?label FILTER(?p IN (<${NS.rdfs}label>, <${NS.skos}prefLabel>)) FILTER(CONTAINS(LCASE(STR(?label)), "${w}")) } } LIMIT ${NAME_HITS}`,
    iris: `SELECT DISTINCT ?s WHERE { GRAPH <${graph}> { ?s a ?c FILTER(CONTAINS(LCASE(STR(?s)), "${w}")) } } LIMIT ${NAME_HITS}`,
  };
}
/** The hits, labelled ones first, each subject once; blank nodes cannot be explored and are left out. */
export function nameHits(labelRows, iriRows) {
  const seen = new Map();
  for (const r of labelRows || []) if (isIri(r.s) && !seen.has(r.s)) seen.set(r.s, { s: r.s, label: String(r.label ?? "") });
  for (const r of iriRows || []) if (isIri(r.s) && !seen.has(r.s)) seen.set(r.s, { s: r.s, label: "" });
  return [...seen.values()].slice(0, NAME_HITS);
}

// ─── two graphs compared ───
// The engine's difference between graph A and graph B: what only A holds (removed, going
// from A to B), what only B holds (added), and what they share. A box per predicate and per
// type that changed, joined to the side it changed on; blank-node structures compared whole.
export const DIFF_SHOWN = 24;

/** Two names told apart: where their short forms match, the part where the IRIs differ. */
export function distinctNames(a, b) {
  const sa = short(a);
  const sb = short(b);
  if (sa !== sb) return [sa, sb];
  const sep = /[:/#]/;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  while (i > 0 && !sep.test(a[i - 1])) i--;
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  while (j > 0 && !sep.test(a[a.length - j])) j--;
  const x = a.slice(i, a.length - j).replace(/[:/#]+$/, "");
  const y = b.slice(i, b.length - j).replace(/[:/#]+$/, "");
  return x && y ? [x, y] : [a, b];
}

export function diffModel(diff, a, b) {
  const d = diff || {};
  const g = d.ground || {};
  const c = d.components || {};
  const names = distinctNames(a, b);
  const removed = (g.removed || 0) + (c.triples_removed || 0);
  const added = (g.added || 0) + (c.triples_added || 0);
  const nodes = [
    { id: "c", kind: "door", role: "diff", label: "A ↔ B", sub: `${compactCount(g.common || 0)} triples in common`, val: "", w: 0, h: 38 },
    { id: "a", kind: "graph", role: "graph", side: "removed", iri: a, label: `A · ${names[0]}`, sub: `${compactCount(removed)} only in A`, val: "", n: removed, w: 0, h: 34, state: removed ? "failing" : "validated" },
    { id: "b", kind: "graph", role: "graph", side: "added", iri: b, label: `B · ${names[1]}`, sub: `${compactCount(added)} only in B`, val: "", n: added, w: 0, h: 34, state: added ? "materialized" : "validated" },
  ];
  const edges = [{ id: "c>a", from: "c", to: "a" }, { id: "c>b", from: "c", to: "b" }];
  const part = (rows, key, role, prefix) => {
    const top = [...(rows || [])].sort((x, y) => (y.added + y.removed) - (x.added + x.removed)).slice(0, DIFF_SHOWN);
    for (const r of top) {
      const iri = r[key];
      const id = `${prefix}:${iri}`;
      nodes.push({ id, kind: "graph", role, iri, label: short(iri), sub: `+${compactCount(r.added || 0)}  −${compactCount(r.removed || 0)}`, val: compactCount((r.added || 0) + (r.removed || 0)), n: (r.added || 0) + (r.removed || 0), added: r.added || 0, removed: r.removed || 0, w: 0, h: 30, state: role });
      if (r.removed) edges.push({ id: `a>${id}`, from: "a", to: id, kind: "gone" });
      if (r.added) edges.push({ id: `b>${id}`, from: "b", to: id, kind: "new" });
    }
    return (rows || []).length - top.length;
  };
  const leftP = part(d.by_predicate, "p", "dpred", "dp");
  const leftT = part(d.by_type, "class", "dclass", "dt");
  if (c.added || c.removed) {
    nodes.push({ id: "bn", kind: "graph", role: "dblank", label: "blank-node structures", sub: `+${c.added || 0}  −${c.removed || 0} · ${c.common || 0} same`, val: "", w: 0, h: 30, state: "blank", added: c.added || 0, removed: c.removed || 0 });
    if (c.removed) edges.push({ id: "a>bn", from: "a", to: "bn", kind: "gone" });
    if (c.added) edges.push({ id: "b>bn", from: "b", to: "bn", kind: "new" });
  }
  sizeNodes(nodes);
  return { key: `diff:${a}:${b}:${nodes.length}`, nodes, edges, left: leftP + leftT + (d.by_predicate_omitted || 0) + (d.by_type_omitted || 0), same: !added && !removed };
}

/** An N-Triples term as the console shows it: an IRI bare, a literal its text, a blank node as is. */
export function ntTerm(t) {
  if (typeof t !== "string") return "";
  if (t.startsWith("<") && t.endsWith(">")) return t.slice(1, -1);
  const lit = /^"((?:[^"\\]|\\.)*)"(?:@[\w-]+|\^\^<[^>]*>)?$/s.exec(t);
  if (lit) return lit[1].replace(/\\(["\\nrt])/g, (_, ch) => ({ n: "\n", r: "\r", t: "\t" }[ch] ?? ch));
  return t;
}

/** Diff rows as query bindings: side, s, p, o. */
export const diffBindings = (rows) => (rows || []).map((r) => ({ side: r.side === "added" ? "only in B" : "only in A", s: ntTerm(r.subject), p: ntTerm(r.predicate), o: ntTerm(r.object) }));

// ─── expand in place ───
// A term's links joined into the drawing already on the stage: new boxes start beside the
// term that brought them, each new line carries its predicate, and a term met again is the
// same box (so a second hop shows how the first hop's terms connect). Literals stay a count on
// their term's box; per term at most EXPAND_PER_PRED terms per predicate; MAX_BOXES in all.
export const EXPAND_SEEDS = 40;
export const EXPAND_PER_PRED = 8;
export const MAX_BOXES = 200;

// Rows of a frontier query, split by the term (?x) they belong to.
export function splitFrontier(outRows, inRows) {
  const by = new Map();
  const at = (x) => { if (!by.has(x)) by.set(x, { out: [], in: [] }); return by.get(x); };
  for (const r of outRows || []) if (typeof r.x === "string") at(r.x).out.push(r);
  for (const r of inRows || []) if (typeof r.x === "string") at(r.x).in.push(r);
  return by;
}

// The IRI boxes not yet expanded: where the next hop starts.
/**
 * What one hop's answers settle. A term is done when each answer is whole for it: a whole
 * answer that does not name it means it has no such links; a cut answer (`cap` rows) is
 * trusted only for the terms it names, less the last one (its rows may stop half-way).
 * The rest are left out, so the next hop asks for them again.
 */
export function settleFrontier(todo, outRows, inRows, cap) {
  const split = splitFrontier(outRows, inRows);
  const outCut = outRows.length >= cap;
  const inCut = inRows.length >= cap;
  const named = (rows, cut) => {
    const s = new Set(rows.map((r) => r.x));
    if (cut) s.delete(rows[rows.length - 1]?.x);
    return s;
  };
  const outNamed = named(outRows, outCut);
  const inNamed = named(inRows, inCut);
  for (const t of todo) {
    const done = (!outCut || outNamed.has(t)) && (!inCut || inNamed.has(t));
    if (!done) split.delete(t);
    else if (!split.has(t)) split.set(t, { out: [], in: [] });
  }
  return { split, cut: outCut || inCut };
}

export function frontierOf(model, expanded) {
  return model.nodes.filter((n) => n.role === "iri" && n.id !== "c" && n.iri && isIri(n.iri) && !expanded.has(n.iri)).map((n) => n.iri).slice(0, EXPAND_SEEDS);
}

export function expandModel(base, expansions, flag = null) {
  if (!expansions?.size) return base;
  const nodes = base.nodes.map((n) => ({ ...n }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = [...base.edges];
  const edgeIds = new Set(edges.map((e) => e.id));
  const centerIri = byId.get("c")?.iri;
  const idOf = (term, kind) => (term === centerIri && kind === "iri" ? "c" : kind === "iri" ? `t:${term}` : `b:${term}`);
  let capped = 0;
  const box = (term, kind) => {
    const id = idOf(term, kind);
    if (byId.has(id)) return id;
    if (byId.size >= MAX_BOXES) { capped += 1; return null; }
    const n = kind === "iri"
      ? { id, kind: "graph", role: "iri", iri: term, label: short(term), sub: nsOf(term), val: "", w: 0, h: 30, state: "iri" }
      : { id, kind: "graph", role: "blank", value: term, label: `_:${term.slice(0, 8)}${term.length > 8 ? "…" : ""}`, sub: "blank node", val: "", w: 0, h: 30, state: "blank" };
    nodes.push(n);
    byId.set(id, n);
    return id;
  };
  const link = (from, to, p) => {
    const id = `x:${from}>${to}:${p}`;
    if (edgeIds.has(id) || from === to) return;
    // Already drawn through the term's own group for p (x → [p] → term, or term → [p] → x).
    if (to === "c" && edgeIds.has(`${from}>h:in:${p}`)) return;
    if (from === "c" && edgeIds.has(`h:out:${p}>${to}`)) return;
    edgeIds.add(id);
    edges.push({ id, from, to, kind: "rel", p, label: short(p) });
  };
  const stateOf = (p, dir) => (flag ? flag(p, dir) : "show");
  // In passes: a term expanded before the box it hangs from was drawn waits for that box,
  // so the drawing is the same whatever order the expansions were made in.
  const waiting = new Map(expansions);
  for (let grew = true; grew && waiting.size;) {
    grew = false;
    for (const [x, rows] of waiting) {
      const xId = x === centerIri ? "c" : `t:${x}`;
      const me = byId.get(xId);
      if (!me) continue;
      waiting.delete(x);
      grew = true;
      me.expanded = true;
      const per = new Map();
      let lits = 0;
      let more = 0;
      let folded = 0;
      const room = (key) => { const n = per.get(key) || 0; if (n >= EXPAND_PER_PRED) { more += 1; return false; } per.set(key, n + 1); return true; };
      for (const r of rows.out || []) {
        if (typeof r.p !== "string" || r.o == null) continue;
        const st = stateOf(r.p, "out");
        if (st === "fold") folded += 1;
        if (st === "hide" || st === "fold") continue;
        if (flag?.dropThing && r.o === OWL_THING) continue;
        if (st === "tag") { me.tags = [...new Set([...(me.tags || []), r.o])]; continue; }
        if (isLiteralRow(r)) { lits += 1; continue; }
        if (!room(`out:${r.p}`)) continue;
        const to = box(r.o, isIri(r.o) ? "iri" : "blank");
        if (to) link(xId, to, r.p);
      }
      for (const r of rows.in || []) {
        if (typeof r.p !== "string" || typeof r.s !== "string") continue;
        const st = stateOf(r.p, "in");
        if (st === "fold") folded += 1;
        if (st === "hide" || st === "fold") continue;
        if (!room(`in:${r.p}`)) continue;
        const from = box(r.s, isIri(r.s) ? "iri" : "blank");
        if (from) link(from, xId, r.p);
      }
      const bits = [me.tags?.length ? `a ${me.tags.slice(0, 1).map(short).join("")}${me.tags.length > 1 ? ` +${me.tags.length - 1}` : ""}` : nsOf(x), lits ? `${lits} literal${lits === 1 ? "" : "s"}` : "", folded ? `${folded} folded` : "", more ? `+${more} not drawn` : ""].filter(Boolean);
      me.folded = folded;
      me.notDrawn = more;
      if (xId !== "c") { me.ns = me.ns ?? nsOf(x); me.sub = bits.join(" · "); }
      me.state = xId === "c" ? me.state : "expanded";
    }
  }
  sizeNodes(nodes);
  let h = 5381;
  for (const ch of [...expansions.keys()].join("|")) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return { ...base, key: `${base.key}:x${expansions.size}.${h.toString(36)}`, nodes, edges, capped };
}
