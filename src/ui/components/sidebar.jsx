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

function graphColor(kind) {
  if (kind === "inferred") return "#1f6f7a";
  if (kind === "shape") return "#a8541f";
  if (kind === "ontology") return "#2b8a63";
  if (kind === "import") return "#8c6a1b";
  if (kind === "working") return "#8a4f2b";
  return "#2f6fb0";
}

function deriveGraphGroups(graphs, graphGroups) {
  if (graphGroups) {
    return graphGroups;
  }

  return {
    baseline: graphs.filter((graph) => graph.kind === "data"),
    ontologies: graphs.filter((graph) => graph.kind === "ontology"),
    imports: graphs.filter((graph) => graph.kind === "import"),
    working: graphs.filter((graph) => graph.kind === "working"),
    helpers: graphs.filter((graph) => graph.kind === "shape" || graph.kind === "inferred" || graph.kind === "helper"),
  };
}

const GROUPS = [
  { key: "baseline", title: "Baseline" },
  { key: "ontologies", title: "Ontologies" },
  { key: "imports", title: "Imports" },
  { key: "working", title: "Working" },
  { key: "helpers", title: "Helpers" },
];

function Sidebar({
  graphs,
  graphGroups,
  selectedGraphId,
  selectedGraph,
  onSelectGraph,
  onRunQuickQuery,
  executor,
}) {
  const [open, setOpen] = useStateSide({
    graphs: true,
    quick: true,
    status: true,
  });
  const [filter, setFilter] = useStateSide("");
  const deferredFilter = useDeferredValueSide(filter);
  const groups = deriveGraphGroups(graphs, graphGroups);
  const match = (value) =>
    !deferredFilter || value.toLowerCase().includes(deferredFilter.toLowerCase());
  const filteredGroupEntries = GROUPS.map((group) => ({
    ...group,
    graphs: (groups[group.key] || []).filter((graph) => match(graph.label) || match(graph.iri)),
  })).filter((group) => group.graphs.length > 0);

  return (
    <aside className="side">
      <div className="side-search">
        <input
          placeholder="Filter graphs…"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      </div>

      {filteredGroupEntries.map((group) => (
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
              key={graph.graphId}
              pill={graphColor(graph.kind)}
              pillKind="circ"
              label={graph.label}
              n={graph.triples.toLocaleString()}
              active={graph.graphId === selectedGraphId}
              onClick={() => onSelectGraph(graph.graphId)}
              title={graph.iri}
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
            pill="#0e0e0e"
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
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <span>executor</span>
            <span style={{ color: executor?.status === "degraded" ? "var(--warn)" : "var(--ok)" }}>
              {executor?.status ?? "booting"}
            </span>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <span>dictionary</span>
            <span style={{ color: "var(--ink-1)" }}>{executor?.dictionaryCount ?? 0}</span>
          </div>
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

window.Sidebar = Sidebar;
