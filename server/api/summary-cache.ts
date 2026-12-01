// The summary cache: top classes and top predicates per graph, kept in memory only.
//
// An entry is trusted for exactly one set of triples. pgRDF names that set with three
// facts of the graph's inventory row, read while its counts are verified: the graph id,
// the stamp of when its count was last set anew, and its change sequence. The stamp is
// what covers a restore from a dump and a graph id that is dropped and bound again, where
// the change sequence starts over.

import type { ContentKey, ShapePart } from '../../core/index.ts';

export type PartRows = Array<[term: string, count: number]>;
export interface CachedPart { rows: PartRows; computed_at: string }
export interface Summary {
  state: 'cached' | 'stale' | 'absent';
  change_seq?: number;
  classes?: CachedPart;
  predicates?: CachedPart;
}

interface Entry {
  counts_scanned_at: string | null;
  change_seq: number;
  parts: Partial<Record<ShapePart, CachedPart>>;
}

export interface SummaryCache {
  lookup(key: ContentKey): Summary;
  /** Returns false, and stores nothing, for a key that cannot be trusted. */
  store(key: ContentKey, part: ShapePart, rows: PartRows, computedAt: string): boolean;
}

export function createSummaryCache({ maxEntries = 500 }: { maxEntries?: number } = {}): SummaryCache {
  const entries = new Map<number, Entry>();   // insertion order is age: the first key is the oldest
  const same = (e: Entry, k: ContentKey) => e.counts_scanned_at === k.counts_scanned_at && e.change_seq === k.change_seq;

  return {
    lookup(key) {
      const e = entries.get(key.graph_id);
      if (!e) return { state: 'absent' };
      return { state: key.verified && same(e, key) ? 'cached' : 'stale', change_seq: e.change_seq, ...e.parts };
    },

    store(key, part, rows, computedAt) {
      if (!key.verified) return false;
      let e = entries.get(key.graph_id);
      if (!e || !same(e, key)) {
        // Other content than what is held: nothing computed for the old content stays beside it.
        e = { counts_scanned_at: key.counts_scanned_at, change_seq: key.change_seq, parts: {} };
        entries.delete(key.graph_id);
        entries.set(key.graph_id, e);
      }
      e.parts[part] = { rows, computed_at: computedAt };
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value as number);
      return true;
    },
  };
}
