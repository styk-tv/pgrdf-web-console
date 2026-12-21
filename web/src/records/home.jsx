import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { shortenMiddle } from "../lib/lib.js";
import { relationsIndex, verdictOf, ago } from "../graph/relations.js";
import { HOME_READS } from "./sparql.js";
import { homeRows, homeGroups, narrowGroups, selectedFrom, recordTypes, tailOf } from "./collections.js";
import { plural } from "../lib/meaning.js";
import { readCollections, readVerdicts, readHome, readSummary, lastWorkedOut, onChange } from "./reads.js";
import { notReadLine, keepGroupOpen, clampCursor, inventoryAfter, dropChanged } from "./home-state.js";

const BIG = 1_000_000;
const NOT_COUNTED = "records: not counted yet";

// The stored check per collection: the engine's own record (it keeps the state of the derived
// facts at the time of the check).
function verdictsFrom(data) {
  const index = relationsIndex(data);
  const out = new Map();
  for (const iri of index.keys()) { const v = verdictOf(index, iri); if (v) out.set(iri, v); }
  return out;
}

function writeSelection(iri, trailGraph) {
  const params = new URLSearchParams(location.search);
  // Text mode's focus belongs to the collection it was set in.
  if (params.get("graph") !== iri) params.delete("focus");
  iri ? params.set("graph", iri) : params.delete("graph");
  // A trail that stands in another collection would send graph mode there: it goes.
  if (trailGraph && trailGraph !== iri) { params.delete("at"); params.delete("sel"); }
  const q = params.toString();
  history.replaceState(history.state, "", `${location.pathname}${q ? `?${q}` : ""}${location.hash}`);
}

/** The collections home: every collection in plain words. */
export function Home({ go }) {
  const [graphs, setGraphs] = useState(null);
  const [failed, setFailed] = useState(null);
  const [note, setNote] = useState(null);
  const [run, setRun] = useState(0);
  const [reads, setReads] = useState({});
  const [timings, setTimings] = useState([]);
  const [verdicts, setVerdicts] = useState(new Map());
  const [summaries, setSummaries] = useState(new Map());
  const [worked, setWorked] = useState(new Map());
  const [counting, setCounting] = useState(null);
  const [selected, setSelected] = useState(null);
  const [filter, setFilter] = useState("");
  const [folds, setFolds] = useState(new Map());
  const [cursor, setCursor] = useState(0);
  const filterRef = useRef(null);
  const listRef = useRef(null);
  const trailGraph = useRef(null);
  const had = useRef(null);
  const loading = useRef(null);
  const again = useRef(null);
  had.current = graphs;

  // The inventory, again whenever it changes. A newer read cancels the one before it; a failed
  // one keeps the list that was there and says so.
  const loadGraphs = useCallback(() => {
    loading.current?.abort();
    const ac = new AbortController();
    loading.current = ac;
    readCollections(ac.signal).then((list) => ({ graphs: list }), (e) => ({ error: String(e?.message || e) })).then((got) => {
      if (ac.signal.aborted) return;
      const r = inventoryAfter(had.current, got);
      setGraphs(r.graphs); setFailed(r.failed); setNote(r.note);
    });
    readVerdicts(ac.signal).then((d) => !ac.signal.aborted && d && setVerdicts(verdictsFrom(d)), () => {});
  }, []);
  useEffect(() => {
    loadGraphs();
    // A change makes what was read about the collections it names out of date: their counts and
    // dates are forgotten, the list is read again, and the home reads run again once it settles.
    const off = onChange((changed) => {
      setSummaries((m) => dropChanged(m, changed));
      setWorked((m) => dropChanged(m, changed));
      loadGraphs();
      clearTimeout(again.current);
      again.current = setTimeout(() => setRun((n) => n + 1), 2000);
    });
    return () => { loading.current?.abort(); clearTimeout(again.current); off?.(); };
  }, [loadGraphs]);

  // The home reads, each painted as it lands (what was read before stays until its new answer).
  useEffect(() => {
    const ac = new AbortController();
    setTimings([]);
    (async () => {
      for await (const r of readHome(ac.signal)) {
        if (ac.signal.aborted) return;
        setReads((was) => ({ ...was, [r.key]: r.error ? { error: r.error } : r.rows }));
        setTimings((was) => [...was, r]);
      }
    })();
    return () => ac.abort();
  }, [run]);

  // Arriving with a collection in the address selects it.
  useEffect(() => {
    if (!graphs || selected) return;
    const iris = graphs.map((g) => g.iri);
    const from = selectedFrom(location.search, iris);
    trailGraph.current = selectedFrom(location.search.replace(/(^|&|\?)graph=[^&]*/g, "$1"), iris);
    if (from) setSelected(from);
  }, [graphs]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = useCallback((iri) => {
    setSelected(iri);
    writeSelection(iri, trailGraph.current);
    if (iri !== trailGraph.current) trailGraph.current = null;
  }, []);

  // What a selection needs: its summary if one is held, and when its derived facts were worked out.
  const row = graphs?.find((g) => g.iri === selected) || null;
  useEffect(() => {
    if (!row) return;
    const ac = new AbortController();
    if (!summaries.has(row.iri)) readSummary(row.iri, { signal: ac.signal }).then((s) => s && !ac.signal.aborted && setSummaries((m) => new Map(m).set(row.iri, s)), () => {});
    if (row.inferred && !worked.has(row.iri)) lastWorkedOut(row.iri, ac.signal).then((at) => at !== undefined && !ac.signal.aborted && setWorked((m) => new Map(m).set(row.iri, at)), () => {});
    return () => ac.abort();
  }, [row?.iri]); // eslint-disable-line react-hooks/exhaustive-deps

  const count = useCallback(async (iri) => {
    setCounting(iri);
    try {
      const s = await readSummary(iri, { count: true });
      setSummaries((m) => new Map(m).set(iri, s));
    } catch (e) {
      setSummaries((m) => new Map(m).set(iri, { state: "failed", rows: [], error: String(e?.message || e) }));
    } finally {
      setCounting(null);
    }
  }, []);

  const rows = useMemo(() => (graphs ? homeRows(graphs, reads, verdicts, summaries) : []), [graphs, reads, verdicts, summaries]);
  const groups = useMemo(() => narrowGroups(homeGroups(rows), filter), [rows, filter]);
  const shownCount = groups.reduce((n, g) => n + g.rows.length, 0);
  const isOpen = (g) => !!filter.trim() || g.rows.some((r) => r.iri === selected) || (folds.get(g.label) ?? g.open);
  const items = useMemo(() => {
    const out = [];
    for (const g of groups) {
      out.push({ kind: "group", key: `g:${g.label}`, group: g });
      if (isOpen(g)) for (const r of g.rows) out.push({ kind: "row", key: r.iri, row: r });
    }
    return out;
  }, [groups, folds, selected, filter]); // eslint-disable-line react-hooks/exhaustive-deps
  const pending = HOME_READS.length - Object.keys(reads).length;

  // Keep the cursor on the selected row when one is chosen from outside the list.
  useEffect(() => {
    const i = items.findIndex((it) => it.kind === "row" && it.row.iri === selected);
    if (i < 0) return;
    setCursor(i);
    requestAnimationFrame(() => listRef.current?.querySelectorAll("[data-item]")[i]?.scrollIntoView({ block: "nearest" }));
  }, [selected, items.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps

  const active = clampCursor(cursor, items.length);
  const focusItem = (i) => {
    const n = clampCursor(i, items.length);
    setCursor(n);
    listRef.current?.querySelectorAll("[data-item]")[n]?.focus();
  };
  const act = (it) => {
    if (!it) return;
    if (it.kind === "group") setFolds((m) => new Map(m).set(it.group.label, !isOpen(it.group)));
    else pick(it.row.iri === selected ? null : it.row.iri);
  };
  const onListKey = (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); focusItem(active + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); if (active === 0) filterRef.current?.focus(); else focusItem(active - 1); }
    else if (e.key === "Home") { e.preventDefault(); focusItem(0); }
    else if (e.key === "End") { e.preventDefault(); focusItem(items.length - 1); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); act(items[active]); }
    else if (e.key === "Escape") {
      e.preventDefault();
      // The row stays where it is (its group held open), so focus does not fall to the page.
      if (selected) { setFolds((m) => keepGroupOpen(m, groups, selected)); pick(null); } else filterRef.current?.focus();
    }
  };

  // "/" goes to the filter from anywhere in Records.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target?.closest?.("input, textarea, select, [contenteditable='true']")) return;
      e.preventDefault();
      filterRef.current?.focus();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

  if (failed) return <p className="r-note">The collections could not be read: {failed}</p>;
  if (!graphs) return <p className="r-reading r-beat">Reading the collections…</p>;

  const sel = rows.find((r) => r.iri === selected) || null;
  return (
    <div className={"r-home" + (sel ? " has-detail" : "")}>
      <div className="r-list-col">
        <div className="r-filter">
          <input ref={filterRef} type="search" value={filter} placeholder="filter collections ( / )" aria-label="filter collections by name"
            onChange={(e) => { setFilter(e.target.value); setCursor(0); }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") { e.preventDefault(); focusItem(0); }
              else if (e.key === "Escape") { e.preventDefault(); if (filter) setFilter(""); else focusItem(active); }
            }}/>
          <span className="r-count">{shownCount === rows.length ? `${rows.length} collections` : `${shownCount} of ${rows.length} collections`}</span>
        </div>
        {note && <p className="r-warn r-note-line" role="status">{note}</p>}
        {pending > 0 && <p className="r-reading r-beat">reading what each holds… {HOME_READS.length - pending} of {HOME_READS.length}</p>}
        {notReadLine(reads) && <p className="r-warn r-note-line" role="status">{notReadLine(reads)}</p>}
        <div ref={listRef} className="r-list" role="listbox" aria-label="collections" onKeyDown={onListKey}>
          {items.map((it, i) => it.kind === "group" ? (
            <div key={it.key} data-item role="option" aria-selected={false} aria-expanded={isOpen(it.group)} tabIndex={i === active ? 0 : -1}
              className="r-group" onClick={() => { setCursor(i); act(it); }}>
              <span className="r-chev" aria-hidden="true">{isOpen(it.group) ? "▾" : "▸"}</span>
              <span className="r-ns">{it.group.label}</span>
              <span className="r-gcount">{it.group.rows.length === 1 ? "1 collection" : `${it.group.rows.length} collections`}</span>
            </div>
          ) : (
            <div key={it.key} data-item role="option" aria-selected={it.row.iri === selected} tabIndex={i === active ? 0 : -1}
              className={"r-row" + (it.row.iri === selected ? " on" : "")} onClick={() => { setCursor(i); act(it); }}>
              <div className="r-name">{it.row.name}</div>
              <div className="r-id">{shortenMiddle(it.row.iri, 88)}</div>
              <div className="r-holds">{it.row.holds.join(" · ")}</div>
              <div className="r-facts">{it.row.size} · {it.row.state} · {it.row.check}</div>
            </div>
          ))}
        </div>
      </div>
      {sel && (
        <Detail row={sel} graph={row} summary={summaries.get(sel.iri)} worked={worked.get(sel.iri)} counting={counting === sel.iri}
          count={count} go={go} close={() => pick(null)} timings={timings} total={rows.length}
          pickRules={(iri) => graphs.some((g) => g.iri === iri) && pick(iri)} rulesIri={verdicts.get(sel.iri)?.other_iri}/>
      )}
    </div>
  );
}

function Detail({ row, graph, summary, worked, counting, count, go, close, timings, total, pickRules, rulesIri }) {
  const held = summary && (summary.state === "cached" || summary.state === "stale");
  // A whole summary: counted, and not cut at its biggest types.
  const whole = held && !summary.cut;
  const types = held ? recordTypes(summary.rows) : [];
  return (
    <section className="r-detail" aria-label={`about ${row.name}`}>
      <button className="r-close" onClick={close} title="close (Esc)" aria-label="close">×</button>
      <h2>{row.name}</h2>
      <p className="r-id">{row.iri}</p>
      <dl>
        <dt>holds</dt>
        <dd>
          {row.holds.filter((h) => whole || h !== NOT_COUNTED).map((h) => <div key={h}>{h}</div>)}
          {whole && !types.length && graph?.asserted > 0 && <div className="r-dim">no records of its own</div>}
          {held && (types.length > 1 || (summary.cut && types.length > 0)) && (
            <ul className="r-types" aria-label="its records by type">
              {types.slice(0, 12).map((t) => <li key={t.iri}><span>{tailOf(t.iri)}</span><span className="r-dim">{plural(t.n, "record")}</span></li>)}
            </ul>
          )}
          {!whole && graph?.asserted > 0 && (
            summary?.state === "failed" ? <div className="r-warn">Counting its records stopped: {summary.error}</div>
            : summary?.state === "computing" || counting ? <div className="r-beat">counting its records…</div>
            : (
              <div className="r-ask">{held ? `Only its ${summary.rows.length} biggest types are counted.` : "Its records are not counted yet."}{" "}
                <button className="r-btn" onClick={() => count(row.iri)}>
                  {held ? "count them all" : "count them"}{graph.asserted > BIG ? ` (reads all ${Number(graph.asserted).toLocaleString("en")} facts once)` : ""}
                </button>
              </div>
            )
          )}
        </dd>
        <dt>size</dt><dd>{row.size}</dd>
        <dt>state</dt>
        <dd>{row.state}{graph?.inferred > 0 && worked !== undefined && <div className="r-dim">{worked ? `worked out ${ago(worked)}` : "worked out before its last 30 changes"}</div>}</dd>
        <dt>last check</dt>
        <dd>{row.check}{rulesIri && rulesIri !== row.iri && <div><button className="r-link" onClick={() => pickRules(rulesIri)}>show the rules it was checked against</button></div>}</dd>
      </dl>
      <p className="r-go">
        <button className="r-btn" onClick={() => go("graph")}>see it in graph ⇄</button>
        <button className="r-btn" onClick={() => go("text")}>open in text ⇄</button>
      </p>
      <details className="r-evidence">
        <summary>How this was read: {HOME_READS.length} reads across all {total} collections</summary>
        <ol>
          {HOME_READS.map((r) => {
            const t = timings.find((x) => x.key === r.key);
            return (
              <li key={r.key}>
                <div>{r.what} — {t ? (t.error ? `not read: ${t.error}` : `${(t.ms / 1000).toFixed(2)} s · ${t.rows.length} rows`) : "reading…"}</div>
                <pre>{r.query}</pre>
              </li>
            );
          })}
        </ol>
      </details>
    </section>
  );
}
