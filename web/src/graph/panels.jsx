import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { pressKeys } from "./press.js";
import * as LIB from "../lib/lib.js";
import { Icon } from "../shell/icons.jsx";
import { lifecycle, shortTerm } from "./model.js";
import { save, toCsv } from "./export.js";
import { EXPAND_PER_PRED } from "./drill.js";
import { nextCell, viewRows } from "./rows.js";

// The panels of graph mode. Each is a body only; the frame gives it a header and a fold.

const LED = { ingested: "cool", materialized: "teal", validated: "ok", failing: "bad", judged: "ask", locked: "warn", empty: "ring" };
const ago = (iso) => {
  if (!iso) return "—";
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
};
const copy = (text, toast) => {
  navigator.clipboard?.writeText(text).then(() => toast?.("copied", "ok"), () => toast?.("the browser refused the clipboard", "bad"));
};

export function GraphsPanel({ graphs, selectedIri, onPick, filterRef, verdicts = null }) {
  const [filter, setFilter] = useState("");
  const shown = useMemo(() => graphs.filter((g) => LIB.matches(g.iri, filter)), [graphs, filter]);
  const rows = shown.slice(0, 400);
  // One Tab stop for the list: ↑/↓ (Home/End, PgUp/PgDn) move, ↵ or space selects.
  const list = useRef(null);
  const [at, setAt] = useState(0);
  const here = rows.findIndex((g) => g.iri === selectedIri);
  useEffect(() => { if (here >= 0) setAt(here); }, [here]);
  const focusAt = Math.min(at, Math.max(0, rows.length - 1));
  const move = (i) => {
    const n = Math.max(0, Math.min(rows.length - 1, i));
    setAt(n);
    list.current?.querySelectorAll("[role=option]")[n]?.focus();
  };
  const onListKey = (e) => {
    const i = focusAt;
    if (e.key === "ArrowDown") move(i + 1);
    else if (e.key === "ArrowUp") { if (i === 0) filterRef?.current?.focus(); else move(i - 1); }
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(rows.length - 1);
    else if (e.key === "PageDown") move(i + 10);
    else if (e.key === "PageUp") move(i - 10);
    else if ((e.key === "Enter" || e.key === " ") && rows[i]) onPick(rows[i].iri);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <>
      <input ref={filterRef} className="field" placeholder="filter graphs  ( / )" value={filter} onChange={(e) => setFilter(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && shown[0]) onPick(shown[0].iri);
          if (e.key === "Escape") { setFilter(""); e.currentTarget.blur(); }
          if (e.key === "ArrowDown" && rows.length) { e.preventDefault(); move(here >= 0 ? here : 0); }
        }}/>
      <div className="subh" style={{ marginTop: 6 }}>{shown.length === graphs.length ? `${graphs.length} graphs` : `${shown.length} of ${graphs.length}`}</div>
      <div role="listbox" aria-label="graphs" ref={list} onKeyDown={onListKey}>
      {rows.map((g, i) => {
        const state = lifecycle(g, verdicts?.get(g.iri));
        return (
          <div key={g.iri} role="option" aria-selected={g.iri === selectedIri} tabIndex={i === focusAt ? 0 : -1}
            className={"row click" + (g.iri === selectedIri ? " sel" : "")} onClick={() => { setAt(i); onPick(g.iri); }} title={`${g.iri}\n${state}`}>
            <div className="t">
              <span className={`led ${LED[state] || ""}`}/>
              <span className="name">{LIB.shortenMiddle(g.iri, 40)}</span>
              <span className="acc numf">{LIB.compactCount(g.asserted || 0)}</span>
            </div>
          </div>
        );
      })}
      </div>
      {shown.length > 400 && <div className="dim">… {shown.length - 400} more: narrow the filter</div>}
      {!graphs.length && <div className="dim">Reading the catalog…</div>}
      {graphs.length > 0 && !shown.length && <div className="dim">No graph name holds every word of “{filter}”.</div>}
    </>
  );
}

// The ready-made queries for what is in focus, grouped by what they ask about. The first nine
// are on keys 1–9 and in the top bar. A query that reads a whole large graph says so.
const SCOPE = { node: "about the term", class: "about the class", graph: "about the graph" };
export function QueriesPanel({ graphIri, classIri, termIri, items, onRun, running }) {
  if (!graphIri) return <div className="dim">Select a graph on the stage or in the list: its ready-made queries appear here and in the top bar (keys 1–9).</div>;
  const groups = ["node", "class", "graph"].map((scope) => [scope, items.filter((q) => q.scope === scope)]).filter(([, qs]) => qs.length);
  const about = { node: termIri, class: classIri, graph: graphIri };
  return (
    <>
      {groups.map(([scope, qs]) => (
        <React.Fragment key={scope}>
          <div className="subh" title={about[scope]}>{SCOPE[scope]} · {LIB.shortenMiddle(about[scope] || "", 26)}</div>
          {qs.map((q) => {
            const i = items.indexOf(q);
            return (
              <div key={q.key} className="row">
                <div className="t">
                  <span className="lab numf">{i < 9 ? i + 1 : "·"}</span>
                  <span className="name">{q.label}</span>
                  <button className={"btn" + (q.warning ? " heavy" : "")} disabled={running} onClick={() => onRun(q)} title={q.warning ? `⚠ ${q.warning}` : "run"}>
                    <Icon name="play" size={9}/>run
                  </button>
                </div>
                <small>{q.description}{q.warning ? <span className="warnc"> · {q.warning}</span> : null}</small>
              </div>
            );
          })}
        </React.Fragment>
      ))}
    </>
  );
}

// Everything the console knows about one agent. Where the name came from matters: a name
// from clientInfo is what the client said; from the User-Agent or the address, a guess.
const NAMED_BY = { clientInfo: "it said so (clientInfo)", "user-agent": "its User-Agent", unknown: "its address only" };
function AgentCard({ a }) {
  const tools = Object.entries(a.tool_calls || {}).sort((x, y) => y[1] - x[1]);
  return (
    <dl className="kv agent-card" onClick={(e) => e.stopPropagation()}>
      <dt>name</dt><dd>{a.name}{a.version ? ` ${a.version}` : ""}</dd>
      <dt>named by</dt><dd className={a.named_by === "clientInfo" ? "" : "warnc"}>{NAMED_BY[a.named_by] || a.named_by || "—"}</dd>
      <dt>protocol</dt><dd>{a.protocol_revision || "not said"}</dd>
      <dt>user agent</dt><dd>{a.user_agent || "—"}</dd>
      <dt>from</dt><dd>{a.remote || "—"}</dd>
      <dt>login</dt><dd>{a.sub || <span className="dim">logins off: no sub</span>}</dd>
      <dt>first seen</dt><dd>{a.first_seen ? `${new Date(a.first_seen).toLocaleTimeString()} · ${ago(a.first_seen)} ago` : "—"}</dd>
      <dt>last seen</dt><dd>{a.last_seen ? `${new Date(a.last_seen).toLocaleTimeString()} · ${ago(a.last_seen)} ago` : "—"}</dd>
      <dt>requests</dt><dd>{a.requests ?? 0}</dd>
      <dt>in flight</dt><dd className={a.in_flight ? "acc" : ""}>{a.in_flight ?? 0}</dd>
      <dt>refused</dt><dd className={a.refusals ? "warnc" : ""}>{a.refusals ?? 0}</dd>
      <dt>cancelled</dt><dd className={a.cancels ? "warnc" : ""}>{a.cancels ?? 0}</dd>
      <dt>faults</dt><dd className={a.faults ? "badc" : ""}>{a.faults ?? 0}</dd>
      <dt>tools</dt>
      <dd>{tools.length ? tools.map(([t, n]) => <div key={t}>{t.replace(/^pgrdf_/, "")} <span className="dim">× {n}</span></div>) : <span className="dim">no tool calls yet</span>}</dd>
      <dt>id</dt><dd className="dim">{a.id}</dd>
    </dl>
  );
}

export function McpPanel({ mcp, onSwitch, switching, toast }) {
  const [openAgent, setOpenAgent] = useState(null);
  if (!mcp) return <div className="dim">reading…</div>;
  if (mcp.error) return <div className="badc">{mcp.error}</div>;
  const d = mcp;
  const add = `claude mcp add --transport http pgrdf ${d.url}`;
  return (
    <>
      <div className="row" style={{ border: 0, padding: 0 }}>
        <div className="t">
          <span className={"big " + (d.exposed ? "acc" : "dim")}>{d.totals?.active_5m ?? 0}</span>
          <span className="name lab">agent{d.totals?.active_5m === 1 ? "" : "s"} active in the last 5 minutes</span>
        </div>
      </div>
      <div className="row" style={{ border: 0, paddingTop: 0 }}>
        <div className="acts">
          <button className={"btn" + (d.exposed ? " primary" : " danger") + (switching ? " busy" : "")} disabled={!d.switch?.allowed || switching}
            title={d.switch?.allowed ? `turn /mcp ${d.exposed ? "off" : "on"}` : d.switch?.reason || "not allowed from here"}
            onClick={() => onSwitch(!d.exposed)}>
            /mcp {d.exposed ? "on" : "off"}
          </button>
          <span className="dim">{d.totals?.requests ?? 0} requests · {d.totals?.tool_calls ?? 0} calls{d.totals?.in_flight ? <span className="acc"> · {d.totals.in_flight} running</span> : null}</span>
        </div>
      </div>
      <div className="subh" title="kept in memory, up to 256; a restart forgets them">seen since the console started · {d.agents?.length ?? 0}</div>
      {(d.agents || []).map((a) => (
        <div key={a.id} className={"row click" + (openAgent === a.id ? " sel" : "")} onClick={() => setOpenAgent((cur) => (cur === a.id ? null : a.id))}
          title="click for everything the console knows about this agent">
          <div className="t" {...pressKeys(() => setOpenAgent((cur) => (cur === a.id ? null : a.id)))} aria-expanded={openAgent === a.id}>
            <span className={`led ${a.in_flight ? "acc" : a.active ? "ok" : "ring"}`}/>
            <span className="name">{a.name}{a.version ? <span className="dim"> {a.version}</span> : null}</span>
            <span className="lab numf">{ago(a.last_seen)}</span>
          </div>
          <small>
            {a.protocol_revision || "revision ?"} · {a.tool_calls_total} call{a.tool_calls_total === 1 ? "" : "s"}
            {a.last_tool ? ` · last ${a.last_tool.replace(/^pgrdf_/, "")}` : ""}
            {a.refusals ? <span className="warnc"> · {a.refusals} refused</span> : null}
            {a.cancels ? <span className="warnc"> · {a.cancels} cancelled</span> : null}
            {a.sub ? ` · ${a.sub}` : ""}
          </small>
          {openAgent === a.id && <div onClick={(e) => e.stopPropagation()}><AgentCard a={a}/></div>}
        </div>
      ))}
      {!d.agents?.length && <div className="dim">No agent has called /mcp since the console started.</div>}
      <div className="subh">connect</div>
      <div className="row" style={{ border: 0 }}>
        <code className="url">{d.url}</code>
        <div className="acts">
          <button className="btn" onClick={() => copy(d.url, toast)}><Icon name="copy" size={9}/>url</button>
          <button className="btn" onClick={() => copy(add, toast)} title={add}><Icon name="copy" size={9}/>claude mcp add</button>
        </div>
      </div>
    </>
  );
}

export function DoorPanel({ door, totals }) {
  if (!door) return <div className="dim">reading…</div>;
  if (door.error) return <div className="badc">{door.error}</div>;
  const e = door.engine || {};
  return (
    <dl className="kv">
      <dt>door</dt><dd>{door.door} <span className="tag">{door.posture}</span></dd>
      <dt>engine</dt><dd className={e.citable ? "" : "warnc"}>pgRDF {e.version}{e.citable ? "" : " · not citable"}</dd>
      <dt>postgres</dt><dd>{(door.postgres || "").split(" ")[0]}</dd>
      <dt>role</dt><dd className={door.role?.verdict === "confirmed" ? "okc" : "badc"}>{door.role?.connected_as}</dd>
      <dt>floor</dt><dd className={door.floor?.met ? "" : "warnc"}>{door.floor?.required}{door.floor?.met ? " · met" : " · not met"}</dd>
      <dt>console</dt><dd>{door.core?.version}</dd>
      {totals && <>
        <dt>graphs</dt><dd>{LIB.fullCount(totals.graphs_total)}</dd>
        <dt>asserted</dt><dd>{LIB.fullCount(totals.asserted)}</dd>
        <dt>inferred</dt><dd>{LIB.fullCount(totals.inferred)}</dd>
        <dt>terms</dt><dd>{LIB.fullCount(totals.terms)}</dd>
      </>}
    </dl>
  );
}

export function CallsPanel({ calls }) {
  if (!calls.length) return <div className="dim">No calls yet.</div>;
  return calls.slice(0, 40).map((c) => (
    <div key={c.id} className="row">
      <div className="t">
        <span className={`led ${c.state === "running" ? "acc" : c.outcome === "refusal" ? "warn" : c.outcome === "fault" ? "bad" : "ok"}`}/>
        <span className="name">{c.capability}</span>
        <span className="tag">{c.via}</span>
        <span className="lab numf">{c.elapsed_ms != null ? `${c.elapsed_ms} ms` : ""}</span>
      </div>
      {c.who && c.who !== "anonymous" ? <small>{c.who}</small> : null}
    </div>
  ));
}

export function QueryPanel({ tab, setTab, sparql, setSparql, onRun, running, sql }) {
  return {
    tabs: (
      <span className="k-tabs">
        {["sparql", "sql"].map((t) => <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{t}</button>)}
      </span>
    ),
    body: tab === "sql"
      ? <pre className="sql">{sql || "-- run a query: its translated SQL appears here"}</pre>
      : (
        <div style={{ display: "flex", flexDirection: "column", gap: 5, height: "100%" }}>
          <textarea className="field sparql" spellCheck={false} value={sparql} onChange={(e) => setSparql(e.target.value)}
            onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); onRun(); } }}/>
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <button className={"btn primary" + (running ? " busy" : "")} disabled={running} title={running ? "a query is running: wait for its answer" : "run this query (⌘↵)"} onClick={() => onRun()}><Icon name="play" size={9}/>run</button>
            <span className="dim">⌘↵ runs · reads only through this door's posture</span>
          </div>
        </div>
      ),
  };
}

export function ResultsPanel({ result, onPickIri, onDraw, onStage = null }) {
  // Sorting and narrowing look again at the rows held; a new answer starts in its own order.
  const [order, setOrder] = useState({ for: null, col: -1, dir: 1, text: "" });
  const [cell, setCell] = useState({ for: null, i: -1, j: -1 });
  const table = useRef(null);
  const o = order.for === result ? order : { for: result, col: -1, dir: 1, text: "" };
  const set = (patch) => setOrder({ ...o, ...patch });
  const rows = result?.rows;
  const shown = useMemo(() => (rows ? viewRows(rows, o) : []), [rows, o.col, o.dir, o.text]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!result) return <div className="dim">Run a query: its rows land here. Click an IRI to look it up on the stage.</div>;
  if (result.error) return <div className="badc">{result.error}</div>;
  if (!result.rows.length) return <div className="dim">No rows. Empty is an answer.</div>;
  const drawable = shown.some(({ r }) => r.some((v) => /^[a-z][a-z0-9+.-]*:\S+$/i.test(v)));
  const narrowed = shown.length !== result.rows.length;
  // One Tab stop for the table's IRI cells; arrows move between them, ↵ or space picks.
  const isIriCell = (i, j) => result.cols[j]?.type === "iri" && !!shown[i]?.r[j];
  const first = (() => { for (let i = 0; i < shown.length; i += 1) for (let j = 0; j < result.cols.length; j += 1) if (isIriCell(i, j)) return { i, j }; return { i: -1, j: -1 }; })();
  const tab = cell.for === result && isIriCell(cell.i, cell.j) ? cell : first;
  const onCellKey = (e) => {
    const at = e.target?.dataset?.cell;
    if (!at) return;
    const [i, j] = at.split(":").map(Number);
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); onPickIri(shown[i].r[j]); return; }
    const to = nextCell(shown.length, result.cols.length, isIriCell, i, j, e.key);
    if (!to && !["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    if (!to) return;
    setCell({ for: result, ...to });
    table.current?.querySelector(`[data-cell="${to.i}:${to.j}"]`)?.focus();
  };
  // How many different terms of the rows shown are on the stage now.
  const here = onStage?.size ? new Set(shown.flatMap(({ r }) => r.filter((v) => onStage.has(v)))).size : 0;
  const sortBy = (j) => set(o.col !== j ? { col: j, dir: 1 } : o.dir === 1 ? { dir: -1 } : { col: -1, dir: 1 });
  return (
    <>
    {result.rules?.length > 0 && (
      <div className="k-rows-rules" title="what the lens's shapes ask of these links: read the rows against it (nothing is validated or written)">
        <span className="led ask"/>the shapes ask: {result.rules.join(" · ")}
      </div>
    )}
    <div className="acts k-rows-acts">
      <input className="field k-rows-find" type="search" value={o.text} placeholder="narrow the rows" aria-label="show only the rows that mention this text"
        title="show only the rows that mention this text (an IRI also matches by its short name)" onChange={(e) => set({ text: e.target.value })}/>
      {narrowed && <span className="dim">{shown.length} of {result.rows.length}</span>}
      {here > 0 && <span className="dim" title="terms in these rows that are drawn on the stage now (their cells are marked)">{here} on the stage</span>}
      {drawable && <button className="btn" onClick={() => onDraw(shown.map((x) => x.r))} title={`draw the ${shown.length} rows shown on the stage: subject → object, one box per term (up to 150)`}><Icon name="graph" size={9}/>draw on the stage</button>}
      <button className="btn" title={`save the ${shown.length} rows shown, in this order, as a CSV file${result.capped ? " (the answer was capped)" : ""}`}
        onClick={() => save(toCsv(result.cols, shown.map((x) => x.r)), `pgrdf-${(result.label || "rows").replace(/[^\w.-]+/g, "-").replace(/^-|-$/g, "") || "rows"}-${new Date().toISOString().slice(0, 10)}.csv`, "text/csv")}>
        <Icon name="save" size={9}/>csv
      </button>
    </div>
    <table className="t" ref={table} onKeyDown={onCellKey}>
      <thead><tr><th className="n">#</th>{result.cols.map((c, j) => (
        <th key={c.v} aria-sort={o.col === j ? (o.dir === 1 ? "ascending" : "descending") : "none"}>
          <button className="k-sort" onClick={() => sortBy(j)} title={o.col !== j ? `sort by ?${c.label}` : o.dir === 1 ? "sort the other way" : "back to the answer's own order"}>
            ?{c.label}<span className="arrow">{o.col === j ? (o.dir === 1 ? " ▲" : " ▼") : ""}</span>
          </button>
        </th>
      ))}</tr></thead>
      <tbody>
        {shown.map(({ r, at }, i) => (
          <tr key={at}>
            <td className="n">{at + 1}</td>
            {r.map((v, j) => (
              result.cols[j].type === "iri"
                ? <td key={j} className={"iri" + (onStage?.has(v) ? " here" : "")} title={`${v}\n${onStage?.has(v) ? "on the stage: click (or ↵) to select it" : "click (or ↵) to look it up"}`}
                  data-cell={`${i}:${j}`} tabIndex={v && i === tab.i && j === tab.j ? 0 : -1} onClick={() => onPickIri(v)}
                  onFocus={() => setCell({ for: result, i, j })}>{LIB.abbreviate(v)}</td>
                : <td key={j} className="lit" title={v}>{v}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
    {narrowed && !shown.length && <div className="dim">No row mentions “{o.text.trim()}”.</div>}
    </>
  );
}

// One of a term's own words (its label, comment or definition), cut to a few lines. When the cut
// hides some of it, "more" shows the whole text: a hover tooltip alone leaves touch and keyboard
// users with no way to read it.
function Word({ w }) {
  const ref = useRef(null);
  const [cut, setCut] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !open) setCut(el.scrollHeight > el.clientHeight + 1);
  }, [w.text, open]);
  return (
    <>
      <p ref={ref} className={w.kind + (open ? " open" : "")} title={`${shortTerm(w.p)}${w.lang ? ` @${w.lang}` : ""}\n${w.text}`}>
        {w.text}{w.lang && !w.lang.startsWith("en") ? <span className="dim"> @{w.lang}</span> : null}
      </p>
      {(cut || open) && (
        <button className="lnk more" aria-expanded={open} onClick={() => setOpen((o) => !o)}
          title={open ? "cut it to a few lines again" : "the whole text"}>{open ? "less" : "more"}</button>
      )}
    </>
  );
}

// The card for a box below the catalog. What it offers depends on what the box is.
const ROLE = { graph: "graph", class: "class", pred: "predicate", iri: "term", lit: "literal", blank: "blank node", hub: "group", more: "more links", page: "more instances" };
export function DrillCard({ n, level, graph, links, words, rules, onDrill, quick, running, onRun, openInText, toast, hidden, onFlags, onExpand, isExpanded, onPick, onPickIri, verdict = null, alone = null }) {
  const name = n.iri || n.value;
  const closer = level && ((n.role === "class") || (n.role === "iri" && n.id !== "c"));
  // A long list of what the shapes ask opens in place for this box (not for the next one).
  const [allRulesOf, setAllRulesOf] = useState(null);
  const allRules = allRulesOf === n.id;
  return (
    <>
      <h4><span>{ROLE[n.role] || n.kind}</span><span className="num">{n.val || ""}</span></h4>
      {name ? <div className="iri">{name}</div> : <div className="iri">{n.label}</div>}
      {/* The term's own words: what it is called and what it says it is for. */}
      {words?.length > 0 && (
        <div className="words">
          {words.map((w) => <Word key={w.p + w.text} w={w}/>)}
        </div>
      )}
      {/* With a SHACL lens on: what its shapes ask of this box (validate how, against what). */}
      {rules?.length > 0 && (
        <div className="rules" title="the constraints the lens's shapes put here (SHACL)">
          <div className="dim">the shapes ask</div>
          {(allRules ? rules : rules.slice(0, 8)).map((r) => <p key={r}>{r}</p>)}
          {rules.length > 8 && (
            <button className="lnk" onClick={() => setAllRulesOf(allRules ? null : n.id)} title={allRules ? "back to the first eight" : "every constraint the lens's shapes put here"}>
              {allRules ? "fewer" : `all ${rules.length}`}
            </button>
          )}
        </div>
      )}
      <dl className="kv">
        {n.role === "graph" && graph && <>
          <dt>asserted</dt><dd>{LIB.fullCount(graph.asserted)}</dd>
          <dt>state</dt><dd>{lifecycle(graph, verdict)}</dd>
        </>}
        {n.n != null && <><dt>{n.role === "class" ? "instances" : "triples"}</dt><dd>{LIB.fullCount(n.n)}</dd></>}
        {n.count != null && n.role !== "graph" && <><dt>{n.role === "pred" || n.role === "iri" ? "links" : "boxes"}</dt><dd>{n.total != null && n.total !== n.count ? `${n.count} drawn of ${LIB.fullCount(n.total)}` : n.count}</dd></>}
        {n.role === "lit" && <><dt>{n.sub?.startsWith("@") ? "language" : "datatype"}</dt><dd>{n.sub}</dd></>}
        {n.role === "blank" && <><dt>name</dt><dd className="dim">none of its own (a blank node, local to this graph)</dd></>}
        {(n.ns ?? n.sub) && ["class", "pred", "iri"].includes(n.role) && !n.id.startsWith("h:") && <><dt>namespace</dt><dd>{n.ns ?? n.sub}</dd></>}
        {n.beside != null && <><dt>beside it</dt><dd>{n.beside} instance{n.beside === 1 ? "" : "s"}{n.besideMore ? <span className="dim"> · more under instances ⟶</span> : null}</dd></>}
        {n.role === "more" && <><dt>{n.dir === "in" ? "links in" : "links out"}</dt><dd>{n.label.replace(/^\+ /, "")} not drawn</dd></>}
        {n.tags?.length > 0 && <><dt>a</dt><dd>{n.tags.map((t, i) => <React.Fragment key={t}>{i ? ", " : ""}{onPickIri
          ? <button className="lnk" title={`${t}\nexplore it`} onClick={() => onPickIri(t)}>{shortTerm(t)}</button>
          : shortTerm(t)}</React.Fragment>)}</dd></>}
        {isExpanded && n.folded > 0 && <><dt>folded</dt><dd>{n.folded} link{n.folded === 1 ? "" : "s"} by the predicate flags <button className="lnk" title="choose which links are drawn" onClick={onFlags}>change</button></dd></>}
        {isExpanded && n.notDrawn > 0 && <><dt>more</dt><dd>{n.notDrawn} not drawn ({EXPAND_PER_PRED} per predicate)</dd></>}
        {hidden?.preds > 0 && <><dt>hidden</dt><dd>{hidden.preds} predicate{hidden.preds === 1 ? "" : "s"} · {LIB.fullCount(hidden.links)} links <button className="lnk" title="choose which links are drawn" onClick={onFlags}>change</button></dd></>}
        {/* A class on the map with no line: say why it stands alone rather than show nothing. */}
        {alone && <><dt>links</dt><dd>none drawn to another class{alone.cut
          ? <span className="dim"> in this section · its links to other classes lie outside it (⇧O shows all)</span>
          : alone.off > 0
          ? <> · {alone.off} predicate{alone.off === 1 ? "" : "s"} left off this map <button className="lnk" title="choose which links are drawn" onClick={onFlags}>change</button></>
          : <span className="dim"> · its instances link to no other class here</span>}</dd></>}
        <dt>in graph</dt><dd>{level.graph || <span className="dim">several (the rows span graphs)</span>}</dd>
      </dl>
      {links?.length > 0 && (
        <div className="links">
          {links.slice(0, 12).map((l, i) => (
            <button key={i} className="row-lnk" disabled={!l.other || !onPick} onClick={() => l.other && onPick?.(l.other.id)}
              title={`${l.p || ""}\n${l.other?.iri || l.other?.value || ""}${l.other ? "\nselect it" : ""}`}>
              <span className="dim">{l.out ? "→" : "←"}</span> {l.p ? shortTerm(l.p) : "?"} <span className="dim">{l.out ? "" : "from"}</span> {l.other?.label}
            </button>
          ))}
          {links.length > 12 && <div className="dim">… {links.length - 12} more links</div>}
        </div>
      )}
      <div className="acts">
        {closer && <button className="btn primary" onClick={onDrill} title="Enter">{n.role === "class" ? "instances ⟶" : "links ⟶"}</button>}
        {onExpand && <button className="btn" onClick={onExpand}
          title={n.role === "class" ? (isExpanded ? "take its instances off the map (⇧E)" : "draw a few of its instances beside it (e or double-click)") : (isExpanded ? "take its links off the drawing (⇧E)" : "add its links to this drawing, beside it (e or double-click)")}>
          {isExpanded ? "collapse" : n.role === "class" ? "instances here" : "expand here"}</button>}
        {n.role === "page" && <button className="btn primary" disabled={n.state === "reading"} onClick={onDrill} title="read the next page and draw it beside these (Enter)">the next page ⟶</button>}
        {(n.role === "pred" || n.role === "more") && <button className="btn primary" disabled={running} onClick={onDrill} title="all of them, in the results (Enter)">{n.role === "more" ? "all of them ⟶" : "uses ⟶"}</button>}
        {n.role === "graph" && quick.slice(0, 4).map((q, i) => (
          <button key={q.key} className={"btn" + (q.warning ? " heavy" : "")} disabled={running} title={`${q.description}${q.warning ? `\n⚠ ${q.warning}` : ""} (${i + 1})`} onClick={() => onRun(q)}>{q.label}</button>
        ))}
        {n.role === "graph" && <button className="btn" onClick={() => openInText(level.graph)}>open in text</button>}
        {name && <button className="btn" onClick={() => copy(name, toast)}><Icon name="copy" size={9}/>copy</button>}
      </div>
    </>
  );
}

// What happened, newest first: every toast and every query's outcome.
export function LogPanel({ log, onClear }) {
  if (!log.length) return <div className="dim">Nothing yet. Toasts, errors and query outcomes stay here after they fade.</div>;
  return (
    <>
      <div className="acts" style={{ marginBottom: 4 }}><button className="btn" onClick={onClear}>clear</button></div>
      {log.map((x, i) => (
        <div key={`${x.at}-${i}`} className="row">
          <div className="t">
            <span className={`led ${x.kind === "bad" ? "bad" : x.kind === "ok" ? "ok" : "ring"}`}/>
            <span className={"name" + (x.kind === "bad" ? " badc" : "")} title={x.text} style={{ whiteSpace: "normal" }}>{x.text}</span>
            <span className="lab numf">{new Date(x.at).toLocaleTimeString()}</span>
          </div>
        </div>
      ))}
    </>
  );
}
