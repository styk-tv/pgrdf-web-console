import React from "react";
import * as ConsoleLib from "../../lib/lib.js";
function isInspectableIri(value) {
  return typeof value === "string" && /^(https?:\/\/|urn:)/.test(value);
}

function InspectableTerm({ value, onInspect, className = "uses" }) {
  if (!isInspectableIri(value)) {
    return <span className={className}>{value ?? "—"}</span>;
  }

  return (
    <button
      type="button"
      className="ref-link"
      aria-label={`Inspect ${value}`}
      title={value}
      onClick={() => {
        void onInspect(value);
      }}
    >
      {value}
    </button>
  );
}

function ReferenceTable({ title, columns, rows, emptyText, onInspect }) {
  return (
    <div className="reference-card">
      <div className="reference-card-head">{title}</div>
      {rows.length === 0 ? (
        <div className="reference-empty">{emptyText}</div>
      ) : (
        <div className="browser reference-browser">
          <table>
            <thead>
              <tr>
                {columns.map((column) => (
                  <th key={column.key}>{column.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={`${title}-${index}`}>
                  {columns.map((column) => (
                    <td key={column.key}>
                      <InspectableTerm
                        value={row[column.key]}
                        onInspect={onInspect}
                        className={isInspectableIri(row[column.key]) ? "iri" : "uses"}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function BrowserHead({ title, summary, children }) {
  return (
    <div className="browser-head">
      <h1>{title}</h1>
      <span className="summary">{summary}</span>
      <div style={{ marginLeft: "auto", display: "flex", gap: 6 }}>{children}</div>
    </div>
  );
}

function ReferenceInspector({ graph, focusIri, references, loading, error, onInspect, onMap }) {
  return (
    <div className="reference-shell reference-panel">
      <div className="reference-head">
        <div>
          <div className="reference-title">Reference inspector</div>
          <div className="reference-summary">
            {focusIri ?? "Select a resolved IRI from the preview table to inspect inbound and outbound links."}
          </div>
        </div>
        {/* The same term in graph mode: its links drawn, to keep exploring from there. */}
        {focusIri && graph && onMap && (
          <button className="head-btn reference-map" onClick={() => onMap(graph.iri, focusIri)} title="open this term in graph mode, its links drawn around it">on the map</button>
        )}
      </div>

      {!graph ? (
        <div className="reference-empty">Booting graph inventory…</div>
      ) : loading ? (
        <div className="reference-empty">Loading references…</div>
      ) : error ? (
        <div className="reference-empty">Reference load failed: {error}</div>
      ) : !references ? (
        <div className="reference-empty">Nothing selected yet.</div>
      ) : (
        <div className="reference-grid">
          <ReferenceTable
            title="Outbound references"
            columns={[
              { key: "predicate", label: "predicate" },
              { key: "object", label: "object" },
            ]}
            rows={references.outbound}
            emptyText="This node has no outbound references in the selected graph."
            onInspect={onInspect}
          />
          <ReferenceTable
            title="Inbound references"
            columns={[
              { key: "subject", label: "subject" },
              { key: "predicate", label: "predicate" },
            ]}
            rows={references.inbound}
            emptyText="This node has no inbound references in the selected graph."
            onInspect={onInspect}
          />
        </div>
      )}
    </div>
  );
}

const cardLabel = { fontFamily: "var(--mono)", fontSize: 10, color: "var(--ink-3)", textTransform: "uppercase", letterSpacing: "0.06em" };
const cardBox = { border: "1px solid var(--line)", borderRadius: 4, padding: 12 };
const factName = { color: "var(--ink-3)" };
const quiet = { color: "var(--ink-3)", fontFamily: "var(--mono)", fontSize: 11 };

// The four lifecycle steps, drawn from the list row alone: no request is needed for it.
function LifecycleRail({ graph }) {
  const steps = ConsoleLib.lifecycleRail(graph);
  const dot = (mark) => ({
    display: "inline-block", width: 8, height: 8, borderRadius: "50%", marginRight: 5,
    border: "1.5px solid " + (mark === "open" ? "var(--ink-3)" : mark === "half" ? "var(--warn)" : "var(--ok)"),
    background: mark === "done" ? "var(--ok)" : mark === "half" ? "var(--warn)" : "transparent",
  });
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "4px 8px", fontFamily: "var(--mono)", fontSize: 11 }}>
      {steps.map((step, index) => (
        <span key={step.step} style={{ whiteSpace: "nowrap" }}>
          {index > 0 && <span style={{ color: "var(--line)", marginRight: 8 }}>──</span>}
          <span style={dot(step.mark)}/>
          {step.step}
          {step.note && <span style={{ color: "var(--ink-3)", marginLeft: 5 }}>{step.note}</span>}
        </span>
      ))}
    </div>
  );
}

// How the graph was built. These facts arrive with the glance, a moment after the selection.
function BuiltFacts({ graph }) {
  const LIB = ConsoleLib;
  if (graph.glanceOutcome) return <div style={{ ...quiet, color: "var(--warn)" }}>{LIB.outcomeLine(graph.glanceOutcome)}</div>;
  const row = graph.row;
  if (!row) return <div style={quiet}>reading…</div>;
  const digest = (value) => <span title={value}>sha256 {value.slice(0, 12)}…</span>;
  const made = [row.created_at && new Date(row.created_at).toLocaleString(), row.owner && `owner ${row.owner}`,
    row.created_agent && `agent ${row.created_agent}`, row.created_workspace && `workspace ${row.created_workspace}`].filter(Boolean);
  const none = (text) => <span style={factName}>{text}</span>;
  return (
    <div style={{ display: "grid", gridTemplateColumns: "70px 1fr", gap: "5px 10px", fontFamily: "var(--mono)", fontSize: 11 }}>
      <span style={factName}>source</span>
      <span>
        {row.source_sha256
          ? <>{digest(row.source_sha256)} · {row.source_loads} {row.source_loads === 1 ? "load" : "loads"}
              {row.source_sha256_covers && <span style={factName}> · covers {row.source_sha256_covers}</span>}</>
          : none("no source digest recorded")}
      </span>
      <span style={factName}>created</span>
      <span>{made.length ? made.join(" · ") : none("not recorded")}</span>
      <span style={factName}>lock</span>
      <span>{row.locked ? `locked${row.locked_by ? ` by ${row.locked_by}` : ""}: ${row.lock_reason ?? "no reason given"}` : none("not locked")}</span>
      <span style={factName}>identity</span>
      <span>{row.identity_digest ? digest(row.identity_digest) : none("none yet: set at checkpoint")}</span>
      {!row.counts_verified && <>
        <span style={factName}>counts</span>
        <span style={{ color: "var(--warn)" }}>not verified: counted by scan on every read until this graph is recounted</span>
      </>}
    </div>
  );
}

// Top classes or top predicates. Computed after the selection rests, kept by the server,
// and for a large graph only when asked.
function ShapeCard({ title, part, state, onCompute, onInspect }) {
  const LIB = ConsoleLib;
  const s = state || { status: "idle" };
  return (
    <div style={{ border: "1px solid var(--line)", borderRadius: 4, background: "var(--bg)", minWidth: 0 }}>
      <div style={{ ...cardLabel, padding: "8px 12px", borderBottom: "1px solid var(--line)", display: "flex", alignItems: "center", gap: 8 }}>
        <span>{title}</span>
        <span style={{ marginLeft: "auto", textTransform: "none", letterSpacing: 0 }}>
          {s.status === "ready" && (s.stale ? "stale · " : "") + "as of " + new Date(s.computedAt).toLocaleTimeString()}
        </span>
        {(s.status === "ready" || s.status === "error") && (
          <button className="head-btn" onClick={() => onCompute(part, true)}>Recompute</button>
        )}
      </div>
      {s.status === "ready" ? (
        s.rows.length === 0 ? <div style={{ ...quiet, padding: 12 }}>none</div> : (
          <div className="browser">
            <table>
              <tbody>
                {s.rows.map(([term, n]) => (
                  <tr key={term}>
                    <td><InspectableTerm value={term} onInspect={onInspect} className="iri"/></td>
                    <td style={{ width: 90, textAlign: "right" }}>{LIB.fullCount(n)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {s.kept === false && <div style={{ ...quiet, padding: "6px 12px" }}>not kept: the graph was written while this was read, or its count is not verified</div>}
          </div>
        )
      ) : (
        <div style={{ ...quiet, padding: 12 }}>
          {s.status === "computing" && "computing…"}
          {s.status === "waiting" && "computed after a short pause on this graph"}
          {s.status === "idle" && "—"}
          {s.status === "error" && <span style={{ color: "var(--warn)" }}>{LIB.outcomeLine(s.outcome)}</span>}
          {s.status === "offer" && <>
            {LIB.fullCount(s.size)} triples: computed only on request{" "}
            <button className="head-btn" onClick={() => onCompute(part, false)}>Compute</button>
          </>}
        </div>
      )}
    </div>
  );
}

function GraphDetailView({
  graph,
  executor,
  lastQuery,
  activityMessage,
  focusIri,
  onInspectReference,
  onUseQuickQuery,
  onRunQuickQuery,
  onMaterializeGraph,
  onComputePart,
  onMap = null,
}) {
  if (!graph) {
    return (
      <div style={{ height: "100%", display: "flex", flexDirection: "column", background: "var(--bg)" }}>
        <BrowserHead title="Named Graph Explorer" summary={executor?.warning ?? "Booting graph inventory…"}/>
      </div>
    );
  }

  const LIB = ConsoleLib;
  const summary = `${LIB.fullCount(graph.triples)} asserted · ${LIB.fullCount(graph.inferred)} inferred · ${graph.state}${graph.locked ? " · locked" : ""}`;
  const primaryQuickQuery = graph.quickQueries?.[0] || null;
  const sample = graph.sample;

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", background: "var(--bg)", overflowY: "auto" }}>
      {/* The head was made for short labels. A long IRI is cut in the middle here; the summary card has it whole. */}
      <BrowserHead title={<span title={graph.iri}>{LIB.shortenMiddle(graph.iri, 48)}</span>} summary={<span style={{ whiteSpace: "nowrap" }}>{summary}</span>}>
        <button className="head-btn" onClick={() => primaryQuickQuery && onUseQuickQuery(primaryQuickQuery)} disabled={!primaryQuickQuery}>
          Load query
        </button>
        <button className="head-btn" onClick={() => primaryQuickQuery && onRunQuickQuery(primaryQuickQuery)} disabled={!primaryQuickQuery}>
          Run browse
        </button>
        <button className="head-btn" onClick={() => onMaterializeGraph(graph.iri, "rdfs")}>
          Materialize RDFS
        </button>
        <button className="head-btn" onClick={() => onMaterializeGraph(graph.iri, "owl-rl")}>
          Materialize OWL-RL
        </button>
        {onMap && (
          <button className="head-btn" onClick={() => onMap(graph.iri)} title="open this graph's class map in graph mode">
            On the map
          </button>
        )}
      </BrowserHead>

      <div style={{ padding: 14, borderBottom: "1px solid var(--line)", display: "grid", gridTemplateColumns: "minmax(0, 1.2fr) minmax(0, 1fr)", gap: 14 }}>
        <div style={{ display: "grid", gap: 10, alignContent: "start", minWidth: 0 }}>
          <div style={{ ...cardBox, background: "var(--bg-1)" }}>
            <div style={{ ...cardLabel, marginBottom: 8 }}>Graph summary</div>
            <div style={{ display: "grid", gap: 8, fontFamily: "var(--mono)", fontSize: 11 }}>
              <div style={{ overflowWrap: "anywhere" }}><span style={factName}>iri</span><br/>{graph.iri}</div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <span className={"chip " + (graph.locked ? "shape" : "graph")}>{graph.locked ? "locked" : graph.state}</span>
                <span className="chip muted">{LIB.fullCount(graph.triples)} asserted</span>
                <span className="chip muted">{LIB.fullCount(graph.inferred)} inferred</span>
                <span className="chip muted">materialization {graph.materialization}</span>
                {graph.verified === false && <span className="chip pred">count not verified</span>}
              </div>
            </div>
          </div>

          <div style={{ ...cardBox, background: "var(--bg)" }}>
            <div style={{ ...cardLabel, marginBottom: 8 }}>How it was built</div>
            <div style={{ display: "grid", gap: 10 }}>
              <LifecycleRail graph={graph}/>
              <BuiltFacts graph={graph}/>
            </div>
          </div>

          <div style={{ ...cardBox, background: "var(--bg)" }}>
            <div style={{ ...cardLabel, marginBottom: 8 }}>Quick queries</div>
            <div style={{ display: "grid", gap: 8 }}>
              {(graph.quickQueries || []).map((query) => (
                <div key={query.key} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <button className="head-btn" onClick={() => onUseQuickQuery(query)}>
                    Use
                  </button>
                  <button className="head-btn" onClick={() => onRunQuickQuery(query)}>
                    Run
                  </button>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--ink-1)" }}>{query.label}</div>
                    <div style={{ fontSize: 11, color: "var(--ink-3)" }}>{query.description}</div>
                  </div>
                </div>
              ))}
              {(graph.quickQueries || []).length === 0 && <div style={quiet}>this graph's name cannot be written in a SPARQL query</div>}
            </div>
          </div>
        </div>

        <div style={{ display: "grid", gap: 10, alignContent: "start", minWidth: 0 }}>
          <div style={{ border: "1px solid var(--line)", borderRadius: 4, background: "var(--bg)", minWidth: 0 }}>
            <div style={{ ...cardLabel, padding: 12, borderBottom: "1px solid var(--line)" }}>
              Raw quad preview
            </div>
            {!sample ? (
              <div style={{ ...quiet, padding: 12 }}>{graph.glanceOutcome ? "—" : "reading…"}</div>
            ) : sample.state !== "ok" ? (
              <div style={{ ...quiet, padding: 12 }}>
                {sample.policy === "call budget" ? "no preview: it did not answer within its budget" : `no preview: ${sample.message ?? "unavailable"}`}
              </div>
            ) : sample.triples.length === 0 ? (
              <div style={{ ...quiet, padding: 12 }}>this graph holds no triples</div>
            ) : (
              <div className="browser">
                <table style={{ tableLayout: "fixed", width: "100%" }}>
                  <thead>
                    <tr>
                      <th>subject</th>
                      <th>predicate</th>
                      <th>object</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sample.triples.map((triple, index) => (
                      <tr key={index} className={focusIri && triple.includes(focusIri) ? "active" : ""}>
                        {triple.map((value, cell) => (
                          <td key={cell} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={value}>
                            <InspectableTerm
                              value={value}
                              onInspect={onInspectReference}
                              className={isInspectableIri(value) ? "iri" : "uses"}
                            />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <ShapeCard title="Top classes" part="classes" state={graph.parts?.classes} onCompute={onComputePart} onInspect={onInspectReference}/>
          <ShapeCard title="Top predicates" part="predicates" state={graph.parts?.predicates} onCompute={onComputePart} onInspect={onInspectReference}/>
        </div>
      </div>

      <div style={{ padding: 14, borderBottom: "1px solid var(--line)", display: "flex", gap: 14, fontSize: 11 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ ...cardLabel, marginBottom: 6 }}>
            Selected graph scope
          </div>
          <code style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--ink-1)", overflowWrap: "anywhere" }}>
            GRAPH &lt;{graph.iri}&gt; {"{ ?s ?p ?o }"}
          </code>
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ ...cardLabel, marginBottom: 6 }}>
            Last query status
          </div>
          <div style={{ color: lastQuery?.warning ? "var(--warn)" : "var(--ink-2)" }}>
            {activityMessage ?? lastQuery?.warning ?? executor?.warning ?? "Ready"}
          </div>
        </div>
      </div>
    </div>
  );
}

export { GraphDetailView };
export { ReferenceInspector };
