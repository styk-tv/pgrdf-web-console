import React, { useEffect, useMemo, useRef, useState } from "react";
import { pressable } from "./press.js";
import * as API from "../lib/api.js";
import * as LIB from "../lib/lib.js";
import { ago, verdictWords } from "./relations.js";
import { appliesFrom, applyQueries, LAYERS, layersFrom, lensFromRead, resultsFrom, shapeQueries } from "../lib/shacl.js";
import { namespaceOf, localName } from "./model.js";

// The SHACL layers of the graph in focus: what its shapes target, how many values they allow,
// of what type, in what range, by what logic. Each layer lists its constraints, or says there
// are none. Validation (a write: it records its verdict) judges a data graph against them.

const SHOWN = 40;
// Above this many constraint rows, a field narrows them.
const NARROW_FROM = 12;
const SEVERITY_LED = { Violation: "bad", Warning: "warn", Info: "cool" };
const short = (iri) => {
  if (!iri) return "";
  const known = LIB.abbreviate(iri);
  if (known !== iri) return known;
  const ns = namespaceOf(iri);
  return ns && ns !== iri ? localName(iri, ns) : iri;
};
const isIri = (t) => typeof t === "string" && /^[a-z][a-z0-9+.-]*:\S+$/i.test(t);

// What this engine enforces of SHACL, as it says itself (read once, when first opened).
let capabilityRead = null;
export function capabilityGroups(data) {
  const groups = new Map();
  for (const f of data?.features || []) {
    const k = f.kind || "other";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  return [...groups].map(([kind, features]) => ({ kind, features, enforced: features.filter((f) => f.verdict === "enforced").length }));
}
function Capability() {
  const [open, setOpen] = useState(false);
  const [cap, setCap] = useState(null);
  useEffect(() => {
    if (!open || cap) return;
    capabilityRead = capabilityRead || API.request("/api/engine/shacl-capability");
    capabilityRead.then((o) => {
      // A failed read is not kept: the next time the panel opens, it asks again.
      if (o?.outcome !== "result") capabilityRead = null;
      setCap(o?.outcome === "result" ? o.data : { error: o ? LIB.outcomeLine(o) : "the request was dropped" });
    });
  }, [open, cap]);
  return (
    <>
      <div className="subh">
        <button className="lnk" aria-expanded={open} title="the SHACL features this engine checks, as it reports them"
          onClick={() => { if (open && cap?.error) setCap(null); setOpen((v) => !v); }}>
          {open ? "▾" : "▸"} what this engine enforces
        </button>
      </div>
      {open && !cap && <div className="dim">reading…</div>}
      {open && cap?.error && <div className="badc">{cap.error}</div>}
      {open && cap?.features && (
        <>
          <div className="dim">{cap.counts?.by_verdict?.enforced ?? 0} of {cap.counts?.total ?? cap.features.length} features enforced{cap.features[0]?.measured_on ? `, measured on pgRDF ${cap.features[0].measured_on}` : ""}</div>
          {capabilityGroups(cap).map((g) => (
            <div key={g.kind} className="row">
              <div className="t"><span className={`led ${g.enforced === g.features.length ? "ok" : "warn"}`}/><span className="name">{g.kind}</span><span className="lab numf">{g.enforced} / {g.features.length}</span></div>
              <small title={g.features.map((f) => `${f.feature} — ${f.verdict}${f.spec_section ? ` (§${f.spec_section})` : ""}${f.mode ? ` · ${f.mode}` : ""}`).join("\n")}>
                {g.features.map((f) => <span key={f.feature} className={f.verdict === "enforced" ? "" : "warnc"}>{f.feature} </span>)}
              </small>
            </div>
          ))}
          {cap.not_listed && <div className="warnc" style={{ marginTop: 4 }}>{cap.not_listed}</div>}
        </>
      )}
    </>
  );
}

export function ShaclPanel(props) {
  return <><ShaclBody {...props}/><Capability/></>;
}

function ShaclBody({ graphIri, graphs, judgedBy = [], readOnly, onPickGraph, onPickShape, onFocus, toast, lens, onLens, onLensApplies }) {
  const [read, setRead] = useState({ for: null });
  const [dataGraph, setDataGraph] = useState("");
  const [armed, setArmed] = useState(false);
  const [judged, setJudged] = useState(null);
  // Where these shapes would judge something: read on demand (it looks in every graph).
  const [applies, setApplies] = useState({ for: null });
  // The verdicts list shows a dozen until asked for all.
  const [allVerdicts, setAllVerdicts] = useState(false);
  // Many shapes: a field narrows every layer to the rows that hold its words.
  const [narrow, setNarrow] = useState("");
  // The constraint rows are one Tab stop: ↑/↓ (Home/End) move between them, ↵ picks.
  const roveBox = useRef(null);
  const [roveAt, setRoveAt] = useState(0);

  // The shapes are read when the panel is open and the focus changes.
  useEffect(() => {
    setArmed(false);
    setJudged(null);
    setApplies({ for: null });
    setNarrow("");
    if (!graphIri) return undefined;
    const qs = shapeQueries(graphIri);
    if (!qs.length) { setRead({ for: graphIri, error: "this name cannot be written in a SPARQL query" }); return undefined; }
    const ac = new AbortController();
    setRead({ for: graphIri, loading: true });
    Promise.all(qs.map((q) => API.call("query", { query: q.sparql, limit_rows: q.limit }, ac.signal))).then((answers) => {
      if (ac.signal.aborted) return;
      const bad = answers.find((o) => o?.outcome !== "result");
      if (bad || answers.some((o) => !o)) { setRead({ for: graphIri, error: bad ? LIB.outcomeLine(bad) : "the request was dropped" }); return; }
      setRead({ for: graphIri, at: Date.now(), ...layersFrom(...answers) });
    });
    return () => ac.abort();
  }, [graphIri]);

  const shapeGraphs = useMemo(() => graphs.filter((g) => /shape/i.test(g.iri)).slice(0, 12), [graphs]);
  const suggest = shapeGraphs.length > 0 && (
    <>
      <div className="subh">graphs that look like shapes</div>
      {shapeGraphs.map((g) => (
        <div key={g.iri} className="row click" {...pressable(() => onPickGraph(g.iri))} title={g.iri}>
          <div className="t"><span className="name">{LIB.shortenMiddle(g.iri, 38)}</span><span className="lab numf">{LIB.compactCount(g.asserted || 0)}</span></div>
        </div>
      ))}
    </>
  );

  if (!graphIri) return <><div className="dim">Select a shapes graph: its constraints appear here, layer by layer.</div>{suggest}</>;
  if (read.for !== graphIri || read.loading) return <div className="dim">Reading the shapes of {LIB.shortenMiddle(graphIri, 40)}…</div>;
  if (read.error) return <div className="badc">{read.error}</div>;
  if (!read.shapes?.length) return <><div className="dim">No SHACL shapes in this graph.</div>{suggest}</>;

  const targeted = read.shapes.filter((s) => s.targets?.length).length;
  const shaped = LAYERS.filter((l) => l.key !== "results").map((l) => read.layers?.[l.key] || []);
  const rowCount = shaped.reduce((a, xs) => a + xs.length, 0);
  // Rows drawn in the layers below, in order: the roving Tab stop is one of them.
  const matchesNarrow = (x) => !narrow.trim() || LIB.matches(`${x.shape || ""} ${x.path || ""} ${x.component || ""} ${x.text || ""}`, narrow);
  const roveCount = Math.max(1, shaped.reduce((a, xs) => a + Math.min(SHOWN, xs.filter(matchesNarrow).length), 0));
  let rove = 0;
  const shownCount = narrow.trim() ? shaped.reduce((a, xs) => a + xs.filter((x) => LIB.matches(`${x.shape || ""} ${x.path || ""} ${x.component || ""} ${x.text || ""}`, narrow)).length, 0) : rowCount;
  // What the lens marks: the classes and the named nodes the shapes target.
  const made = { ...lensFromRead(read, graphIri), at: read.at };
  const classTargets = made.targets;
  const lensOn = lens?.shapes === graphIri;
  // The lens carries where these shapes apply, once read, so the catalog can ring those graphs.
  const appliesSet = (rows) => new Set(rows.map((r) => r.g));
  const lensOf = () => ({ ...made, applies: applies.for === graphIri && applies.rows ? appliesSet(applies.rows) : null, appliesCapped: applies.for === graphIri && (applies.rows?.length || 0) >= 30 });
  const readApplies = async () => {
    const q = applyQueries(read);
    if (!q.classes && !q.nodes) return;
    setApplies({ for: graphIri, loading: true });
    const run = (sparql) => (sparql ? API.call("query", { query: sparql, limit_rows: 31, timeout_s: 20 }) : Promise.resolve(null));
    const [c, n] = await Promise.all([run(q.classes), run(q.nodes)]);
    if ((q.classes && !c) || (q.nodes && !n)) { setApplies({ for: graphIri, error: "the request was dropped" }); return; }
    const bad = [c, n].find((o) => o && o.outcome !== "result");
    if (bad) { setApplies({ for: graphIri, error: LIB.outcomeLine(bad) }); return; }
    const rows = appliesFrom(c?.data, n?.data, graphIri);
    setApplies({ for: graphIri, rows });
    // Joins the lens only if this graph's lens is still on when the answer lands.
    onLensApplies?.(graphIri, appliesSet(rows), rows.length >= 30);
  };
  const validate = async () => {
    if (!armed) { setArmed(true); return; }
    setArmed(false);
    setJudged({ running: true });
    const o = await API.call("validate", { data: dataGraph, shapes: graphIri });
    if (!o) { setJudged(null); return; }
    if (o.outcome !== "result") { setJudged({ error: LIB.outcomeLine(o) }); toast?.(LIB.outcomeLine(o), "bad"); return; }
    const results = resultsFrom(o);
    setJudged({ verdict: o.data?.verdict, results, data: dataGraph });
    // The failing nodes join the lens, so they show red wherever they are drawn.
    onLens?.({ ...lensOf(), failing: new Set(results.map((r) => r.focus).filter(isIri)) });
    toast?.(`validated ${short(dataGraph)}: ${o.data?.verdict ?? `${results.length} results`}`, results.length ? "bad" : "ok");
  };

  return (
    <>
      <div className="subh" title={graphIri}>{read.shapes.length} shape{read.shapes.length === 1 ? "" : "s"} · {targeted} with a target</div>
      <div className="acts" style={{ marginBottom: 4 }}>
        <button className={"btn" + (lensOn ? " primary" : "")} disabled={!classTargets.size}
          title={classTargets.size ? "mark the classes and nodes these shapes target wherever they appear on the stage" : "these shapes target no class and no named node (only subjects or objects of a predicate)"}
          onClick={() => onLens?.(lensOn ? null : lensOf())}>
          {lensOn ? "lens on" : "lens"} · {classTargets.size} target{classTargets.size === 1 ? "" : "s"}
        </button>
        <button className="btn" disabled={!classTargets.size || (applies.for === graphIri && applies.loading)}
          title="the graphs holding what these shapes target (instances of their classes, or their nodes): one read over every graph"
          onClick={() => void readApplies()}>{applies.for === graphIri && applies.loading ? "looking…" : "where these apply"}</button>
      </div>
      {applies.for === graphIri && applies.error && <div className="badc">{applies.error}</div>}
      {applies.for === graphIri && applies.rows && (
        <>
          <div className="subh">where these apply · {applies.rows.length}{applies.rows.length >= 30 ? "+" : ""} graph{applies.rows.length === 1 ? "" : "s"}</div>
          {!applies.rows.length && <div className="dim">No other graph holds what these shapes target: validating would judge nothing.</div>}
          {applies.rows.map((r) => (
            <div key={r.g} className="row click" title={`${r.g}\nopen it with the lens on`}
              {...pressable(() => { if (!lensOn) onLens?.(lensOf()); onPickGraph(r.g); })}>
              <div className="t">
                <span className="name">{LIB.shortenMiddle(r.g, 34)}</span>
                <span className="lab numf">{[r.classes ? `${LIB.compactCount(r.classes)} instance${r.classes === 1 ? "" : "s"}` : "", r.nodes ? `${r.nodes} node${r.nodes === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ")}</span>
              </div>
            </div>
          ))}
        </>
      )}
      {judgedBy.length > 0 && (
        <>
          <div className="subh" title="what the engine recorded: the newest verdict per data graph">verdicts recorded against these · {judgedBy.length}</div>
          {(allVerdicts ? judgedBy : judgedBy.slice(0, 12)).map((v) => (
            <div key={v.data} className="row click" title={`${v.data}\nopen it with the lens on${v.mode ? `\nmode ${v.mode}` : ""}${v.materialization ? ` · inferences ${v.materialization}` : ""}`}
              {...pressable(() => { if (!lensOn) onLens?.(lensOf()); onPickGraph(v.data); })}>
              <div className="t">
                <span className={`led ${v.state === "bad" ? "bad" : v.state === "ok" ? "ok" : "ring"}`}/>
                <span className="name">{LIB.shortenMiddle(v.data, 30)}</span>
                <span className={"lab" + (v.state === "bad" ? " badc" : "")}>{verdictWords(v)}</span>
              </div>
              <small className="dim">{ago(v.at)}</small>
            </div>
          ))}
          {judgedBy.length > 12 && (
            <button className="lnk" onClick={() => setAllVerdicts((a) => !a)} title={allVerdicts ? "back to the first dozen" : "every verdict recorded against these shapes"}>
              {allVerdicts ? "fewer" : `all ${judgedBy.length}`}
            </button>
          )}
          {judgedBy.some((v) => v.state === "bad") && (
            <div className="dim">The record keeps how many results, not which nodes: only validating again names them (and it writes its verdict).</div>
          )}
        </>
      )}
      {read.capped && <div className="warnc">The reads were capped: some constraints may be missing.</div>}
      {read.incompleteLists?.length > 0 && <div className="warnc">{read.incompleteLists.length} list{read.incompleteLists.length === 1 ? "" : "s"} could not be read to the end.</div>}
      {rowCount > NARROW_FROM && (
        <div className="k-preds-find">
          <input className="field" type="search" value={narrow} placeholder={`narrow ${rowCount} constraints`}
            aria-label="show only the constraints whose shape, path or rule holds these words" onChange={(e) => setNarrow(e.target.value)}/>
          {narrow.trim() && <span className="dim">{shownCount}</span>}
        </div>
      )}
      <div ref={roveBox} onKeyDown={(e) => {
        const rows = [...(roveBox.current?.querySelectorAll("[data-rove]") || [])];
        const i = rows.indexOf(document.activeElement);
        if (i < 0) return;
        const to = e.key === "ArrowDown" ? i + 1 : e.key === "ArrowUp" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : null;
        if (to == null) return;
        e.preventDefault();
        e.stopPropagation();
        const n = Math.max(0, Math.min(rows.length - 1, to));
        setRoveAt(n);
        rows[n]?.focus();
      }}>
      {LAYERS.filter((l) => l.key !== "results").map((layer) => {
        const all = read.layers?.[layer.key] || [];
        const entries = narrow.trim() ? all.filter((x) => LIB.matches(`${x.shape || ""} ${x.path || ""} ${x.component || ""} ${x.text || ""}`, narrow)) : all;
        if (narrow.trim() && !entries.length) return null;
        return (
          <React.Fragment key={layer.key}>
            <div className="subh">{layer.label} · {narrow.trim() ? `${entries.length} of ${all.length}` : all.length}</div>
            {!entries.length && <div className="dim">none in this graph</div>}
            {entries.slice(0, SHOWN).map((x, i) => {
              const me = rove++;
              // A row with no named shape picks nothing: ↵ on it must not reach the stage (it would drill there).
              const pick = isIri(x.shape) ? pressable(() => onPickShape(x.shape))
                : { onKeyDown: (e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); e.stopPropagation(); } } };
              return (
              <div key={i} className={"row" + (isIri(x.shape) ? " click" : "")} {...pick} data-rove="" tabIndex={me === Math.min(roveAt, roveCount - 1) ? 0 : -1}
                onFocus={() => setRoveAt(me)} title={[x.shape, x.path].filter(Boolean).join("\n")}>
                <div className="t">
                  <span className={`led ${SEVERITY_LED[x.severity] || "ring"}`}/>
                  <span className="name">{isIri(x.shape) ? short(x.shape) : "(anonymous shape)"}{x.path ? <span className="dim"> · {short(x.path)}</span> : null}</span>
                </div>
                <small><span className="lab">{x.component}</span> {x.text}</small>
              </div>
              );
            })}
            {entries.length > SHOWN && <div className="dim">… {entries.length - SHOWN} more</div>}
          </React.Fragment>
        );
      })}
      </div>

      <div className="subh">validate a data graph against these shapes</div>
      <select className="field" value={dataGraph} onChange={(e) => { setDataGraph(e.target.value); setArmed(false); }}>
        <option value="">choose a data graph…</option>
        {graphs.filter((g) => g.iri !== graphIri).map((g) => <option key={g.iri} value={g.iri}>{g.iri}</option>)}
      </select>
      <div className="acts" style={{ marginTop: 4 }}>
        <button className={"btn" + (armed ? " danger" : " primary")} disabled={readOnly || !dataGraph || judged?.running}
          title={readOnly ? "the door is read-only: validation records its verdict, so it is a write" : "validation records its verdict in the database"}
          onClick={() => void validate()}>
          {judged?.running ? "validating…" : armed ? "click again: it writes its verdict" : "validate"}
        </button>
        {readOnly && <span className="dim">read-only door</span>}
      </div>
      {judged?.error && <div className="badc">{judged.error}</div>}
      {judged?.results && (
        <>
          <div className="subh">results · {judged.verdict || judged.results.length}</div>
          {!judged.results.length && <div className="okc">No result: the data conforms{judged.verdict === "VACUOUS" ? " vacuously (no focus node)" : ""}.</div>}
          {judged.results.slice(0, SHOWN).map((r, i) => (
            <div key={i} className={"row" + (isIri(r.focus) ? " click" : "")} {...pressable(() => onFocus(judged.data, r.focus), isIri(r.focus))} title={r.focus}>
              <div className="t">
                <span className={`led ${SEVERITY_LED[r.severity] || "ring"}`}/>
                <span className="name">{short(r.focus)}{r.path ? <span className="dim"> · {short(r.path)}</span> : null}</span>
                <span className="lab">{r.component}</span>
              </div>
              <small>{r.message}</small>
            </div>
          ))}
          {judged.results.length > SHOWN && <div className="dim">… {judged.results.length - SHOWN} more</div>}
        </>
      )}
    </>
  );
}
