import React from "react";
function BrandMark() {
  return (
    <svg viewBox="0 0 20 20" fill="none">
      <circle cx="5" cy="6"  r="2.4" stroke="currentColor" strokeWidth="1.1" fill="var(--bg)"/>
      <circle cx="15" cy="6" r="2.4" fill="currentColor"/>
      <circle cx="10" cy="14" r="2.4" stroke="currentColor" strokeWidth="1.1" fill="var(--bg)"/>
      <path d="M7 7.5 L13 12.5 M13 7.5 L7 12.5" stroke="currentColor" strokeWidth="0.9"/>
    </svg>
  );
}

function TopBar({ onRun, running, conn, chrome = null }) {
  const c = conn || {};

  return (
    <header className="head">
      <div className="brand">
        <span className="brand-mark"><BrandMark/></span>
        <span className="pg">pg</span><span className="rdf">RDF</span>
        <span style={{ color: "var(--ink-3)", fontWeight: 400, marginLeft: 2 }}>Console</span>
      </div>
      <span className="brand-badge">{c.uiVersion ? `pgRDF.Web v${c.uiVersion}` : "pgRDF.Web"}</span>
      <span className="brand-badge">{c.version ? `pgrdf ${c.version}` : "pgrdf"}</span>
      <span className="brand-badge" style={{ color: "var(--accent)", borderColor: "var(--accent-line)", background: "var(--accent-soft)" }}>
        {c.live ? "live" : "offline"}
      </span>
      {c.live && c.citable === false && (
        <span className="brand-badge" style={{ color: "var(--warn)" }} title={c.notCitable}>not citable</span>
      )}
      {c.roleOk === false && (
        <span className="brand-badge" style={{ color: "var(--err, #c0392b)" }} title={`connected as ${c.role}`}>wrong role</span>
      )}
      {c.floorMet === false && (
        <span className="brand-badge" style={{ color: "var(--warn)" }} title="the tools still run on this engine">graph list needs pgrdf {c.floor}</span>
      )}
      {c.unverified > 0 && (
        <span className="brand-badge" style={{ color: "var(--warn)" }} title="an unverified count is read by scanning the graph until it is recounted">
          {c.unverified} unverified
        </span>
      )}

      <div className="head-sep"/>

      <div className="conn">
        <span className="conn-dot" style={c.live ? { background: "var(--ok, #2e9e5b)" } : { background: "var(--ink-3)" }}/>
        <span className="conn-host">{c.project || "local"}@</span>
        <span className="conn-db">{c.db || "pgrdf"}</span>
      </div>

      <div className="head-grow"/>

      {chrome}

      <button className="head-btn primary" onClick={onRun} disabled={running}>
        <svg width="10" height="10" viewBox="0 0 10 10">
          <path d="M2 1 L9 5 L2 9 Z" fill="currentColor"/>
        </svg>
        {running ? "Running…" : "Run"}
        <span className="k">⌘↵</span>
      </button>
    </header>
  );
}

function SubBar({ shellMode = "browse", view, focus, dbStats }) {
  const shellLabel = shellMode[0].toUpperCase() + shellMode.slice(1);

  return (
    <div className="sub">
      <div className="crumbs">
        <span>{shellLabel}</span>
        <span className="sep">/</span>
        <span className="here">{view}</span>
        {focus && (
          <>
            <span className="sep">/</span>
            <span title={focus}>{focus}</span>
          </>
        )}
      </div>

      <div className="sub-meta">
        <span title="triples as loaded; the inferred ones are counted apart, beside it">asserted <b>{dbStats.triples}</b></span>
        <span>inferred <b>{dbStats.inferred}</b></span>
        <span>dict <b>{dbStats.dict}</b></span>
        <span>executor <b style={{ color: dbStats.cache === "degraded" ? "var(--warn)" : "var(--ok)" }}>{dbStats.cache}</b></span>
      </div>
    </div>
  );
}

export { TopBar };
export { SubBar };
