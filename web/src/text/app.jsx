import React from "react";
import "./styles.css";
import "./dark.css";
import * as API from "../lib/api.js";
import * as LIB from "../lib/lib.js";
import { WorkbenchState } from "./workbench-state.jsx";
import { TopBar, SubBar } from "./components/topbar.jsx";
import { WorkbenchShell } from "./components/workbench-shell.jsx";
import { Sidebar } from "./components/sidebar.jsx";
import { GraphDetailView, ReferenceInspector } from "./components/browser.jsx";
import { BottomPanel } from "./components/bottom.jsx";
import { ProgressionRail, buildProgressionActions } from "./components/progression-rail.jsx";
import { CodeBlockCard } from "./components/code-block-card.jsx";

// What the status line shows before the database has answered.
const BOOT_STATS = { triples: "0", inferred: "0", dict: "0", cache: "booting" };

const { startTransition: startTransitionA, useEffect: useEffectA, useRef: useRefA, useState: useStateA } = React;

const WORKBENCH_STATE = WorkbenchState;
const initialShellLayout = WORKBENCH_STATE.readStoredLayout();

const DWELL_MS = 400;                 // a selection must rest this long before its shape is computed
const REMEMBERED_GLANCES = 200;
const PARTS = ["classes", "predicates"];
const IDLE_PARTS = { classes: { status: "idle" }, predicates: { status: "idle" } };

// What the server already holds of a graph's shape, as the two shape cards show it.
function partsFromGlance(glance) {
  const parts = {};
  for (const part of PARTS) {
    const have = glance.shape[part];
    parts[part] = have
      ? { status: "ready", rows: have.rows, computedAt: have.computed_at, stale: glance.shape.state === "stale", kept: true }
      : { status: glance.shape.state === "computing" ? "computing" : "waiting" };
  }
  return parts;
}

function App({ chrome = null, openInGraph = null }) {
  const [door, setDoor] = useStateA(null);
  const [doorOutcome, setDoorOutcome] = useStateA(null);
  const [rows, setRows] = useStateA([]);
  const [totals, setTotals] = useStateA(null);
  const [listOutcome, setListOutcome] = useStateA(null);
  const [selectedGraphId, setSelectedGraphId] = useStateA(null);   // the selected graph's IRI
  const [glance, setGlance] = useStateA(null);
  const [glanceOutcome, setGlanceOutcome] = useStateA(null);
  const [parts, setParts] = useStateA(IDLE_PARTS);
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
  // A narrow window starts with the side panels hidden and the bottom panel folded; anything
  // the user opens or closes by hand stays the way they left it.
  const [chosenPanels, setChosenPanels] = useStateA({});
  const [bottomOpened, setBottomOpened] = useStateA(false);
  const [focusIri, setFocusIri] = useStateA(null);
  const [references, setReferences] = useStateA(null);
  const [referenceLoading, setReferenceLoading] = useStateA(false);
  const [referenceError, setReferenceError] = useStateA(null);
  const [generatedSnippet, setGeneratedSnippet] = useStateA(null);

  // What is selected right now, for answers that arrive later: one is drawn only if the
  // graph it describes is still the selected one.
  const selectedRef = useRefA(null);
  const glanceAbort = useRefA(null);
  const shapeAbort = useRefA(null);
  const referenceAbort = useRefA(null);
  const glances = useRefA(new Map());
  const rest = useRefA(LIB.untilSelectionRests(DWELL_MS));
  const doorRef = useRefA(null);

  const setPart = (part, value) => setParts((current) => ({ ...current, [part]: value }));

  const loadDoor = async () => {
    const o = await API.door();
    if (!o) return;
    doorRef.current = o.outcome === "result" ? o.data : null;
    setDoor(doorRef.current);
    setDoorOutcome(o.outcome === "result" ? null : o);
  };

  const loadList = async () => {
    const o = await API.graphs();
    if (!o) return [];
    if (o.outcome !== "result") {
      setListOutcome(o);
      return [];
    }
    setListOutcome(null);
    setRows(o.data.graphs);
    setTotals(o.data.totals);
    return o.data.graphs;
  };

  const computePart = async (iri, part, force, signal) => {
    setPart(part, { status: "computing" });
    const o = await API.shape(iri, part, { force, signal });
    if (!o || selectedRef.current !== iri) return;
    if (o.outcome !== "result") {
      setPart(part, { status: "error", outcome: o });
      return;
    }
    setPart(part, { status: "ready", rows: o.data.rows, computedAt: o.data.computed_at, stale: false, kept: o.data.stored });
    const seen = glances.current.get(iri);
    if (seen && o.data.stored) {
      seen.shape = { ...seen.shape, state: "cached", [part]: { rows: o.data.rows, computed_at: o.data.computed_at } };
    }
  };

  const clearReferenceState = () => {
    referenceAbort.current?.abort();
    setFocusIri(null);
    setReferences(null);
    setReferenceLoading(false);
    setReferenceError(null);
  };

  // What points at a node and what it points at, inside the selected graph: two scoped reads.
  const inspectReference = async (iri, graphIri = selectedRef.current, options = {}) => {
    const { pushHistory = true } = options;

    referenceAbort.current?.abort();
    setFocusIri(iri);
    setReferenceError(null);

    if (graphIri == null) {
      setReferences(null);
      setReferenceLoading(false);
      return;
    }
    if (!LIB.sparqlSafe(iri) || !LIB.sparqlSafe(graphIri)) {
      setReferences(null);
      setReferenceError("this name cannot be written in a SPARQL query");
      return;
    }

    setReferenceLoading(true);
    const ac = new AbortController();
    referenceAbort.current = ac;
    const scope = `GRAPH <${graphIri}>`;
    const [outbound, inbound] = await Promise.all([
      API.call("query", { query: `SELECT ?predicate ?object WHERE { ${scope} { <${iri}> ?predicate ?object } } LIMIT 50`, limit_rows: 50 }, ac.signal),
      API.call("query", { query: `SELECT ?subject ?predicate WHERE { ${scope} { ?subject ?predicate <${iri}> } } LIMIT 50`, limit_rows: 50 }, ac.signal),
    ]);
    if (!outbound || !inbound || ac.signal.aborted) return;

    const failed = [outbound, inbound].find((o) => o.outcome !== "result");
    if (failed) {
      setReferences(null);
      setReferenceError(LIB.outcomeLine(failed));
    } else {
      setReferences({ outbound: outbound.data.rows, inbound: inbound.data.rows });
      if (pushHistory) {
        WORKBENCH_STATE.writeUrlState({ graphId: graphIri, focus: iri, shellMode });
      }
    }
    setReferenceLoading(false);
  };

  // Selecting a graph draws at once from the list. One small request, the glance, follows.
  // The shape costs real work on a large graph, so it waits until the selection rests.
  const selectGraph = (iri, options = {}) => {
    const { focus = null, pushHistory = true } = options;

    glanceAbort.current?.abort();
    shapeAbort.current?.abort();
    rest.current.cancel();
    clearReferenceState();
    setGeneratedSnippet(null);

    selectedRef.current = iri;
    setSelectedGraphId(iri);
    const seen = glances.current.get(iri) || null;
    setGlance(seen);
    setGlanceOutcome(null);
    setParts(seen ? partsFromGlance(seen) : IDLE_PARTS);

    const forGlance = new AbortController();
    const forShape = new AbortController();
    glanceAbort.current = forGlance;
    shapeAbort.current = forShape;

    const arrived = API.glance(iri, forGlance.signal).then((o) => {
      if (!o || selectedRef.current !== iri) return null;
      if (o.outcome !== "result") {
        setGlanceOutcome(o);
        return null;
      }
      glances.current.delete(iri);
      glances.current.set(iri, o.data);
      if (glances.current.size > REMEMBERED_GLANCES) glances.current.delete(glances.current.keys().next().value);
      setGlance(o.data);
      setParts(partsFromGlance(o.data));
      return o.data;
    });

    rest.current(async () => {
      const g = await arrived;
      if (!g || selectedRef.current !== iri || forShape.signal.aborted) return;
      const size = g.row.asserted + g.row.inferred;
      const auto = doorRef.current?.server?.shape_auto_max_triples ?? 2000000;
      for (const part of PARTS) {
        if (g.shape.state === "cached" && g.shape[part]) continue;
        if (size > auto) {
          setPart(part, { status: "offer", size });
          continue;
        }
        await computePart(iri, part, false, forShape.signal);
        if (forShape.signal.aborted) return;
      }
    });

    if (pushHistory) {
      WORKBENCH_STATE.writeUrlState({ graphId: iri, focus, shellMode }, { replace: true });
    }
    if (focus) {
      void inspectReference(focus, iri, { pushHistory: false });
    }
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

  // The query runs through the query tool; the generated SQL and the parse come from explain.
  const runQuery = async (nextQuery = sparql, preferredTab = "results") => {
    setRunning(true);
    setActivityMessage(null);
    setBottomTab(preferredTab);
    setBottomOpened(true);

    const startedAt = performance.now();
    const form = LIB.queryForm(nextQuery);
    const [answer, explained] = await Promise.all([
      API.call("query", { query: nextQuery, form, limit_rows: 500 }),
      API.call("explain", { query: nextQuery }),
    ]);
    const ms = answer?.call?.elapsed_ms ?? Math.round(performance.now() - startedAt);
    const parse = explained?.outcome === "result" ? explained.data.parse : null;

    setSqlText(explained?.outcome === "result" && explained.data.sql
      ? explained.data.sql
      : `-- no SQL for this query\n-- ${explained ? LIB.outcomeLine(explained) : "the request was dropped"}`);

    if (!answer || answer.outcome !== "result") {
      setResult({
        cols: [], rows: [], count: 0, ms,
        error: answer ? LIB.outcomeLine(answer) : "the request was dropped",
        warning: null, parse,
      });
    } else {
      const table = LIB.resultTable(answer.data.rows || [], form === "select" ? parse?.variables : undefined);
      const stats = answer.data.last_call_stats || {};
      const warning = stats.path_depth_truncations > 0
        ? "a path was cut short: this answer is incomplete"
        : stats.filter_clauses_dropped > 0
          ? "a filter clause was dropped: this answer may hold too much"
          : answer.data.capped ? `capped at ${table.rows.length} rows` : null;
      setResult({ cols: table.cols, rows: table.rows, count: answer.data.row_count ?? table.rows.length, ms, error: null, warning, parse });
    }
    setRunning(false);
  };

  const handleSurfaceModeChange = (nextMode) => {
    setSurfaceMode(nextMode);

    if (nextMode === "sparql") {
      setBottomTab("sparql");
    } else if (nextMode === "sql") {
      setBottomTab("sql");
    }
  };

  const deriveResponsivePanels = (panels, width, chosen) => {
    const hide = width <= 960 ? ["left", "right"] : width <= 1180 ? ["right"] : [];
    const out = { ...panels };
    for (const key of hide) if (!chosen[key]) out[key] = false;
    return out;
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

  // Toggles what the user sees, which on a narrow window may differ from what is stored.
  const toggleShellPanel = (panelKey) => {
    const next = panelKey === "bottom"
      ? !(responsivePanels.bottom && !bottomCollapsed)
      : !responsivePanels[panelKey];
    setChosenPanels((current) => ({ ...current, [panelKey]: true }));
    if (panelKey === "bottom") setBottomOpened(next);
    setShellLayout((current) => ({
      ...current,
      panels: {
        ...current.panels,
        [panelKey]: next,
      },
    }));
  };

  const openBottomTab = (nextTab) => {
    setBottomTab(nextTab);
    setBottomOpened(true);
  };

  const handleUseQuickQuery = (query) => {
    setSparql(query.sparql);
    setSurfaceMode("sparql");
    openBottomTab("sparql");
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
          : `Generated from ${selectedGraphId || "the current graph"}`,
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

  // Materialize is the materialize tool. Whatever it answers is shown: a refusal by the
  // lifecycle order or by a lock is an answer, not an error of this page.
  const handleMaterializeGraph = async (iri, profile) => {
    setRunning(true);
    setActivityMessage(`materializing ${profile}…`);

    const o = await API.call("materialize", { iri, profile });
    startTransitionA(() => {
      setActivityMessage(!o ? "materialize: the request was dropped"
        : o.outcome === "result" ? `materialized ${profile} in ${o.call.elapsed_ms} ms`
        : `materialize ${profile}: ${LIB.outcomeLine(o)}`);
    });
    if (o?.outcome === "result") {
      glances.current.delete(iri);
      await loadList();
      if (selectedRef.current === iri) selectGraph(iri, { pushHistory: false });
    }
    setRunning(false);
  };

  useEffectA(() => {
    const urlState = WORKBENCH_STATE.readUrlState();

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

    void loadDoor();
    void loadList().then((listed) => {
      const initial = urlState.graphId ?? listed[0]?.iri ?? null;
      if (initial == null) return;
      selectGraph(initial, { focus: urlState.focus, pushHistory: false });
      const browse = LIB.quickQueries(initial)[0];
      if (browse) {
        setSparql(browse.sparql);
        void runQuery(browse.sparql, "results");
      }
    });

    // The server says which graphs changed. The list is read again, and the open graph
    // too if it is one of them.
    return API.events((changed) => {
      if (changed) for (const iri of changed) glances.current.delete(iri); else glances.current.clear();
      void loadList();
      const open = selectedRef.current;
      if (open && (changed === null || changed.includes(open))) selectGraph(open, { pushHistory: false });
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
        selectGraph(next.graphId, { focus: next.focus, pushHistory: false });
        return;
      }

      clearReferenceState();
    };

    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // ── what the panels are given ───────────────────────────────────────────────
  const listRow = rows.find((row) => row.iri === selectedGraphId) || null;
  const fullRow = glance?.row || null;
  const selectedGraph = selectedGraphId == null ? null : {
    graphId: selectedGraphId,
    iri: selectedGraphId,
    label: selectedGraphId,
    triples: fullRow?.asserted ?? listRow?.asserted ?? 0,
    asserted: fullRow?.asserted ?? listRow?.asserted ?? 0,
    inferred: fullRow?.inferred ?? listRow?.inferred ?? 0,
    state: fullRow?.state ?? listRow?.state ?? "untracked",
    materialization: fullRow?.materialization ?? listRow?.materialization ?? "unknown",
    locked: fullRow?.locked ?? listRow?.locked ?? false,
    verified: fullRow ? fullRow.counts_verified : listRow?.verified,
    row: fullRow,
    sample: glance?.sample || null,
    glanceOutcome,
    parts,
    quickQueries: LIB.quickQueries(selectedGraphId),
  };

  const problem = listOutcome || doorOutcome;
  const conn = {
    project: door?.door || "local",
    db: door?.posture || "pgrdf",
    version: door?.engine.version || null,
    uiVersion: door?.core.version || null,
    live: !!door && door.role.verdict === "confirmed",
    citable: door?.engine.citable,
    notCitable: door?.engine.not_citable,
    roleOk: door ? door.role.verdict === "confirmed" : undefined,
    role: door?.role.connected_as,
    floorMet: door?.floor.met,
    floor: door?.floor.required,
    unverified: totals?.unverified_graphs ?? 0,
  };
  const dbStats = totals
    ? {
        triples: LIB.fullCount(totals.asserted),
        inferred: LIB.fullCount(totals.inferred),
        dict: totals.terms != null ? LIB.fullCount(totals.terms) : "—",
        cache: problem ? "degraded" : "ok",
      }
    : { ...BOOT_STATS, cache: problem ? "degraded" : "booting" };
  const executor = {
    status: problem ? "degraded" : door && totals ? "ok" : "booting",
    door: door ? `${door.door} · ${door.posture}` : null,
    engine: door ? `pgRDF ${door.engine.version}${door.engine.citable ? "" : " · not citable"} · PG ${String(door.postgres).split(" ")[0]}` : null,
    role: door ? `${door.role.connected_as} · ${door.role.verdict}` : null,
    roleOk: door ? door.role.verdict === "confirmed" : true,
    graphs: totals
      ? `${LIB.fullCount(totals.graphs_listed)} of ${LIB.fullCount(totals.graphs_total)}${totals.scope === "own" ? " · own only" : ""}`
      : null,
    dictionaryCount: totals?.terms != null ? LIB.fullCount(totals.terms) : "—",
    warning: problem
      ? LIB.outcomeLine(problem)
      : totals?.unverified_graphs > 0
        ? `${totals.unverified_graphs} graphs have unverified counts: they are counted by scan on every read until recounted`
        : null,
  };

  const shellPanels = shellLayout.panels || WORKBENCH_STATE.DEFAULT_SHELL_LAYOUT.panels;
  const responsivePanels = deriveResponsivePanels(shellPanels, viewportWidth, chosenPanels);
  const bottomCollapsed = responsivePanels.bottom && viewportWidth <= 1180 && shellMode !== "compose" && !bottomOpened;
  const bottomHeight = shellLayout.sizes?.bottom ?? WORKBENCH_STATE.DEFAULT_SHELL_LAYOUT.sizes.bottom;
  const progressionActions = buildProgressionActions({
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
        chrome={chrome}
      />
      <WorkbenchShell
        shellMode={shellMode}
        panels={{ ...responsivePanels, bottom: responsivePanels.bottom && !bottomCollapsed }}
        surfaceMode={surfaceMode}
        onSelectMode={handleShellModeChange}
        onSetSurfaceMode={handleSurfaceModeChange}
        onTogglePanel={toggleShellPanel}
      />
      <SubBar
        shellMode={shellMode}
        view={selectedGraphId ? LIB.shortenMiddle(selectedGraphId, 60) : "named graph explorer"}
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
            graphs={rows}
            selectedGraphId={selectedGraphId}
            selectedGraph={selectedGraph}
            onSelectGraph={(iri) => {
              selectGraph(iri);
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
            onMap={openInGraph}
            onComputePart={(part, force) => {
              if (selectedRef.current) void computePart(selectedRef.current, part, force, shapeAbort.current?.signal);
            }}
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
            onMap={openInGraph}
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
            setTab={openBottomTab}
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

export default App;
