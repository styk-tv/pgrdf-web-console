// What the stage draws, built from answers the server already has: no query per drawing.
import { abbreviate, compactCount, shortenMiddle } from "../lib/lib.js";

/** The namespace a graph's name sits in: up to its last `#`, `/` or `:` (scheme kept). */
export function namespaceOf(iri) {
  const cut = Math.max(iri.lastIndexOf("#"), iri.lastIndexOf("/"), iri.lastIndexOf(":"));
  const ns = cut > 0 ? iri.slice(0, cut + 1) : iri;
  // `https://` alone, or `urn:` alone, is no namespace worth a box.
  return /^[a-z][a-z0-9+.-]*:\/{0,2}$/i.test(ns) ? iri : ns;
}

/** What is left of a name once its namespace is known. */
export const localName = (iri, ns) => (iri.startsWith(ns) && iri.length > ns.length ? iri.slice(ns.length) : iri);

/** A term as people read it: a known prefix (rdf:type), else its local name. */
export function shortTerm(iri) {
  const known = abbreviate(iri);
  if (known !== iri) return known;
  const ns = namespaceOf(iri);
  return ns && ns !== iri ? localName(iri, ns) : iri;
}

/** Roughly how wide a monospace label draws, in px. */
const textWidth = (s, px) => Math.ceil(String(s).length * px * 0.61);

/** A graph's place in its lifecycle, as one word the stage colours by. */
export function lifecycle(g, verdict = null) {
  if (g.locked) return "locked";
  // The engine's last validation decides; the console's own ledger only when it has none.
  if (verdict?.state === "bad") return "failing";
  if (verdict?.state === "ok") return "validated";
  if (verdict) return "judged";
  if (g.state === "validated") return "validated";
  if (g.materialization && g.materialization !== "never") return "materialized";
  if (g.asserted > 0) return "ingested";
  return "empty";
}

/** Every namespace a name sits in, shortest first: `urn:a:b:c` → `urn:a:`, `urn:a:b:`. */
export function prefixesOf(iri) {
  const out = [];
  const scheme = /^[a-z][a-z0-9+.-]*:(\/\/)?/i.exec(iri)?.[0].length ?? 0;
  for (let i = scheme; i < iri.length - 1; i++) {
    const c = iri[i];
    if (c === ":" || c === "/" || c === "#") out.push(iri.slice(0, i + 1));
  }
  return out;
}

/**
 * The namespaces that gather graphs: one for every namespace holding two or more of `iris`,
 * where no deeper namespace holds exactly the same ones (a chain collapses into its deepest).
 * `parentOf(name)` is the deepest such namespace a name sits in. Graph mode's catalog draws them
 * as hubs; Records groups its collections by them.
 */
export function namespaceHubs(iris) {
  const under = new Map();
  for (const iri of iris) for (const p of prefixesOf(iri)) under.set(p, (under.get(p) || 0) + 1);
  const hubs = new Set();
  for (const [p, n] of under) {
    if (n < 2) continue;
    const deeper = [...under].some(([q, m]) => q !== p && q.startsWith(p) && m === n);
    if (!deeper) hubs.add(p);
  }
  const parentOf = (name) => {
    let best = null;
    for (const h of hubs) if (h !== name && name.startsWith(h) && (!best || h.length > best.length)) best = h;
    return best;
  };
  return { hubs, under, parentOf };
}

/**
 * The catalog as a tree: the door at the root, a box for every namespace that gathers two or
 * more graphs (a chain of namespaces holding the same graphs collapses into its deepest one),
 * and each graph under the deepest namespace it belongs to.
 */
export const OPEN_UP_TO = 12;

// A box is as wide as its (shortened) label and value, within limits.
export function sizeNodes(nodes) {
  for (const n of nodes) {
    // A name is cut in the middle (its start and its end both say something); a literal, which
    // reads like a sentence, at the end.
    const label = n.label.length <= 30 ? n.label
      : n.role === "lit" ? `${n.label.slice(0, 28).trimEnd()}…"`
      : `${n.label.slice(0, 12)}…${n.label.slice(-16)}`;
    n.short = label;
    n.w = Math.max(n.kind === "graph" ? 104 : 120, Math.min(250, 26 + textWidth(label, n.kind === "door" ? 12 : 11) + textWidth(n.val, 10) + 12));
    // A level's centre box says what the level holds (or that it is empty): its line is read whole.
    if (n.kind === "door" && n.sub) n.w = Math.max(n.w, Math.min(250, 28 + textWidth(n.sub, 9)));
    const room = Math.floor((n.w - 28) / (9 * 0.61));
    n.subShort = n.sub && n.sub.length > room ? shortenMiddle(n.sub, room) : n.sub;
  }
  return nodes;
}

/** The graphs a namespace gathers, biggest first (the same rule the catalog groups by). */
export function graphsUnder(graphs, ns) {
  return graphs.filter((g) => prefixesOf(g.iri).includes(ns)).sort((a, b) => (b.asserted || 0) - (a.asserted || 0));
}

export function catalogModel(graphs, door, opened = new Set(), closed = new Set(), keepOpen = null, imports = [], { verdicts = null, relations = [] } = {}) {
  const nodes = [];
  const edges = [];
  const doorId = "door";
  nodes.push({ id: doorId, kind: "door", label: door?.door || "pgrdf", sub: door?.engine ? `pgRDF ${door.engine.version}` : "", val: "", w: 0, h: 38 });

  const { hubs, under, parentOf } = namespaceHubs(graphs.map((g) => g.iri));
  // A namespace of more than OPEN_UP_TO graphs starts closed: one box with its count until it
  // is opened. Whatever holds `keepOpen` (the selected graph) stays open.
  const isOpen = (h) => (opened.has(h) || (keepOpen && keepOpen.startsWith(h))) || (!closed.has(h) && under.get(h) <= OPEN_UP_TO);
  const shown = (name) => {
    for (const h of hubs) if (h !== name && name.startsWith(h) && !isOpen(h)) return false;
    return true;
  };
  const sums = new Map();
  for (const g of graphs) for (const p of prefixesOf(g.iri)) if (hubs.has(p)) sums.set(p, (sums.get(p) || 0) + (g.asserted || 0));
  for (const h of [...hubs].sort((a, b) => a.length - b.length)) {
    if (!shown(h)) continue;
    const parent = parentOf(h);
    const id = `ns:${h}`;
    const open = isOpen(h);
    nodes.push({
      id, kind: "ns", label: parent ? h.slice(parent.length) : h, sub: `${under.get(h)} graphs${open ? "" : " · closed"}`,
      val: compactCount(sums.get(h) || 0), w: 0, h: 34, ns: h, count: under.get(h), open, state: open ? "open" : "closed",
    });
    edges.push({ id: `${parent ? `ns:${parent}` : doorId}>${id}`, from: parent ? `ns:${parent}` : doorId, to: id });
  }
  for (const g of graphs) {
    if (!shown(g.iri)) continue;
    const parent = parentOf(g.iri);
    const id = `g:${g.iri}`;
    const state = lifecycle(g, verdicts?.get(g.iri));
    const inferred = g.inferred || 0;
    const sub = [state, g.materialization === "stale" ? "stale" : "", inferred ? `${compactCount(inferred)} inferred` : ""].filter(Boolean).join(" · ");
    nodes.push({
      id, kind: "graph", iri: g.iri, label: parent ? localName(g.iri, parent) : g.iri, sub,
      val: compactCount(g.asserted || 0), w: 0, h: 30, state, graph: g,
      inf: inferred ? inferred / Math.max(1, (g.asserted || 0) + inferred) : 0, stale: g.materialization === "stale",
    });
    edges.push({ id: `${parent ? `ns:${parent}` : doorId}>${id}`, from: parent ? `ns:${parent}` : doorId, to: id });
  }
  // owl:imports between graphs, dashed, drawn but not pulling on the layout. A graph hidden in
  // a closed namespace is stood in for by the outermost closed namespace that holds it.
  const boxOf = (iri) => {
    if (shown(iri)) return `g:${iri}`;
    let outer = null;
    for (const h of hubs) if (h !== iri && iri.startsWith(h) && !isOpen(h) && (!outer || h.length < outer.length)) outer = h;
    return outer ? `ns:${outer}` : null;
  };
  const drawn = new Set();
  for (const { from, to } of imports) {
    const a = boxOf(from);
    const b = boxOf(to);
    if (!a || !b || a === b || drawn.has(`${a}>${b}`)) continue;
    drawn.add(`${a}>${b}`);
    edges.push({ id: `imp:${a}>${b}`, from: a, to: b, kind: "imports", soft: true, label: "owl:imports" });
  }
  // What the engine recorded: data → the shapes that judged it (in the verdict's colour), and
  // source → a graph carved, copied or moved from it. Drawn like imports: no pull on the layout.
  let rels = 0;
  for (const r of relations) {
    const a = boxOf(r.from);
    const b = boxOf(r.to);
    const id = `rel:${r.kind}:${a}>${b}`;
    if (!a || !b || a === b || drawn.has(id)) continue;
    drawn.add(id);
    rels += 1;
    const kind = r.kind === "validated" ? `judged ${r.state === "ok" ? "ok" : r.state === "bad" ? "bad" : "unknown"}` : "derived";
    const title = r.kind === "validated"
      ? `validated against ${r.to}: ${r.state === "ok" ? "conforms" : r.state === "bad" ? `fails${r.results != null ? ` (${r.results} results)` : ""}` : "no verdict recorded"}`
      : `${r.to} was ${r.kind} from ${r.from}`;
    edges.push({ id, from: a, to: b, kind, soft: true, title });
  }
  // A graph's bar: its size against the largest graph, on a log scale.
  const most = Math.log10(Math.max(10, ...graphs.map((g) => g.asserted || 0)));
  for (const n of nodes) {
    if (n.kind === "graph") n.size = Math.log10(Math.max(1, n.graph.asserted || 0)) / most;
  }
  sizeNodes(nodes);
  return { key: `catalog:${graphs.length}:${nodes.length}:${nodes.map((n) => n.id).join("|").length}:${drawn.size}:${rels}`, nodes, edges };
}

/**
 * Semantic zoom on the catalog, after a zoom comes to rest: near (k ≥ 0.9) the closed
 * namespace nearest the middle of the view opens, if it is close enough to be what you are
 * looking at and you did not close it yourself; far (k < 0.42) the ones opened this way close.
 */
export function zoomPick(nodes, pos, centre, k, userClosed = new Set()) {
  if (k >= 0.9) {
    let best = null;
    let bd = Infinity;
    for (const n of nodes) {
      if (n.kind !== "ns" || n.open || userClosed.has(n.ns)) continue;
      const p = pos?.get(n.id);
      if (!p) continue;
      const d = Math.hypot(p.x - centre.x, p.y - centre.y);
      if (d < bd) { bd = d; best = n; }
    }
    return best && bd * k < 160 ? { open: best.ns } : {};
  }
  return k < 0.42 ? { closeAll: true } : {};
}
