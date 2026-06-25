const { startTransition: startTransitionA, useEffect: useEffectA, useState: useStateA } = React;

const WORKBENCH_STATE = window.WorkbenchState;
const initialShellLayout = WORKBENCH_STATE.readStoredLayout();

function App() {
  const [conn, setConn] = useStateA({ project: "local", db: "pgrdf", version: null, uiVersion: null, live: false });
  const [graphs, setGraphs] = useStateA([]);
  const [graphGroups, setGraphGroups] = useStateA(null);
  const [selectedGraphId, setSelectedGraphId] = useStateA(null);
  const [selectedGraph, setSelectedGraph] = useStateA(null);
  const [sparql, setSparql] = useStateA("SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } LIMIT 25");
  const [sqlText, setSqlText] = useStateA("-- translated SQL will appear here");
  const [result, setResult] = useStateA(null);
  const [running, setRunning] = useStateA(false);
  const [activityMessage, setActivityMessage] = useStateA(null);
  const [surfaceMode, setSurfaceMode] = useStateA("visual");
  const [shellLayout, setShellLayout] = useStateA(initialShellLayout);
  const [shellMode, setShellMode] = useStateA(
    initialShellLayout.shellMode || WORKBENCH_STATE.DEFAULT_SHELL_LAYOUT.shellMode,
  );
  const [viewportWidth, setViewportWidth] = useStateA(window.innerWidth);
  const [bottomTab, setBottomTab] = useStateA("sparql");
  const [executor, setExecutor] = useStateA({ status: "booting", dictionaryCount: 0, warning: null });
  const [dbStats, setDbStats] = useStateA(window.PGRDF_DATA.dbStats);
  const [focusIri, setFocusIri] = useStateA(null);
  const [references, setReferences] = useStateA(null);
  const [referenceLoading, setReferenceLoading] = useStateA(false);
  const [referenceError, setReferenceError] = useStateA(null);
  const [generatedSnippet, setGeneratedSnippet] = useStateA(null);

  const loadGraph = async (graphId) => {
    const response = await fetch(`/api/graphs/${graphId}`, {
      headers: { Accept: "application/json" },
    });
    const body = await response.json();

    if (!response.ok) {
      throw new Error(body.error || `HTTP ${response.status}`);
    }

    setSelectedGraph(body);
    setSelectedGraphId(body.graphId);
    return body;
  };

  const clearReferenceState = () => {
    setFocusIri(null);
    setReferences(null);
    setReferenceLoading(false);
    setReferenceError(null);
  };

  const inspectReference = async (iri, graphId = selectedGraphId, options = {}) => {
    const { pushHistory = true } = options;

    setFocusIri(iri);
    setReferenceLoading(true);
    setReferenceError(null);

    if (graphId == null) {
      setReferences(null);
      setReferenceLoading(false);
      return;
    }

    try {
      const response = await fetch(`/api/graphs/${graphId}/references?iri=${encodeURIComponent(iri)}`, {
        headers: { Accept: "application/json" },
      });
      const body = await response.json();

      if (!response.ok) {
        throw new Error(body.error || `HTTP ${response.status}`);
      }

      setReferences(body);
      if (pushHistory) {
        WORKBENCH_STATE.writeUrlState({
          graphId,
          focus: iri,
          shellMode,
        });
      }
    } catch (error) {
      setReferences(null);
      setReferenceError(String(error));
    } finally {
      setReferenceLoading(false);
    }
  };

  const selectGraph = async (graphId, options = {}) => {
    const { focus = null, pushHistory = true } = options;

    clearReferenceState();
    setGeneratedSnippet(null);

    const graph = await loadGraph(graphId);

    if (focus) {
      await inspectReference(focus, graph.graphId, { pushHistory: false });
    }

    if (pushHistory) {
      WORKBENCH_STATE.writeUrlState({
        graphId: graph.graphId,
        focus,
        shellMode,
      });
    }

    return graph;
  };

  const copyToClipboard = async (value) => {
    if (!value) return;
    await navigator.clipboard?.writeText(value);
  };

  const useGeneratedSnippet = () => {
    if (!generatedSnippet?.value) return;
    setSparql(generatedSnippet.value);
    setSurfaceMode("sparql");
    setBottomTab("sparql");
  };

  const runGeneratedSnippet = async () => {
    if (!generatedSnippet?.value) return;
    setSparql(generatedSnippet.value);
    setSurfaceMode("sparql");
    await runQuery(generatedSnippet.value, "results");
  };

  const runQuery = async (nextQuery = sparql, preferredTab = "results") => {
    setRunning(true);
    setActivityMessage(null);
    setBottomTab(preferredTab);

    const startedAt = performance.now();

    try {
      const response = await fetch("/api/query", {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ sparql: nextQuery }),
      });
      const body = await response.json();
      const ms = body.ms ?? Math.round(performance.now() - startedAt);

      if (!response.ok) {
        setResult({
          cols: [],
          rows: [],
          count: 0,
          ms,
          error: body.error || `HTTP ${response.status}`,
          warning: null,
        });
        return;
      }

      setSqlText(body.sql || "-- translated SQL unavailable");
      setResult({
        cols: body.cols || [],
        rows: body.rows || [],
        count: body.count || 0,
        ms,
        error: null,
        warning: body.warning || null,
        parse: body.parse || null,
      });
    } catch (error) {
      setResult({
        cols: [],
        rows: [],
        count: 0,
        ms: Math.round(performance.now() - startedAt),
        error: String(error),
        warning: null,
      });
    } finally {
      setRunning(false);
    }
  };

  const handleSurfaceModeChange = (nextMode) => {
    setSurfaceMode(nextMode);

    if (nextMode === "sparql") {
      setBottomTab("sparql");
    } else if (nextMode === "sql") {
      setBottomTab("sql");
    }
  };

  const deriveResponsivePanels = (panels, width) => {
    if (width <= 960) {
      return {
        ...panels,
        left: false,
        right: false,
      };
    }

    if (width <= 1180) {
      return {
        ...panels,
        right: false,
      };
    }

    return panels;
  };

  const handleShellModeChange = (nextMode) => {
    const preset = WORKBENCH_STATE.MODE_PRESETS[nextMode] || WORKBENCH_STATE.MODE_PRESETS.browse;

    setShellMode(nextMode);
    setShellLayout((current) => ({
      ...current,
      shellMode: nextMode,
      panels: {
        ...current.panels,
        ...preset,
      },
    }));

    WORKBENCH_STATE.writeUrlState({
      graphId: selectedGraphId,
      focus: focusIri,
      shellMode: nextMode,
    });
  };

  const toggleShellPanel = (panelKey) => {
    setShellLayout((current) => ({
      ...current,
      panels: {
        ...current.panels,
        [panelKey]: !(current.panels?.[panelKey] ?? true),
      },
    }));
  };

  const handleUseQuickQuery = (query) => {
    setSparql(query.sparql);
    setSurfaceMode("sparql");
    setBottomTab("sparql");
  };

  const handleRunQuickQuery = async (query) => {
    setSparql(query.sparql);
    setSurfaceMode("sparql");
    await runQuery(query.sparql, "results");
  };

  const handleProgressionAction = async (action) => {
    if (!action) return;

    if (action.sparql) {
      setGeneratedSnippet({
        title: action.label,
        description: focusIri
          ? `Generated from ${focusIri}`
          : `Generated from ${selectedGraph?.label || "the current graph"}`,
        language: "SPARQL",
        value: action.sparql,
      });
    }

    if (action.kind === "run-query" && action.sparql) {
      setSparql(action.sparql);
      setSurfaceMode("sparql");
      await runQuery(action.sparql, "results");
      return;
    }

    if (action.kind === "copy-query" && action.sparql) {
      await navigator.clipboard?.writeText(action.sparql);
      return;
    }

    if (action.kind === "materialize" && selectedGraphId != null) {
      await handleMaterializeGraph(selectedGraphId, action.profile);
    }
  };

  const handleMaterializeGraph = async (graphId, profile) => {
    setRunning(true);
    setActivityMessage(`materializing ${profile}…`);

    try {
      const response = await fetch(`/api/graphs/${graphId}/materialize`, {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ profile }),
      });
      const body = await response.json();

      if (!response.ok) {
        throw new Error(body.error || `HTTP ${response.status}`);
      }

      const inferred = Number(body.inferred_triples_written ?? 0);
      startTransitionA(() => {
        setActivityMessage(
          `materialized ${profile}: +${inferred} inferred triple${inferred === 1 ? "" : "s"}`,
        );
      });
      await loadGraph(graphId);
    } catch (error) {
      setActivityMessage(`materialize failed: ${String(error)}`);
    } finally {
      setRunning(false);
    }
  };

  useEffectA(() => {
    const bootstrap = async () => {
      const urlState = WORKBENCH_STATE.readUrlState();
      const response = await fetch("/api/bootstrap", {
        headers: { Accept: "application/json" },
      });
      const body = await response.json();

      if (!response.ok) {
        throw new Error(body.error || `HTTP ${response.status}`);
      }

      setConn(body.conn);
      setGraphs(body.graphs || []);
      setGraphGroups(body.graphGroups || null);
      setExecutor(body.executor);
      setDbStats(body.dbStats);
      setSparql(body.defaultQuery);

      if (urlState.shellMode) {
        setShellMode(urlState.shellMode);
        setShellLayout((current) => ({
          ...current,
          shellMode: urlState.shellMode,
          panels: {
            ...current.panels,
            ...(WORKBENCH_STATE.MODE_PRESETS[urlState.shellMode] || {}),
          },
        }));
      }

      window.PGRDF_DATA = {
        ...window.PGRDF_DATA,
        GRAPHS: body.graphs || [],
        dbStats: body.dbStats,
      };

      const initialGraphId = urlState.graphId ?? body.selectedGraphId;

      if (initialGraphId != null) {
        const graph = await loadGraph(initialGraphId);

        if (urlState.focus) {
          await inspectReference(urlState.focus, initialGraphId, { pushHistory: false });
        }

        if (graph.quickQueries?.[0]) {
          await runQuery(graph.quickQueries[0].sparql, "results");
        } else {
          await runQuery(body.defaultQuery, "results");
        }
      }
    };

    bootstrap().catch((error) => {
      setResult({
        cols: [],
        rows: [],
        count: 0,
        ms: 0,
        error: String(error),
        warning: null,
      });
    });
  }, []);

  useEffectA(() => {
    WORKBENCH_STATE.writeStoredLayout({
      ...shellLayout,
      shellMode,
    });
  }, [shellLayout, shellMode]);

  useEffectA(() => {
    const onKey = (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        void runQuery();
      }
    };

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sparql]);

  useEffectA(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffectA(() => {
    const onPopState = () => {
      const next = WORKBENCH_STATE.readUrlState();

      setShellMode(next.shellMode || WORKBENCH_STATE.DEFAULT_SHELL_LAYOUT.shellMode);

      if (next.graphId != null) {
        void selectGraph(next.graphId, { focus: next.focus, pushHistory: false });
        return;
      }

      clearReferenceState();
    };

    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const selectedGraphSummary = graphs.find((graph) => graph.graphId === selectedGraphId) || selectedGraph;
  const shellPanels = shellLayout.panels || WORKBENCH_STATE.DEFAULT_SHELL_LAYOUT.panels;
  const responsivePanels = deriveResponsivePanels(shellPanels, viewportWidth);
  const bottomCollapsed = responsivePanels.bottom && viewportWidth <= 1180 && shellMode !== "compose";
  const bottomHeight = shellLayout.sizes?.bottom ?? WORKBENCH_STATE.DEFAULT_SHELL_LAYOUT.sizes.bottom;
  const progressionActions = window.buildProgressionActions({
    graph: selectedGraph,
    focusIri,
    quickQueries: selectedGraph?.quickQueries || [],
  });
  const setBottomHeight = (nextHeight) => {
    setShellLayout((current) => ({
      ...current,
      sizes: {
        ...current.sizes,
        bottom: nextHeight,
      },
    }));
  };

  return (
    <div className="app">
      <TopBar
        onRun={() => void runQuery()}
        running={running}
        conn={conn}
      />
      <WorkbenchShell
        shellMode={shellMode}
        panels={shellPanels}
        surfaceMode={surfaceMode}
        onSelectMode={handleShellModeChange}
        onSetSurfaceMode={handleSurfaceModeChange}
        onTogglePanel={toggleShellPanel}
      />
      <SubBar
        shellMode={shellMode}
        view={selectedGraphSummary?.label || "named graph explorer"}
        focus={focusIri}
        dbStats={dbStats}
      />
      <div
        className="app-shell"
        data-shell-mode={shellMode}
        data-left-open={responsivePanels.left ? "true" : "false"}
        data-right-open={responsivePanels.right ? "true" : "false"}
        data-bottom-open={responsivePanels.bottom ? "true" : "false"}
      >
        <div className="shell-panel shell-left" data-panel="left" hidden={!responsivePanels.left}>
          <Sidebar
            graphs={graphs}
            graphGroups={graphGroups}
            selectedGraphId={selectedGraphId}
            selectedGraph={selectedGraph}
            onSelectGraph={(graphId) => {
              void selectGraph(graphId);
            }}
            onRunQuickQuery={handleRunQuickQuery}
            executor={executor}
          />
        </div>

        <section className="shell-panel shell-center main" data-panel="center">
          <ProgressionRail actions={progressionActions} onAction={(action) => void handleProgressionAction(action)}/>
          {generatedSnippet && (
            <div className="generated-snippet-shell">
              <CodeBlockCard
                title={generatedSnippet.title}
                description={generatedSnippet.description}
                language={generatedSnippet.language}
                value={generatedSnippet.value}
                onUse={useGeneratedSnippet}
                onRun={() => void runGeneratedSnippet()}
                onCopy={(value) => void copyToClipboard(value)}
              />
            </div>
          )}
          <GraphDetailView
            graph={selectedGraph}
            executor={executor}
            lastQuery={result}
            activityMessage={activityMessage}
            focusIri={focusIri}
            onInspectReference={(iri) => {
              void inspectReference(iri);
            }}
            onUseQuickQuery={handleUseQuickQuery}
            onRunQuickQuery={handleRunQuickQuery}
            onMaterializeGraph={handleMaterializeGraph}
          />
        </section>

        <aside className="shell-panel shell-right" data-panel="right" hidden={!responsivePanels.right}>
          <ReferenceInspector
            graph={selectedGraph}
            focusIri={focusIri}
            references={references}
            loading={referenceLoading}
            error={referenceError}
            onInspect={(iri) => {
              void inspectReference(iri);
            }}
          />
        </aside>

        <div className="shell-panel shell-bottom" data-panel="bottom" hidden={!responsivePanels.bottom}>
          <BottomPanel
            sparql={sparql}
            setSparql={setSparql}
            sql={sqlText}
            result={result}
            running={running}
            tab={bottomTab}
            setTab={setBottomTab}
            height={bottomHeight}
            collapsed={bottomCollapsed}
            onCopyText={(value) => void copyToClipboard(value)}
            setHeight={setBottomHeight}
          />
        </div>
      </div>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")).render(<App/>);
