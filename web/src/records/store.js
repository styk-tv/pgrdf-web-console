// What Records holds about every collection — the inventory, the stored checks and the home reads —
// read once and kept fresh for every level: a change reads the list again at once and the home
// reads again 2 s after the last change; a newer read of the list cancels the older one; a failed
// one keeps the list and says so. Nothing is read until someone listens.
import { useSyncExternalStore } from "react";
import { relationsIndex, verdictOf } from "../graph/relations.js";
import { HOME_READS } from "./sparql.js";
import { collectionNames } from "./collections.js";
import { inventoryAfter } from "./home-state.js";
import * as reads from "./reads.js";

const AGAIN_MS = 2000;

// The stored check per collection: the engine's own record (it keeps the state of the derived
// facts at the time of the check).
export function verdictsFrom(data) {
  const index = relationsIndex(data);
  const out = new Map();
  for (const iri of index.keys()) { const v = verdictOf(index, iri); if (v) out.set(iri, v); }
  return out;
}

const plainNames = (graphs, homeReads) => new Map([...collectionNames(graphs, homeReads)].map(([iri, n]) => [iri, n.name]));

/** A store over `io` ({ readCollections, readVerdicts, readHome, onChange, later }). */
export function createRecordsStore(io) {
  let state = {
    graphs: null, reads: {}, timings: [], verdicts: new Map(), names: new Map(),
    note: null, failed: null, pending: HOME_READS.length, total: HOME_READS.length,
  };
  const listeners = new Set();
  const changed = new Set();
  let loading = null;
  let homeRun = null;
  let cancelAgain = null;
  let offChange = null;

  const set = (patch) => {
    const next = { ...state, ...patch };
    if ("graphs" in patch || "reads" in patch) next.names = plainNames(next.graphs, next.reads);
    next.pending = HOME_READS.filter((r) => !(r.key in next.reads)).length;
    state = next;
    for (const fn of listeners) fn();
  };

  function loadGraphs() {
    loading?.abort();
    const ac = new AbortController();
    loading = ac;
    io.readCollections(ac.signal).then((list) => ({ graphs: list }), (e) => ({ error: String(e?.message || e) })).then((got) => {
      if (ac.signal.aborted) return;
      const r = inventoryAfter(state.graphs, got);
      set({ graphs: r.graphs, failed: r.failed, note: r.note });
    });
    io.readVerdicts(ac.signal).then((d) => !ac.signal.aborted && d && set({ verdicts: verdictsFrom(d) }), () => {});
  }

  // Each home read is painted as it lands; what was read before stays until its new answer.
  async function runHome() {
    homeRun?.abort();
    const ac = new AbortController();
    homeRun = ac;
    set({ timings: [] });
    for await (const r of io.readHome(ac.signal)) {
      if (ac.signal.aborted) return;
      set({ reads: { ...state.reads, [r.key]: r.error ? { error: r.error } : r.rows }, timings: [...state.timings, r] });
    }
  }

  function start() {
    loadGraphs();
    runHome();
    offChange = io.onChange((names) => {
      for (const fn of changed) fn(names);
      loadGraphs();
      cancelAgain?.();
      cancelAgain = io.later(runHome, AGAIN_MS);
    });
  }

  function stop() {
    loading?.abort();
    homeRun?.abort();
    cancelAgain?.();
    offChange?.();
    loading = homeRun = cancelAgain = offChange = null;
  }

  return {
    get: () => state,
    subscribe(fn) {
      listeners.add(fn);
      if (listeners.size === 1) start();
      return () => {
        listeners.delete(fn);
        if (!listeners.size) stop();
      };
    },
    /** `fn(names)` on every change to the collections (the ones it names, or null: any). */
    onChanged(fn) {
      changed.add(fn);
      return () => changed.delete(fn);
    },
  };
}

const later = (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); };
export const records = createRecordsStore({ ...reads, later });

/** Records' shared state: { graphs, reads, timings, verdicts, names, note, failed, pending, total }. */
export const useRecords = () => useSyncExternalStore(records.subscribe, records.get);
