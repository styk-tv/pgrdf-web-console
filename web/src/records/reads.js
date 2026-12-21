// Every network read Records makes, in one place. Read-only: queries, the inventory, the stored
// verdicts, a collection's acts, and its summary (counted on the server only when asked).
import * as API from "../lib/api.js";
import { outcomeLine } from "../lib/lib.js";
import { heldClasses } from "../graph/drill.js";
import { HOME_READS } from "./sparql.js";
import { cutAt, workedOutFrom } from "./home-state.js";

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
      .then((x) => ({ ...x, key: r.key, ms: performance.now() - t0, query: r.query }));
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
