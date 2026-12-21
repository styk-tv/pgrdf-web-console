// Every network read Records makes, in one place. Read-only: queries, the inventory, the stored
// verdicts, a collection's acts, and its summary (counted on the server only when asked).
import * as API from "../lib/api.js";
import { outcomeLine } from "../lib/lib.js";
import { heldClasses } from "../graph/drill.js";
import { HOME_READS } from "./sparql.js";
import { shapeQueries, layersFrom } from "../lib/shacl.js";
import { cutAt, workedOutFrom } from "./home-state.js";
import { isIdentifier } from "./collection.js";

export const SUMMARY_TOP = 60;
// The server keeps a collection's glance to its 5 biggest types (SHAPE_TOP).
export const GLANCE_TOP = 5;

/** The inventory: every collection with its counts, state and freshness. */
export async function readCollections(signal) {
  const o = await API.graphs(signal);
  if (o?.outcome !== "result") throw new Error(outcomeLine(o));
  return o.data.graphs || [];
}

/** The stored checks, as graph mode reads them. */
export async function readVerdicts(signal) {
  const o = await API.relations(signal);
  return o?.outcome === "result" ? o.data : null;
}

/** The home reads, all at once, each yielded as it lands (with its time and question). */
export const readHome = (signal) => readEach(HOME_READS, signal);

/** Reads ({ key, what, query }) all at once, each yielded as it lands (with its time and question). */
export async function* readEach(list, signal) {
  const pending = new Map(list.map((r) => {
    const t0 = performance.now();
    const p = API.call("query", { query: r.query, limit_rows: 5000, timeout_s: 20 }, signal)
      .then((o) => (o?.outcome === "result" ? { rows: o.data?.rows || [] } : { error: outcomeLine(o) }))
      .catch((e) => ({ error: String(e?.message || e) }))
      .then((x) => ({ ...x, key: r.key, what: r.what, ms: performance.now() - t0, query: r.query }));
    return [r.key, p];
  }));
  while (pending.size) {
    const done = await Promise.race(pending.values());
    pending.delete(done.key);
    yield done;
  }
}

/** A collection's summary of types: the one held (never computed here), or a fresh count. */
export async function readSummary(iri, { count = false, signal } = {}) {
  if (count) {
    const o = await API.shape(iri, "classes", { top: SUMMARY_TOP, signal });
    if (o?.outcome !== "result") throw new Error(outcomeLine(o));
    return cutAt(heldClasses({ state: "cached", classes: { rows: o.data.rows, computed_at: o.data.computed_at || null } }, SUMMARY_TOP), SUMMARY_TOP);
  }
  const o = await API.glance(iri, signal);
  return o?.outcome === "result" ? cutAt(heldClasses(o.data?.shape, SUMMARY_TOP), GLANCE_TOP) : null;
}

/** When the derived facts were last worked out: the newest materialize among the last 30 acts
 *  (null: none among them; undefined: the acts did not answer). */
export async function lastWorkedOut(iri, signal) {
  return workedOutFrom(await API.acts(iri, { max: 30, signal }));
}

/** Changes to the inventory, as they happen (the collections named, or null). Returns the unsubscribe. */
export const onChange = (fn) => API.events(fn);

/** A type's field profile in one collection (S1): `{profile, ms}`, the profile `{error}` when refused. */
export async function readFields(collection, type, { force = false, signal } = {}) {
  const t0 = performance.now();
  try {
    const o = await API.fields(collection, type, { force, signal });
    const ms = performance.now() - t0;
    return o?.outcome === "result" ? { profile: o.data, ms } : { profile: { error: outcomeLine(o) }, ms };
  } catch (e) {
    return { profile: { error: String(e?.message || e) }, ms: performance.now() - t0 };
  }
}

/** The reads of every rule in `collections` (three each), keyed by collection. */
export const ruleReads = (collections) => collections.flatMap((g) => shapeQueries(g).map((q) => ({ key: `${q.key} ${g}`, what: `the rules in ${g}: ${q.label}`, query: q.sparql, g })));

/** The rules aimed at `type` from the answers of ruleReads: `[{collection, property}]`. */
export function rulesFor(type, asked, answers) {
  const out = [];
  for (const g of [...new Set(asked.map((r) => r.g))]) {
    const mine = asked.filter((r) => r.g === g);
    const { shapes } = layersFrom(...mine.map((r) => answers[r.key] ?? []));
    // A node shape is its own rule only as an RDFS class too: the engine applies no other
    // (a node shape alone, or one that is an OWL class, declares no target to it).
    const rdfsClass = new Set(mine.filter((r) => r.key.startsWith("types ")).flatMap((r) => answers[r.key] ?? [])
      .filter((x) => x.class === RDFS_CLASS).map((x) => x.shape));
    const aims = (s) => (s.targets || []).some((t) => (t.kind === "class" || t.kind === "node") && t.value === type && (!t.implicit || rdfsClass.has(s.iri)));
    for (const s of shapes) {
      if (s.deactivated || !aims(s)) continue;
      for (const property of s.properties || []) if (!property.deactivated && property.predicate) out.push({ collection: g, property });
    }
  }
  return out;
}

const RDFS_CLASS = "http://www.w3.org/2000/01/rdf-schema#Class";

/** At most this many collections' rules are read for one type, like its definers. */
export const RULES_MAX = 6;

/**
 * The collections whose rules aim at a type (from the explicit and the implicit reads): the
 * first RULES_MAX to read, and how many more were found but not read.
 */
export function ruleCollections(explicit, implicit) {
  const all = [...new Set([...(explicit || []), ...(implicit || [])].map((x) => x.g).filter(isIdentifier))];
  return { read: all.slice(0, RULES_MAX), more: Math.max(0, all.length - RULES_MAX) };
}
