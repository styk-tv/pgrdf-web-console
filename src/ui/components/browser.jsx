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

function ReferenceInspector({ graph, focusIri, references, loading, error, onInspect }) {
  return (
    <div className="reference-shell reference-panel">
      <div className="reference-head">
        <div>
          <div className="reference-title">Reference inspector</div>
          <div className="reference-summary">
            {focusIri ?? "Select a resolved IRI from the preview table to inspect inbound and outbound links."}
          </div>
        </div>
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
}) {
  if (!graph) {
    return (
      <div style={{ height: "100%", display: "flex", flexDirection: "column", background: "#fff" }}>
        <BrowserHead title="Named Graph Explorer" summary="Booting graph inventory…"/>
      </div>
    );
  }

  const summary = `${graph.triples.toLocaleString()} triples · graph_id ${graph.graphId} · ${graph.kind}`;
  const primaryQuickQuery = graph.quickQueries?.[0] || null;

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", background: "#fff" }}>
      <BrowserHead title={graph.label} summary={summary}>
        <button className="head-btn" onClick={() => primaryQuickQuery && onUseQuickQuery(primaryQuickQuery)} disabled={!primaryQuickQuery}>
          Load query
        </button>
        <button className="head-btn" onClick={() => primaryQuickQuery && onRunQuickQuery(primaryQuickQuery)} disabled={!primaryQuickQuery}>
          Run browse
        </button>
        <button className="head-btn" onClick={() => onMaterializeGraph(graph.graphId, "rdfs")}>
          Materialize RDFS
        </button>
        <button className="head-btn" onClick={() => onMaterializeGraph(graph.graphId, "owl-rl")}>
          Materialize OWL-RL
        </button>
      </BrowserHead>

      <div style={{ padding: 14, borderBottom: "1px solid var(--line)", display: "grid", gridTemplateColumns: "1.2fr 1fr", gap: 14 }}>
        <div style={{ display: "grid", gap: 10 }}>
          <div style={{ border: "1px solid var(--line)", borderRadius: 4, padding: 12, background: "var(--bg-1)" }}>
            <div style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--ink-3)", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 8 }}>
              Graph summary
            </div>
            <div style={{ display: "grid", gap: 8, fontFamily: "var(--mono)", fontSize: 11 }}>
              <div><span style={{ color: "var(--ink-3)" }}>iri</span><br/>{graph.iri}</div>
              <div style={{ display: "flex", gap: 8 }}>
                <span className={"chip " + (graph.kind === "shape" ? "shape" : graph.kind === "inferred" ? "pred" : "graph")}>
                  {graph.kind}
                </span>
                <span className="chip muted">graph_id {graph.graphId}</span>
                <span className="chip muted">{graph.triples.toLocaleString()} triples</span>
              </div>
            </div>
          </div>

          <div style={{ border: "1px solid var(--line)", borderRadius: 4, padding: 12, background: "var(--bg)" }}>
            <div style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--ink-3)", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 8 }}>
              Quick queries
            </div>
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
            </div>
          </div>
        </div>

        <div style={{ display: "grid", gap: 10 }}>
          <div style={{ border: "1px solid var(--line)", borderRadius: 4, background: "var(--bg)" }}>
            <div style={{ padding: 12, borderBottom: "1px solid var(--line)", fontFamily: "var(--mono)", fontSize: 10, color: "var(--ink-3)", textTransform: "uppercase", letterSpacing: "0.06em" }}>
              Raw quad preview
            </div>
            <div className="browser" style={{ height: "100%" }}>
              <table>
                <thead>
                  <tr>
                    <th style={{ width: 80 }}>subject</th>
                    <th style={{ width: 90 }}>predicate</th>
                    <th style={{ width: 80 }}>object</th>
                    <th style={{ width: 90 }}>inferred</th>
                  </tr>
                </thead>
                <tbody>
                  {graph.previewRows.map((row, index) => (
                    <tr
                      key={`${row.subjectId}-${row.predicateId}-${row.objectId}-${index}`}
                      className={
                        focusIri && [row.subject, row.predicate, row.object].includes(focusIri)
                          ? "active"
                          : ""
                      }
                    >
                      <td>
                        <InspectableTerm
                          value={row.subject ?? row.subjectId}
                          onInspect={onInspectReference}
                          className={isInspectableIri(row.subject) ? "iri" : "uses"}
                        />
                      </td>
                      <td>
                        <InspectableTerm
                          value={row.predicate ?? row.predicateId}
                          onInspect={onInspectReference}
                          className={isInspectableIri(row.predicate) ? "iri" : "uses"}
                        />
                      </td>
                      <td>
                        <InspectableTerm
                          value={row.object ?? row.objectId}
                          onInspect={onInspectReference}
                          className={isInspectableIri(row.object) ? "iri" : "uses"}
                        />
                      </td>
                      <td>{row.isInferred ? "true" : "false"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>

      <div style={{ padding: 14, borderBottom: "1px solid var(--line)", display: "flex", gap: 14, fontSize: 11 }}>
        <div style={{ flex: 1 }}>
          <div style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--ink-3)", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 6 }}>
            Selected graph scope
          </div>
          <code style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--ink-1)" }}>
            GRAPH &lt;{graph.iri}&gt; {"{ ?s ?p ?o }"}
          </code>
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--ink-3)", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 6 }}>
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

window.GraphDetailView = GraphDetailView;
window.ReferenceInspector = ReferenceInspector;
