// The home's small rules about what it may still claim: a summary cut at its biggest types, a
// read that was not answered, a date that was never read, a reload that failed, a change that
// makes what was read out of date. Kept apart from home.jsx so each has a test.
import { HOME_READS } from "./sparql.js";

/** A summary whose rows came back full (as many as asked) may have more past the cut. */
export function cutAt(held, top) {
  if (!held) return held;
  return { ...held, cut: (held.rows?.length || 0) >= top };
}

/** One sentence for the reads that were not answered, or null when every landed read was. */
export function notReadLine(reads) {
  const missed = HOME_READS.filter((r) => reads?.[r.key]?.error).map((r) => r.what);
  return missed.length ? `Not read, so left out of every row: ${missed.join("; ")}.` : null;
}

/** When the derived facts were worked out: a date, null when the acts answered without one, and
 *  undefined (not known) when there was no answer at all. */
export function workedOutFrom(o) {
  if (o?.outcome !== "result") return undefined;
  return (o.data?.acts || []).find((a) => a.act === "materialize")?.at ?? null;
}

/** The folds with the selected collection's group held open. */
export function keepGroupOpen(folds, groups, iri) {
  const g = groups.find((x) => x.rows.some((r) => r.iri === iri));
  return g ? new Map(folds).set(g.label, true) : folds;
}

/** A cursor that points at an item that is there. */
export const clampCursor = (cursor, n) => Math.max(0, Math.min(n - 1, cursor));

/** The list after a read of the inventory: an answer replaces it; a failure keeps what was there. */
export function inventoryAfter(had, got) {
  if (!got?.error) return { graphs: got.graphs, failed: null, note: null };
  if (had) return { graphs: had, failed: null, note: `The list may be out of date: reading it again failed (${got.error}).` };
  return { graphs: null, failed: got.error, note: null };
}

/** A map without the collections a change names; all of it when the change names none. */
export function dropChanged(map, changed) {
  if (!Array.isArray(changed)) return new Map();
  if (!changed.some((iri) => map.has(iri))) return map;
  return new Map([...map].filter(([iri]) => !changed.includes(iri)));
}
