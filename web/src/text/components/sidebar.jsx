import React from "react";
import * as ConsoleLib from "../../lib/lib.js";
const { useDeferredValue: useDeferredValueSide, useState: useStateSide } = React;

function SideSection({ id, title, count, defaultOpen = true, children, open, setOpen }) {
  const isOpen = open[id] ?? defaultOpen;

  return (
    <div className="side-sect">
      <div
        className={"side-sect-h " + (isOpen ? "open" : "")}
        onClick={() => setOpen((state) => ({ ...state, [id]: !isOpen }))}
      >
        <span className="chev">›</span>
        <span>{title}</span>
        {count != null && <span className="count">{count}</span>}
      </div>
      {isOpen && <div>{children}</div>}
    </div>
  );
}

function SideItem({ pill, pillKind = "sq", label, n, active, onClick, title }) {
  const pillCls = "pill " + (pillKind === "circ" ? "circ" : "");

  return (
    <div className={"side-item " + (active ? "active" : "")} onClick={onClick} title={title}>
      {pill && <span className={pillCls} style={{ background: pill }}/>}
      <span className="lbl">{label}</span>
      {n != null && <span className="n">{n}</span>}
    </div>
  );
}

// A graph's pill says where it stands in the lifecycle.
function graphColor(kind) {
  if (kind === "locked") return "var(--type-shape)";
  if (kind === "validated") return "var(--ok)";
  if (kind === "materialized") return "var(--type-pred)";
  if (kind === "ingested") return "var(--type-graph)";
  return "var(--ink-3)";
}

function RuntimeLine({ label, value, color }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
      <span>{label}</span>
      <span style={{ color: color || "var(--ink-1)", textAlign: "right", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{value}</span>
    </div>
  );
}

function Sidebar({
  graphs,
  selectedGraphId,
  selectedGraph,
  onSelectGraph,
  onRunQuickQuery,
  executor,
}) {
  const LIB = ConsoleLib;
  const [open, setOpen] = useStateSide({
    quick: true,
    status: true,
  });
  const [filter, setFilter] = useStateSide("");
  const deferredFilter = useDeferredValueSide(filter);
  const groups = LIB.groupGraphs(graphs.filter((graph) => LIB.matches(graph.iri, deferredFilter)));
  // What the arrow keys walk: every graph in a section that is open, in the order shown.
  const visible = groups.filter((group) => open[group.key] ?? true).flatMap((group) => group.graphs.map((graph) => graph.iri));
  const visibleRef = React.useRef(visible);
  visibleRef.current = visible;
  const selectedRef = React.useRef(selectedGraphId);
  selectedRef.current = selectedGraphId;

  React.useEffect(() => {
    const onKey = (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (!step && event.key !== "Home" && event.key !== "End") return;
      // Arrow keys belong to an editor or a field when one has the focus.
      const t = event.target;
      const typing = t && (t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable
        || (t.tagName === "INPUT" && !t.closest(".side-search")));
      if (typing || ((event.key === "Home" || event.key === "End") && t && t.tagName === "INPUT")) return;
      const ids = visibleRef.current;
      if (!ids.length) return;
      event.preventDefault();
      const at = ids.indexOf(selectedRef.current);
      const to = event.key === "Home" ? 0 : event.key === "End" ? ids.length - 1
        : at === -1 ? (step > 0 ? 0 : ids.length - 1) : Math.max(0, Math.min(ids.length - 1, at + step));
      if (ids[to] !== selectedRef.current) onSelectGraph(ids[to]);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  React.useEffect(() => {
    document.querySelector(".side .side-item.active")?.scrollIntoView({ block: "nearest" });
  }, [selectedGraphId]);

  return (
    <aside className="side">
      <div className="side-search">
        <input
          placeholder="Filter graphs…"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      </div>

      {groups.map((group) => (
        <SideSection
          key={group.key}
          id={group.key}
          title={group.title}
          count={group.graphs.length}
          open={open}
          setOpen={setOpen}
        >
          {group.graphs.map((graph) => (
            <SideItem
              key={graph.iri}
              pill={graphColor(group.key)}
              pillKind="circ"
              label={LIB.shortenMiddle(graph.iri, 34)}
              n={LIB.compactCount(graph.asserted) + (graph.verified ? "" : " ?")}
              active={graph.iri === selectedGraphId}
              onClick={() => onSelectGraph(graph.iri)}
              title={`${graph.iri}\n${LIB.fullCount(graph.asserted)} asserted · ${LIB.fullCount(graph.inferred)} inferred · ${graph.state}${graph.locked ? " · locked" : ""}${graph.verified ? "" : " · count not verified"}`}
            />
          ))}
        </SideSection>
      ))}

      <SideSection
        id="quick"
        title="Quick queries"
        count={selectedGraph?.quickQueries?.length ?? 0}
        open={open}
        setOpen={setOpen}
      >
        {(selectedGraph?.quickQueries ?? []).map((query) => (
          <SideItem
            key={query.key}
            pill="var(--ink)"
            label={query.label}
            n="run"
            active={false}
            onClick={() => onRunQuickQuery(query)}
            title={query.description}
          />
        ))}
      </SideSection>

      <SideSection
        id="status"
        title="Runtime"
        count={null}
        defaultOpen
        open={open}
        setOpen={setOpen}
      >
        <div style={{ padding: "10px 14px 16px", color: "var(--ink-3)", fontFamily: "var(--mono)", fontSize: 10, lineHeight: 1.6 }}>
          <RuntimeLine label="executor" value={executor?.status ?? "booting"} color={executor?.status === "ok" ? "var(--ok)" : "var(--warn)"}/>
          {executor?.door && <RuntimeLine label="door" value={executor.door}/>}
          {executor?.engine && <RuntimeLine label="engine" value={executor.engine}/>}
          {executor?.role && <RuntimeLine label="role" value={executor.role} color={executor.roleOk ? undefined : "var(--warn)"}/>}
          {executor?.graphs && <RuntimeLine label="graphs" value={executor.graphs}/>}
          <RuntimeLine label="dictionary" value={executor?.dictionaryCount ?? 0}/>
          {executor?.warning && (
            <div style={{ marginTop: 8, color: "var(--warn)", lineHeight: 1.5 }}>
              {executor.warning}
            </div>
          )}
        </div>
      </SideSection>
    </aside>
  );
}

export { Sidebar };
