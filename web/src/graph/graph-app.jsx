import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { pressable } from "./press.js";
import * as API from "../lib/api.js";
import * as LIB from "../lib/lib.js";
import { Icon } from "../shell/icons.jsx";
import { typing } from "../shell/keys.js";
import { catalogModel, graphsUnder, lifecycle, localName, namespaceOf, zoomPick } from "./model.js";
import { schemaModel, classMapModel, classModel, diffModel, diffBindings, nameQueries, nameHits, NAME_SCAN_MAX, iriModel, rowsModel, drillQueries, drillable, crumb, degreeMap, expandModel, settleFrontier, frontierOf, withInstances, mapPredList, listNarrow, classLinked, INSTANCES_BESIDE, termWords, zoomPage, READING, EXPAND_SEEDS, INSTANCES, LINKS, trailFromSearch, trailToSearch, whereQueries, whereFrom, isIri } from "./drill.js";
import { Stage } from "./stage.jsx";
import { SECTION_HOPS, isolate, widen } from "./section.js";
import { whereParts, inferredNote } from "./where.js";
import { lensEdges, lensHubs, lensJudges, lensRules, nextMark, readLens, writeLens } from "./lens.js";
import { cardBelow, sheetHeight } from "./room.js";
import { describe, isAt, readVisited, remember, writeVisited } from "./visited.js";
import { IMPORTS_LIMIT, importsFrom, importsQueries } from "./imports.js";
import { relationsIndex, relationPairs, verdictOf, verdictWords, ago, busyMarks, judgedBy } from "./relations.js";
import { History } from "./history.jsx";
import { TopClasses } from "./top-classes.jsx";
import { cycle, isArrow, nearest, neighbours } from "./nav.js";
import { Help } from "./help.jsx";
import { save, stageSvg } from "./export.js";
import { ShaclPanel } from "./shacl-panel.jsx";
import { ViewPanel } from "./view-panel.jsx";
import { PlacesPanel } from "./places-panel.jsx";
import { PredsPanel } from "./preds-panel.jsx";
import { DEFAULT_FLAGS, flagger, readFlags, writeFlags } from "./flags.js";
import { addBookmark, exportBookmarks, importBookmarks, isHere, readBookmarks, removeBookmark, renameBookmark, suggestName, writeBookmarks } from "./bookmarks.js";
import { SPACING, TONES, readPrefs, readTone, writePrefs, writeTone } from "./prefs.js";
import { forSelection } from "../lib/queries.js";
import { badgeText, layersFrom, lensFromRead, shapeQueries } from "../lib/shacl.js";
import { CallsPanel, DoorPanel, DrillCard, GraphsPanel, LogPanel, McpPanel, QueriesPanel, QueryPanel, ResultsPanel } from "./panels.jsx";
import "./frame.css";

// Graph mode: the stage fills the window; panels sit on its edges and fold to their rail
// icon (remembered in this browser); the query and its answer sit on the bottom deck.

// The catalog card names this many verdicts of a shapes graph (plus every failing one).
const JUDGED_SHOWN = 4;
const PANELS = [
  { id: "graphs", edge: "left", title: "graphs", icon: "stack" },
  { id: "queries", edge: "left", title: "quick queries", icon: "query" },
  { id: "shacl", edge: "left", title: "shacl layers", icon: "shield" },
  { id: "preds", edge: "left", title: "predicates", tip: "which links of the term on the stage are drawn: shown, folded to a count, or hidden", icon: "filter" },
  { id: "view", edge: "left", title: "view · spacing, motion, tone", icon: "sliders" },
  { id: "places", edge: "right", title: "places", tip: "places of interest — b saves where you are, shift+b opens this", icon: "pin" },
  { id: "mcp", edge: "right", title: "mcp · agents", icon: "agents" },
  { id: "door", edge: "right", title: "door", icon: "door" },
  { id: "calls", edge: "right", title: "calls", icon: "list" },
  { id: "log", edge: "right", title: "log", icon: "log" },
  { id: "query", edge: "deck", title: "query", icon: "code" },
  { id: "results", edge: "deck", title: "results", icon: "table" },
];
const DEFAULT_OPEN = { graphs: true, queries: true, shacl: false, view: false, preds: false, places: false, mcp: true, door: false, calls: true, log: false, query: false, results: false };
const PANEL_W = 272;
// A class level draws at most this many instances, a page at a time.
const PAGES_CAP = 400;
const CARD_W = 310;
// The two lists read up to this many classes and predicates (the biggest first).
const LIST_TOP = 60;

// A narrow window starts with fewer panels open, so the stage keeps room; after that the
// user's own choices are remembered.
const readOpen = () => {
  const narrow = innerWidth < 1200 ? { queries: false, calls: false, door: false, mcp: false }
    : innerWidth < 1280 ? { queries: false, calls: false, door: false } : {};
  try {
    const stored = localStorage.getItem("pgrdf.graph.panels");
    return stored ? { ...DEFAULT_OPEN, ...JSON.parse(stored) } : { ...DEFAULT_OPEN, ...narrow };
  } catch { return { ...DEFAULT_OPEN, ...narrow }; }
};

const NO_EXPANSION = new Map();
const pct = (x) => (x > 0 && x < 0.001 ? "<0.1%" : `${Math.round(x * 1000) / 10}%`);
const uniqueLinks = (ls) => { const seen = new Set(); return ls.filter((l) => { const k = `${l.out}|${l.p}|${l.other?.id}`; return !seen.has(k) && seen.add(k); }); };

// The predicates of the term on the stage, out then in, most links first: from the true counts
// when they were read, else from the rows.
function predList(d) {
  const out = new Map();
  const add = (dir, p, n) => { const k = `${dir}:${p}`; out.set(k, { p, dir, n: (out.get(k)?.n || 0) + n }); };
  if (d.degrees) {
    for (const dir of ["out", "in"]) for (const [p, n] of d.degrees[dir] || []) add(dir, p, n);
  } else {
    for (const r of d.out || []) if (typeof r.p === "string") add("out", r.p, 1);
    for (const r of d.in || []) if (typeof r.p === "string") add("in", r.p, 1);
  }
  return [...out.values()].sort((a, b) => (a.dir === b.dir ? b.n - a.n : a.dir === "out" ? -1 : 1));
}

function Panel({ def, num, numBad, onFold, onRoom, tabs, recent, children }) {
  return (
    <section className={"k-panel" + (recent ? " recent" : "")} data-panel={def.id}>
      <h3>
        {/* In a crowded dock, its title gives this panel the room (the others keep their heads). */}
        {onRoom && !recent ? <button className="htitle" title="give this panel the room in its dock" onClick={onRoom}>{def.title}</button> : <span>{def.title}</span>}{tabs}
        {num != null && <span className={"num" + (numBad ? " bad" : "")}>{num}</span>}
        <button className="hbtn" title="put away" onClick={onFold}><Icon name="fold" size={11}/></button>
      </h3>
      <div className="k-body">{children}</div>
    </section>
  );
}

export default function GraphApp({ chrome, theme, openInText }) {
  const [door, setDoor] = useState(null);
  const [graphs, setGraphs] = useState([]);
  const [totals, setTotals] = useState(null);
  const [live, setLive] = useState(null);
  const [mcp, setMcp] = useState(null);
  const [switching, setSwitching] = useState(false);
  const [calls, setCalls] = useState([]);
  const [open, setOpen] = useState(readOpen);
  const [bare, setBare] = useState(false);
  // The help card opens by itself once, on the first visit.
  const [help, setHelp] = useState(() => { try { return !localStorage.getItem("pgrdf.help.seen"); } catch { return false; } });
  const closeHelp = useCallback(() => { setHelp(false); try { localStorage.setItem("pgrdf.help.seen", "1"); } catch { /* private mode */ } }, []);
  // Arriving from the text workbench, the graph it had selected (?graph=) is selected here.
  // Below the catalog, a shared link or a reload carries the selection too (?sel=).
  const [selected, setSelected] = useState(() => {
    const params = new URLSearchParams(location.search);
    const g = params.get("graph");
    if (trailFromSearch(location.search).length) return params.get("sel") || null;
    return g ? `g:${g}` : null;
  });
  const [toast, setToast] = useState(null);
  const [sparql, setSparql] = useState("SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } LIMIT 25");
  const [queryTab, setQueryTab] = useState("sparql");
  const [sql, setSql] = useState("");
  const [result, setResult] = useState(null);
  const [running, setRunning] = useState(false);
  const [fitSignal, setFitSignal] = useState(0);
  const [room, setRoom] = useState(null);
  // A phone-sized window: panels lie over the stage one at a time (the solo panel), and the
  // choices kept for a wide window are left alone.
  const [phone, setPhone] = useState(() => innerWidth < 760);
  const [solo, setSolo] = useState(null);
  // A middling window (a tablet, a small laptop window): one side dock at a time, the side
  // last used, so the stage keeps a useful gap.
  const [middling, setMiddling] = useState(() => innerWidth >= 760 && innerWidth < 1280);
  const [side, setSide] = useState("left");
  // The panel opened last on each edge gets the room; the others keep a few lines and scroll.
  const [recent, setRecent] = useState({ left: "graphs", right: "mcp", deck: "results" });
  // View preferences (spacing, motion, wheel, lines) and the theme's tone, kept in this browser.
  const [prefs, setPrefsState] = useState(readPrefs);
  // A value or an updater, like React's own setter; what is kept is always the result.
  const setPrefs = useCallback((next) => setPrefsState((cur) => {
    const p = typeof next === "function" ? next(cur) : next;
    writePrefs(p);
    return p;
  }), []);
  // Places of interest, newest first.
  const [places, setPlacesState] = useState(readBookmarks);
  const setPlaces = useCallback((next) => { setPlacesState(next); writeBookmarks(next); }, []);
  const [toneTick, setToneTick] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const tone = useMemo(() => readTone(theme), [theme, toneTick]);
  useEffect(() => { document.documentElement.dataset.tone = tone; }, [tone]);
  const [opened, setOpened] = useState(() => new Set());
  const [closed, setClosed] = useState(() => new Set());
  // The trail below the catalog: [] is the catalog; then a graph, a class, a term, …
  const [trail, setTrail] = useState(() => trailFromSearch(location.search));
  const [drill, setDrill] = useState({ for: "" });
  // Rows drawn on the stage from a result (the "rows" level holds no query of its own).
  const [pinned, setPinned] = useState(null);
  // The SHACL lens: a shapes graph's targets (and, after a validation, its failing nodes)
  // marked on whatever level is on the stage.
  const [lens, setLens] = useState(() => readLens());
  // Every act on the lens counts: an answer read for an older one (a place's lens) is dropped.
  const lensAct = useRef(0);
  // A lens from the panel keeps the time its shapes were read (the pill says it).
  const putLens = useCallback((l) => { lensAct.current += 1; setLens(l ? { ...l, at: l.at ?? Date.now() } : null); }, []);
  // "Where these apply" answers late: it joins the lens only if that lens is still on.
  const lensApplies = useCallback((shapes, applies, capped) => setLens((l) => (l?.shapes === shapes ? { ...l, applies, appliesCapped: !!capped } : l)), []);
  useEffect(() => { writeLens(lens); }, [lens]);
  // "Go to an IRI" (key i): where it lives, then explore it there.
  const [goto, setGoto] = useState(null);
  // The field as it is now: an answer that comes back after Esc, or after the text changed, is dropped.
  const gotoRef = useRef(null);
  gotoRef.current = goto;
  const deckRef = useRef(null);
  const filterRef = useRef(null);
  const navRef = useRef(null);
  const anchorRef = useRef(null);
  const toastTimer = useRef(null);

  // Every toast, and every query's outcome, stays in the log (newest first).
  const [log, setLog] = useState([]);
  const note = useCallback((text, kind = "") => setLog((l) => [{ at: Date.now(), text, kind }, ...l].slice(0, 200)), []);
  const say = useCallback((text, kind = "") => {
    note(text, kind);
    clearTimeout(toastTimer.current);
    setToast({ text, kind });
    toastTimer.current = setTimeout(() => setToast(null), kind === "bad" ? 6000 : 2600);
  }, []);

  // owl:imports between graphs: two small reads over every graph once the catalogue is known
  // (again only when the number of graphs changes); the catalog draws them dashed.
  const [imports, setImports] = useState([]);
  useEffect(() => {
    if (!graphs.length) return undefined;
    const ac = new AbortController();
    const ask = (query) => API.call("query", { query, limit_rows: IMPORTS_LIMIT, timeout_s: 20 }, ac.signal);
    Promise.all([ask(importsQueries.imports), ask(importsQueries.ontologies)]).then(([i, o]) => {
      if (ac.signal.aborted) return;
      if (i?.outcome !== "result" || o?.outcome !== "result") {
        note(`owl:imports could not be read: ${LIB.outcomeLine(i?.outcome !== "result" ? i : o)}`, "warn");
        return;
      }
      const { pairs, outside } = importsFrom(i.data.rows, o.data.rows, graphs.map((g) => g.iri));
      setImports(pairs);
      note(`owl:imports: ${pairs.length} between graphs held here, ${outside} to ontologies not loaded`);
    }, () => {});
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graphs.length]);

  // What the engine recorded between graphs (verdicts, carves, copies): read with the
  // catalogue and again whenever its newest act moves (the server answers from its cache).
  const [rel, setRel] = useState(() => new Map());
  const [relTick, setRelTick] = useState(0);
  useEffect(() => {
    if (!graphs.length) return undefined;
    const ac = new AbortController();
    API.relations(ac.signal).then((o) => {
      if (!o || ac.signal.aborted) return;
      if (o.outcome !== "result") { note(`the engine's record could not be read: ${LIB.outcomeLine(o)}`, "warn"); return; }
      setRel(relationsIndex(o.data));
    }, () => {});
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graphs.length, relTick]);
  const verdicts = useMemo(() => new Map([...rel].filter(([, g]) => g.verdict).map(([iri, g]) => [iri, g.verdict])), [rel]);
  const relPairs = useMemo(() => relationPairs(rel, graphs.map((g) => g.iri)), [rel, graphs]);

  // ─── what the server knows ───
  // Losing the server or the database raises a banner that retries with backoff; the stage
  // keeps what it has. Getting it back says so.
  const [lost, setLost] = useState(null);
  const loadGraphs = useCallback(async () => {
    const o = await API.graphs();
    if (!o) return;
    if (o.outcome !== "result") {
      setLive(false);
      const why = LIB.outcomeLine(o);
      setLost((l) => (l ? { ...l, why } : { why, tries: 0, since: Date.now() }));
      return;
    }
    setLive(true);
    setLost(null);
    setGraphs(o.data.graphs);
    setTotals(o.data.totals);
  }, [say]);
  const loadDoor = useCallback(async () => {
    const o = await API.door();
    if (!o) return;
    setDoor(o.outcome === "result" ? o.data : { error: LIB.outcomeLine(o) });
  }, []);
  const loadMcp = useCallback(async () => {
    const o = await API.mcp();
    if (!o) return;
    setMcp(o.outcome === "result" ? o.data : { error: LIB.outcomeLine(o) });
  }, []);
  const loadCalls = useCallback(async () => {
    const o = await API.calls();
    if (o?.outcome === "result") setCalls(o.data.calls || []);
  }, []);

  // What the engine is working on right now, graph by graph (an event when it changes).
  const [busy, setBusy] = useState(() => new Map());
  const takeBusy = useCallback((rows) => {
    const m = new Map();
    for (const r of rows || []) if (r?.graph_iri) m.set(r.graph_iri, [...(m.get(r.graph_iri) || []), r]);
    setBusy(m);
  }, []);
  // The event only says when the set changes: after a reconnect, ask for the whole set again
  // (a job that ended while the stream was down would otherwise pulse on).
  const loadBusy = useCallback(() => {
    void API.request("/api/graphs/activity").then((o) => { if (o?.outcome === "result") takeBusy(o.data.busy); });
  }, [takeBusy]);
  useEffect(() => {
    void loadDoor(); void loadGraphs(); void loadMcp(); void loadCalls();
    let mcpTimer = null;
    const stop = API.subscribe({
      open: () => { void loadGraphs(); loadBusy(); },
      error: () => void loadGraphs(),
      inventory: () => { void loadGraphs(); setRelTick((t) => t + 1); },
      call: (d) => {
        const c = d.call;
        if (!c) return;
        setCalls((cur) => [c, ...cur.filter((x) => x.id !== c.id)].slice(0, 100));
      },
      mcp: () => { clearTimeout(mcpTimer); mcpTimer = setTimeout(() => void loadMcp(), 150); },
      activity: (d) => takeBusy(d.busy),
    });
    // Ages and "active in the last 5 minutes" move with the clock, not only with events.
    const tick = setInterval(() => void loadMcp(), 15000);
    return () => { stop(); clearInterval(tick); clearTimeout(mcpTimer); };
  }, [loadDoor, loadGraphs, loadMcp, loadCalls, loadBusy]);

  const wasLost = useRef(false);
  useEffect(() => {
    if (lost) { if (!wasLost.current) note(`lost: ${lost.why}`, "bad"); wasLost.current = true; return undefined; }
    if (wasLost.current) { say("connected again", "ok"); void loadDoor(); void loadMcp(); loadBusy(); }
    wasLost.current = false;
    return undefined;
  }, [lost, note, say, loadDoor, loadMcp, loadBusy]);
  const lostTries = lost?.tries ?? -1;
  useEffect(() => {
    if (lostTries < 0) return undefined;
    const t = setTimeout(() => {
      setLost((l) => l && { ...l, tries: l.tries + 1 });
      void loadGraphs();
    }, Math.min(30000, 2000 * 2 ** lostTries));
    return () => clearTimeout(t);
  }, [lostTries, loadGraphs]);

  // ─── the level on the stage: the catalog, or one graph seen closer ───
  const level = trail.length ? trail[trail.length - 1] : null;
  const levelKey = level ? JSON.stringify(level) : "";
  // Predicate flags, per graph: which links of a term are drawn.
  const [flags, setFlagsState] = useState(DEFAULT_FLAGS);
  useEffect(() => { setFlagsState(level?.graph ? readFlags(level.graph) : DEFAULT_FLAGS); }, [level?.graph]);
  const setFlags = useCallback((f) => { setFlagsState(f); if (level?.graph) writeFlags(level.graph, f); }, [level?.graph]);
  const flag = useMemo(() => flagger(flags), [flags]);
  // Terms expanded in place at this level (E, double-click, or a hop with h).
  const [expansion, setExpansion] = useState({ for: "", items: new Map() });
  const levelKeyRef = useRef(levelKey);
  levelKeyRef.current = levelKey;
  const expanded = expansion.for === levelKey ? expansion.items : NO_EXPANSION;
  // A class's instances past the first page, read a page at a time (the "+ N more" box).
  // A class reached without its count (an address, a place, the visited list) reads it once,
  // beside its first page and without holding it up; kept while graph mode is open.
  const counts = useRef(new Map());
  const [, setCountTick] = useState(0);
  const classKey = level?.kind === "class" ? `${level.graph}|${level.cls}` : "";
  const classCount = level?.kind === "class" ? level.count ?? counts.current.get(classKey) ?? null : null;
  useEffect(() => {
    if (!classKey || level.count != null || counts.current.has(classKey) || !drillable(level)) return undefined;
    const ac = new AbortController();
    API.call("query", { query: drillQueries.classCount(level.graph, level.cls), limit_rows: 1, timeout_s: 20 }, ac.signal).then((o) => {
      const n = o?.outcome === "result" ? Number(o.data.rows?.[0]?.n) : NaN;
      if (ac.signal.aborted || !Number.isFinite(n)) return;
      counts.current.set(classKey, n);
      setCountTick((t) => t + 1);
    });
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [classKey]);
  const [pagesState, setPages] = useState({ for: "", rows: [], full: false, reading: false });
  const pages = pagesState.for === levelKey ? pagesState : { for: levelKey, rows: [], full: false, reading: false };
  useEffect(() => {
    if (!level) return undefined;
    if (level.kind === "rows") { setDrill({ for: levelKey }); return undefined; }
    if (!drillable(level)) { setDrill({ for: levelKey, error: "this name cannot be written in a SPARQL query" }); return undefined; }
    const ac = new AbortController();
    const why = (o) => (o ? LIB.outcomeLine(o) : "the request was dropped");
    const rows = (o) => (o?.outcome === "result" ? o.data.rows || [] : null);
    setDrill({ for: levelKey, loading: true });
    (async () => {
      let next;
      if (level.kind === "diff") {
        const o = await API.request(`/api/graphs/diff?a=${encodeURIComponent(level.a)}&b=${encodeURIComponent(level.b)}`, { signal: ac.signal });
        next = { diff: o?.outcome === "result" ? o.data : null, error: o?.outcome === "result" ? null : why(o) };
      } else if (level.kind === "schema") {
        const [c, p, m] = await Promise.all([
          API.shape(level.graph, "classes", { signal: ac.signal, top: LIST_TOP }),
          API.shape(level.graph, "predicates", { signal: ac.signal, top: LIST_TOP }),
          API.shape(level.graph, "links", { signal: ac.signal }),
        ]);
        const bad = [c, p].find((o) => o?.outcome !== "result");
        // The class map is a bonus: without it the level draws its lists, and says why.
        // A list is complete when the server says it held every row (an older server does not say: unknown).
        const all = (o) => (o?.outcome === "result" && typeof o.data?.complete === "boolean" ? o.data.complete : null);
        next = { classes: rows(c), predicates: rows(p), complete: { classes: all(c), predicates: all(p) }, error: bad ? why(bad) : null,
          map: m?.outcome === "result" ? m.data : null, mapWhy: m?.outcome === "result" ? null : why(m) };
      } else if (level.kind === "class") {
        const o = await API.call("query", { query: drillQueries.instances(level.graph, level.cls), limit_rows: INSTANCES }, ac.signal);
        next = { rows: rows(o), error: o?.outcome === "result" ? null : why(o) };
      } else {
        // The links (capped) and, beside them, how many each predicate really has.
        const [out, inn, dOut, dIn] = await Promise.all([
          API.call("query", { query: drillQueries.out(level.graph, level.iri), limit_rows: LINKS }, ac.signal),
          API.call("query", { query: drillQueries.in(level.graph, level.iri), limit_rows: LINKS }, ac.signal),
          API.call("query", { query: drillQueries.degreeOut(level.graph, level.iri), limit_rows: 300, timeout_s: 20 }, ac.signal),
          API.call("query", { query: drillQueries.degreeIn(level.graph, level.iri), limit_rows: 300, timeout_s: 20 }, ac.signal),
        ]);
        const bad = [out, inn].find((o) => o?.outcome !== "result");
        // The counts are a bonus: without them the level still draws, as before.
        const degrees = rows(dOut) && rows(dIn) ? { out: degreeMap(rows(dOut)), in: degreeMap(rows(dIn)) } : null;
        next = { out: rows(out), in: rows(inn), degrees, error: bad ? why(bad) : null };
      }
      if (!ac.signal.aborted) setDrill({ for: levelKey, ...next });
    })();
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [levelKey]);
  useEffect(() => { if (drill.error) say(drill.error, "bad"); }, [drill.error, say]);
  // A long trail scrolls: the level you are on stays in view (on a phone, mostly the last).
  const trailRef = useRef(null);
  useLayoutEffect(() => {
    const nav = trailRef.current;
    const on = nav?.querySelector("button.on");
    if (!nav || !on) return;
    const right = on.offsetLeft + on.offsetWidth + 8 - nav.clientWidth;
    nav.scrollLeft = right > nav.scrollLeft ? right : Math.min(nav.scrollLeft, Math.max(0, on.offsetLeft - 8));
  }, [trail]);
  // Every level gone to, for the places panel's "visited" list.
  const [visited, setVisited] = useState(readVisited);
  useEffect(() => {
    if (!trail.length) return;
    setVisited((v) => { const next = remember(v, trail); writeVisited(next); return next; });
  }, [trail]);
  // The address follows the trail (replaced, not pushed: Backspace is the way back).
  useEffect(() => {
    const search = trailToSearch(location.search, trail);
    if (search !== location.search) history.replaceState(history.state, "", `${location.pathname}${search}${location.hash}`);
  }, [trail]);
  // A new level is fitted to the window as it settles, unless it arrives with a selection (a
  // bookmark): then the stage flies to that instead.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (!selected) setFitSignal((n) => n + 1); }, [levelKey]);
  // Inside a graph its quick queries matter more than the list of every graph: they get the
  // left dock's room; back on the catalog, the list has it again.
  const inside = !!level;
  useEffect(() => { setRecent((r) => (r.left === "graphs" || r.left === "queries" ? { ...r, left: inside ? "queries" : "graphs" } : r)); }, [inside]);

  const keepOpen = selected?.startsWith("g:") ? selected.slice(2) : null;
  const graphRow = level ? graphs.find((g) => g.iri === level.graph) : null;
  const fullModel = useMemo(() => {
    if (!level) return catalogModel(graphs, door && !door.error ? door : null, opened, closed, keepOpen, prefs.imports ? imports : [], { verdicts, relations: prefs.verdicts ? relPairs : [] });
    const d = drill.for === levelKey ? drill : { loading: true };
    const note = d.loading ? READING : d.error ? "could not be read" : "";
    if (level.kind === "schema") {
      const map = prefs.schemaView === "map" && d.map ? classMapModel(graphRow || { iri: level.graph }, d.map, d.classes, flag) : null;
      // At this level an expansion is a class with some of its instances beside it.
      return withInstances(map?.nodes.length ? map : schemaModel(graphRow || { iri: level.graph }, d.classes, d.predicates, note, d.complete), expanded);
    }
    if (level.kind === "class") {
      const rows = d.rows ? [...d.rows, ...pages.rows] : d.rows;
      // Unknown count: there may be more while the last page read came back full.
      const more = pages.rows.length ? pages.full : (d.rows?.length || 0) >= INSTANCES;
      return classModel(level.graph, level.cls, classCount, rows, note, { more, paging: pages.reading });
    }
    if (level.kind === "diff") return d.diff ? diffModel(d.diff, level.a, level.b) : { key: `diff:${level.a}:${level.b}:-`, nodes: [{ id: "c", kind: "door", label: "A ↔ B", sub: note || READING, val: "", w: 0, h: 38, state: d.error ? undefined : "reading" }], edges: [] };
    if (level.kind === "rows") return pinned ? rowsModel(pinned.cols, pinned.rows, level.label) : { key: "rows:none", nodes: [], edges: [] };
    return expandModel(iriModel(level.graph, level.iri, d.out, d.in, note, d.degrees, flag), expanded, flag);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graphs, door, opened, closed, keepOpen, levelKey, drill, graphRow, pinned, imports, prefs.imports, flag, expanded, verdicts, relPairs, prefs.verdicts, prefs.schemaView, pages, classCount]);
  // A section of this level (o): the selection and what is near it, the rest set aside.
  const [sectionState, setSection] = useState(null);
  const section = sectionState?.for === levelKey ? sectionState : null;
  const model = useMemo(() => isolate(fullModel, section), [fullModel, section]);
  const levelFailed = !!level && drill.for === levelKey && !!drill.error;
  const where = useMemo(() => (levelFailed ? [] : whereParts(level, fullModel, prefs.schemaView)), [level, fullModel, prefs.schemaView, levelFailed]);
  // The class map is on the stage (its links part read): the predicates panel lists its links.
  const onMap = level?.kind === "schema" && prefs.schemaView === "map" && drill.for === levelKey && !!drill.map && fullModel.left != null;
  const whereText = where.map((p) => (typeof p === "string" ? p : p.text)).join(" · ");
  // With a lens on, the line also says when its shapes judge what this level is about (not kept with places).
  const judged = where.length && lens ? lensJudges(level, fullModel, lens.targets) : null;
  const inferred = where.length ? inferredNote(level, graphRow) : null;
  // For screen readers: arriving at a level, its line is said once (not on every update).
  const [arrived, setArrived] = useState({ key: "", text: "" });
  useEffect(() => {
    if (!level || !whereText || arrived.key === levelKey) return;
    setArrived({ key: levelKey, text: `${crumb(level)}: ${[whereText, judged, inferred && `${inferred.text}; links cannot be marked inferred or stored`].filter(Boolean).join(" · ")}` });
  }, [level, levelKey, whereText, arrived.key, judged, inferred]);
  // The visited list says what each level held, once it has been read.
  useEffect(() => {
    if (!whereText) return;
    setVisited((v) => { const next = describe(v, trail, whereText); if (next !== v) writeVisited(next); return next; });
  }, [whereText, trail]);
  const widenSection = useCallback(() => {
    const next = widen(section, selected);
    if (!next) { say("select a box first: o keeps it and what is near it"); return; }
    setSection({ ...next, for: levelKey });
    setFitSignal((n) => n + 1);
  }, [section, selected, levelKey, say]);
  const showAll = useCallback(() => { setSection(null); setFitSignal((n) => n + 1); }, []);
  // The pill's "wider" keeps the same seeds (o on another box starts a section there).
  const wider = useCallback(() => {
    if (!section) return;
    setSection({ ...section, hops: Math.min(SECTION_HOPS, section.hops + 1), for: levelKey });
    setFitSignal((n) => n + 1);
  }, [section, levelKey]);
  // A box selected from outside the stage (a list, a place, a name) that the section hides:
  // the section moves to it rather than leave the selection unseen.
  useEffect(() => {
    if (!section || !selected || model.nodes.some((n) => n.id === selected)) return;
    if (!fullModel.nodes.some((n) => n.id === selected)) return;
    setSection({ seeds: [selected], hops: section.hops, for: levelKey });
    note("the section moved to the selection");
  }, [selected, section, model, fullModel, levelKey, note]);
  const nodeById = useMemo(() => new Map(model.nodes.map((n) => [n.id, n])), [model]);
  // The links the lens's shapes constrain: on a class map its edges, at a term its predicate boxes.
  const lensLinks = useMemo(() => (lens?.links ? { edges: lensEdges(model, lens.links), hubs: lensHubs(model, lens.links) } : null), [lens, model]);
  const lensMarks = useMemo(() => {
    if (!lens) return null;
    const out = new Map();
    for (const n of model.nodes) {
      // On the catalog, a folded namespace that holds a graph "where these apply" found: dashed, so the way in is in view.
      if (n.id.startsWith("ns:")) {
        if (!n.open && n.ns && lens.applies && [...lens.applies].some((g) => g.startsWith(n.ns))) out.set(n.id, "lens-path");
        continue;
      }
      if (!n.iri) continue;
      if (lens.failing?.has(n.iri)) out.set(n.id, "lens-fail");
      else if (lens.targets.has(n.iri)) out.set(n.id, "lens-target");
      // On the catalog: the graphs "where these apply" found.
      else if (n.id.startsWith("g:") && lens.applies?.has(n.iri)) out.set(n.id, "lens-target");
      else if (lensLinks?.hubs.has(n.id)) out.set(n.id, "lens-path");
    }
    return out;
  }, [lens, model, lensLinks]);
  // A graph the engine is working on pulses: its box, or the closed namespace that holds it.
  // The two lists narrowed by a few letters (a field in the trail): the rest fade.
  const [listText, setListText] = useState("");
  useEffect(() => setListText(""), [levelKey]);
  // (the lists also stand in when a graph has no class map, whatever the switch says)
  const narrowed = useMemo(() => (level?.kind === "schema" ? listNarrow(model.nodes, listText) : null),
    [level?.kind, model, listText]);
  const marks = useMemo(() => {
    const base = busyMarks(model.nodes, busy, lensMarks);
    if (!narrowed?.faded.size) return base;
    const out = new Map(base || []);
    for (const id of narrowed.faded) out.set(id, `${out.get(id) || ""} faded`.trim());
    return out;
  }, [busy, lensMarks, model, narrowed]);
  // With the lens on, a targeted class's box carries a badge: its constraints, layer by layer.
  const badges = useMemo(() => {
    if (!lens?.badges) return null;
    const out = new Map();
    for (const n of model.nodes) if (n.iri && lens.badges.has(n.iri)) out.set(n.id, badgeText(lens.badges.get(n.iri)));
    return out;
  }, [lens, model]);
  const selectedNode = selected ? nodeById.get(selected) : null;
  // The terms drawn on the stage now (the results deck marks them).
  // The centre is where you are, not a box to select: its IRI is not marked.
  const stageIris = useMemo(() => new Set(model.nodes.filter((n) => n.id !== "c").map((n) => n.iri).filter(Boolean)), [model]);
  // A selected class or term that is not the centre: its own words, read once (a moment after
  // the selection settles, so walking with the arrows asks for little) and kept for this tab.
  const wordsCache = useRef(new Map());
  const [heldWords, setHeldWords] = useState({ key: "", words: null });
  useEffect(() => {
    const n = selectedNode;
    const g = level?.graph;
    if (!n?.iri || !g || !isIri(g) || !isIri(n.iri) || !["iri", "class", "pred"].includes(n.role)) return undefined;
    if (level.kind === "iri" && n.id === "c") return undefined;
    const key = `${g} ${n.iri}`;
    if (wordsCache.current.has(key)) { setHeldWords({ key, words: wordsCache.current.get(key) }); return undefined; }
    const ac = new AbortController();
    const t = setTimeout(async () => {
      const o = await API.call("query", { query: drillQueries.words(g, n.iri), limit_rows: 24, timeout_s: 10 }, ac.signal);
      if (ac.signal.aborted || o?.outcome !== "result") return;
      const w = termWords(o.data.rows || []);
      if (wordsCache.current.size > 400) wordsCache.current.clear();
      wordsCache.current.set(key, w);
      setHeldWords({ key, words: w });
    }, 250);
    return () => { clearTimeout(t); ac.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedNode?.id, selectedNode?.iri, level?.graph, level?.kind]);
  const selectedIri = !level && selectedNode?.kind === "graph" ? selectedNode.iri : null;
  // The graph everything else is about: the one explored, or the one selected.
  const focusGraph = level?.graph ?? selectedIri;

  // ─── places of interest ───
  const placeName = suggestName(trail.map(crumb), selectedNode ? (selectedNode.short || selectedNode.label) : null);
  const cantSave = level?.kind === "rows" ? "drawn rows live only in this tab: bookmark the level they came from" : null;
  const saveHere = useCallback((name) => {
    if (cantSave) { say(cantSave, "bad"); return; }
    setPlaces(addBookmark(places, { name: name || placeName, trail, selected, line: whereText, lens: lens?.shapes || null }));
    say(`saved place: ${name || placeName}${lens ? " (with its lens)" : ""}`, "ok");
  }, [cantSave, places, placeName, trail, selected, setPlaces, say, whereText, lens]);
  // ─── expand in place ───
  const expandTerms = useCallback(async (iris) => {
    if (level?.kind !== "iri") { say("expanding works on a term's links: explore a term first (↵)"); return; }
    const todo = iris.filter((i) => isIri(i) && !expanded.has(i)).slice(0, EXPAND_SEEDS);
    if (!todo.length) { say("nothing left to expand here"); return; }
    const at = levelKey;
    const [o, i] = await Promise.all([
      API.call("query", { query: drillQueries.frontierOut(level.graph, todo), limit_rows: 600, timeout_s: 30 }),
      API.call("query", { query: drillQueries.frontierIn(level.graph, todo), limit_rows: 600, timeout_s: 30 }),
    ]);
    if (o?.outcome !== "result" || i?.outcome !== "result") { say(`could not expand: ${LIB.outcomeLine(o?.outcome !== "result" ? o : i)}`, "bad"); return; }
    const { split, cut } = settleFrontier(todo, o.data.rows, i.data.rows, 600);
    // A late answer for a level since left is dropped: it would replace what was opened there.
    if (levelKeyRef.current !== at) return;
    setExpansion((prev) => {
      const items = new Map(prev.for === at ? prev.items : []);
      for (const [k, v] of split) items.set(k, v);
      return { for: at, items };
    });
    const capped = cut ? " (capped: h reads the rest)" : "";
    note(`expanded ${todo.length} term${todo.length === 1 ? "" : "s"}: ${o.data.rows.length + i.data.rows.length} links read${capped}`);
  }, [level, levelKey, expanded, say, note]);
  // A class at the schema level: a few of its instances drawn beside it.
  const expandClass = useCallback(async (cls) => {
    if (level?.kind !== "schema" || !isIri(cls)) return;
    const at = levelKey;
    const o = await API.call("query", { query: drillQueries.instances(level.graph, cls, INSTANCES_BESIDE + 1), limit_rows: INSTANCES_BESIDE + 1, timeout_s: 20 });
    if (o?.outcome !== "result") { say(`could not read its instances: ${LIB.outcomeLine(o)}`, "bad"); return; }
    if (levelKeyRef.current !== at) return;
    const rows = o.data.rows || [];
    if (!rows.length) { say(`${LIB.abbreviate(cls)} has no instances in this graph`); return; }
    setExpansion((prev) => {
      const items = new Map(prev.for === at ? prev.items : []);
      items.set(cls, rows);
      return { for: at, items };
    });
    note(`${Math.min(rows.length, INSTANCES_BESIDE)}${rows.length > INSTANCES_BESIDE ? "+" : ""} instance${rows.length === 1 ? "" : "s"} of ${LIB.abbreviate(cls)} beside it`);
  }, [level, levelKey, say, note]);
  // The next page of a class's instances, beside the ones drawn.
  const nextPage = useCallback(async () => {
    if (level?.kind !== "class" || pages.reading) return;
    const at = levelKey;
    const first = drill.for === at ? drill.rows?.length || 0 : 0;
    const offset = first + pages.rows.length;
    if (offset >= PAGES_CAP) { say(`${PAGES_CAP} instances drawn: the quick query "Instances of the class" lists the rest as rows`); return; }
    setPages({ ...pages, for: at, reading: true });
    const o = await API.call("query", { query: drillQueries.instances(level.graph, level.cls, INSTANCES, offset), limit_rows: INSTANCES, timeout_s: 20 });
    if (levelKeyRef.current !== at) return;
    if (o?.outcome !== "result") { setPages({ ...pages, for: at, reading: false }); say(`could not read the next instances: ${LIB.outcomeLine(o)}`, "bad"); return; }
    const got = o.data.rows || [];
    setPages({ for: at, rows: [...pages.rows, ...got], full: got.length >= INSTANCES, reading: false });
    // The box stays selected while there is more (↵ again reads on); with the last page it goes.
    const left = classCount != null ? offset + got.length < classCount : got.length >= INSTANCES;
    if (!left) { setSelected((id) => (id === "page" ? null : id)); setFitSignal((n) => n + 1); }
    note(got.length ? `${got.length} more instance${got.length === 1 ? "" : "s"} of ${LIB.abbreviate(level.cls)}` : "no more instances");
  }, [level, levelKey, drill, pages, say, note, classCount]);
  const collapseTerm = useCallback((iri) => {
    setExpansion((prev) => {
      if (prev.for !== levelKey || !prev.items.has(iri)) return prev;
      const items = new Map(prev.items);
      items.delete(iri);
      return { for: levelKey, items };
    });
  }, [levelKey]);

  // A place saved with a lens puts it on again: its shapes are read afresh (they may have changed).
  const lensFor = useCallback(async (shapes) => {
    const qs = shapeQueries(shapes);
    if (!qs.length) return;
    const my = ++lensAct.current;
    const answers = await Promise.all(qs.map((q) => API.call("query", { query: q.sparql, limit_rows: q.limit })));
    // Another place, or the lens put on or off meanwhile: this answer is no longer wanted.
    if (my !== lensAct.current) return;
    const bad = answers.find((o) => o?.outcome !== "result");
    if (bad || answers.some((o) => !o)) { say(`the lens of ${LIB.shortenMiddle(shapes, 40)} could not be read: ${bad ? LIB.outcomeLine(bad) : "the request was dropped"}`, "bad"); return; }
    const made = lensFromRead(layersFrom(...answers), shapes);
    if (!made.targets.size) { say(`${LIB.shortenMiddle(shapes, 40)} targets nothing now: no lens`, "bad"); return; }
    setLens({ ...made, at: Date.now() });
  }, [say]);
  const goPlace = useCallback((b) => {
    setTrail(b.trail);
    setSelected(b.selected);
    if (b.lens && b.lens !== lens?.shapes) void lensFor(b.lens);
    if (innerWidth < 760) setSolo(null);
    note(`went to ${b.name}${b.lens ? " (with its lens)" : ""}`);
  }, [note, lens, lensFor]);

  // ?sel= follows the selection below the catalog (on the catalog, ?graph= says it).
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const want = trail.length && selected ? selected : null;
    if ((params.get("sel") || null) === want) return;
    want ? params.set("sel", want) : params.delete("sel");
    const q = params.toString();
    history.replaceState(history.state, "", `${location.pathname}${q ? `?${q}` : ""}${location.hash}`);
  }, [selected, trail.length]);
  // ?lens= follows the lens, so an address carries it; one asked for by the address is read
  // once on arrival (its shapes may have changed), and the address keeps it while it is read.
  const lensAsked = useRef(new URLSearchParams(location.search).get("lens"));
  useEffect(() => {
    const want = lensAsked.current;
    if (!want || want === lens?.shapes) { lensAsked.current = null; return; }
    void lensFor(want).finally(() => { lensAsked.current = null; setLensAskDone((n) => n + 1); });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [lensAskDone, setLensAskDone] = useState(0);
  useEffect(() => {
    if (lensAsked.current) return;
    const params = new URLSearchParams(location.search);
    const want = lens?.shapes || null;
    if ((params.get("lens") || null) === want) return;
    want ? params.set("lens", want) : params.delete("lens");
    const q = params.toString();
    history.replaceState(history.state, "", `${location.pathname}${q ? `?${q}` : ""}${location.hash}`);
  }, [lens?.shapes, lensAskDone]);
  // ?graph= follows the graph in focus, so switching to the workbench (X) opens the same one.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if ((params.get("graph") || null) === (focusGraph || null)) return;
    focusGraph ? params.set("graph", focusGraph) : params.delete("graph");
    const q = params.toString();
    history.replaceState(history.state, "", `${location.pathname}${q ? `?${q}` : ""}${location.hash}`);
  }, [focusGraph]);

  const goTo = useCallback((depth) => {
    setTrail((t) => {
      if (depth === 0 && t.length) setSelected(`g:${t[0].graph}`);
      else setSelected(null);
      return t.slice(0, depth);
    });
  }, []);
  const push = useCallback((next) => {
    setSelected(null);
    // The same step twice in a row is one step.
    setTrail((t) => (t.length && JSON.stringify(t[t.length - 1]) === JSON.stringify(next) ? t : [...t, next].slice(-12)));
  }, []);

  // ─── panels and the room they leave the stage ───
  const toggle = useCallback((id, force) => {
    if (innerWidth < 760) { setSolo((cur) => (force === false ? (cur === id ? null : cur) : force ? id : cur === id ? null : id)); return; }
    const edge = PANELS.find((p) => p.id === id)?.edge;
    if (force === true && edge && edge !== "deck" && innerWidth < 1280) setSide(edge);
    setOpen((cur) => {
      const next = { ...cur, [id]: force ?? !cur[id] };
      if (next[id] && edge) setRecent((r) => (r[edge] === id ? r : { ...r, [edge]: id }));
      try { localStorage.setItem("pgrdf.graph.panels", JSON.stringify(next)); } catch { /* private mode */ }
      return next;
    });
  }, []);
  const sideShown = (edge) => !middling || edge === "deck" || edge === side;
  const leftOpen = sideShown("left") && PANELS.some((p) => p.edge === "left" && open[p.id]);
  const rightOpen = sideShown("right") && PANELS.some((p) => p.edge === "right" && open[p.id]);
  const deckOpen = PANELS.some((p) => p.edge === "deck" && open[p.id]);

  const measure = useCallback(() => {
    const small = innerWidth < 760;
    // Inside a graph the trail and the line under it sit above the drawing (on a phone the line
    // may take two rows); the lens pill below them, or under the top bar on the catalog.
    const under = (inside || !!section) && !bare;
    const lensTop = under ? (small ? 102 : 90) : 54;
    const top = lens && !bare ? lensTop + 34 : under ? (small ? 100 : 88) : 52;
    document.querySelector(".kframe")?.style.setProperty("--lens-top", `${lensTop}px`);
    setPhone(small);
    setMiddling(!small && innerWidth < 1280);
    if (small) {
      // The panels lie over the stage: the room is the whole window between the rails.
      const root = document.querySelector(".kframe");
      root?.style.setProperty("--deck-l", "40px");
      root?.style.setProperty("--deck-r", "40px");
      root?.style.setProperty("--deck-h", "8px");
      const x0 = bare ? 8 : 40, x1 = innerWidth - (bare ? 8 : 40);
      setRoom({ x0, x1, wx0: x0, wx1: x1, y0: top, y1: innerHeight - 12 });
      return;
    }
    const l = bare ? 24 : leftOpen ? 36 + PANEL_W + 12 : 40;
    const r = bare ? 24 : rightOpen ? 36 + PANEL_W + 12 : 40;
    const deckH = bare || !deckOpen ? 0 : (deckRef.current?.getBoundingClientRect().height || 0);
    const root = document.querySelector(".kframe");
    root?.style.setProperty("--deck-l", `${l}px`);
    root?.style.setProperty("--deck-r", `${r}px`);
    root?.style.setProperty("--deck-h", `${deckH ? deckH + 14 : 8}px`);
    // The stage fits into the gap the panels leave. When that would make a big graph too
    // small to read, it may use `wide` instead: 60% of the window, under the glass panels.
    const x0 = l + 8, x1 = innerWidth - r - 8;
    let wx0 = x0, wx1 = x1;
    const least = innerWidth * 0.6;
    if (x1 - x0 < least) { const c = (x0 + x1) / 2; wx0 = Math.max(8, c - least / 2); wx1 = Math.min(innerWidth - 8, c + least / 2); }
    setRoom({ x0, x1, wx0, wx1, y0: top, y1: innerHeight - (deckH ? deckH + 22 : 14) });
  }, [bare, leftOpen, rightOpen, deckOpen, inside, !!section, !!lens]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => { measure(); }, [measure, result, queryTab]);
  useEffect(() => {
    addEventListener("resize", measure);
    const ro = deckRef.current ? new ResizeObserver(measure) : null;
    if (ro && deckRef.current) ro.observe(deckRef.current);
    return () => { removeEventListener("resize", measure); ro?.disconnect(); };
  }, [measure]);

  // ─── queries ───
  const runQuery = useCallback(async (text = sparql, label = null, limit = 500, extra = null) => {
    setSparql(text);
    setRunning(true);
    toggle("results", true);
    const form = LIB.queryForm(text);
    const t0 = performance.now();
    const [answer, explained] = await Promise.all([
      API.call("query", { query: text, form, limit_rows: limit }),
      API.call("explain", { query: text }),
    ]);
    const ms = answer?.call?.elapsed_ms ?? Math.round(performance.now() - t0);
    const parse = explained?.outcome === "result" ? explained.data.parse : null;
    setSql(explained?.outcome === "result" && explained.data.sql ? explained.data.sql : `-- no SQL for this query\n-- ${explained ? LIB.outcomeLine(explained) : "the request was dropped"}`);
    if (!answer || answer.outcome !== "result") {
      setResult({ cols: [], rows: [], count: 0, ms, label, error: answer ? LIB.outcomeLine(answer) : "the request was dropped" });
      say(answer ? LIB.outcomeLine(answer) : "the request was dropped", "bad");
    } else {
      const table = LIB.resultTable(answer.data.rows || [], form === "select" ? parse?.variables : undefined);
      setResult({ ...table, count: answer.data.row_count ?? table.rows.length, ms, label, capped: !!answer.data.capped, ...extra });
      note(`${label || "query"}: ${answer.data.row_count ?? table.rows.length} row${(answer.data.row_count ?? table.rows.length) === 1 ? "" : "s"} · ${ms} ms${answer.data.capped ? " · capped" : ""}`, "ok");
    }
    setRunning(false);
  }, [sparql, say, note, toggle]);

  // Ready-made queries for what is in focus: the graph, and below the catalog the class or
  // term selected (or the level's own). Keys 1–9 run the first nine.
  const focusRow = focusGraph ? (graphRow?.iri === focusGraph ? graphRow : graphs.find((g) => g.iri === focusGraph)) : null;
  const focusClass = level ? (selectedNode?.role === "class" ? selectedNode.iri : level.kind === "class" ? level.cls : null) : null;
  const focusTerm = level ? (selectedNode?.role === "iri" ? selectedNode.iri : level.kind === "iri" ? level.iri : null) : null;
  const quick = useMemo(
    () => forSelection({ graphIri: focusGraph, nodeIri: focusTerm, classIri: focusClass, triples: focusRow?.asserted }),
    [focusGraph, focusTerm, focusClass, focusRow?.asserted],
  );
  const runQuick = useCallback((q) => {
    if (q.warning) say(`${q.label}: ${q.warning}`);
    void runQuery(q.sparql, q.label, q.limit || 500);
  }, [runQuery, say]);

  // Going one level closer: a graph → its schema; a class → its instances; a term → its links.
  // A predicate has no level of its own: it runs a query for some of its uses.
  // The rows behind a box of the diff level, one page, into the results.
  const diffRows = useCallback(async (n, side) => {
    if (level?.kind !== "diff") return;
    const q = new URLSearchParams({ a: level.a, b: level.b, side, page: "0" });
    if (n.role === "dpred") q.set("predicate", n.iri);
    if (n.role === "dclass") q.set("class", n.iri);
    if (n.role === "dblank") q.set("component", "only");
    const label = `${side === "added" ? "only in B" : "only in A"}${n.iri && n.id !== "a" && n.id !== "b" ? ` · ${LIB.abbreviate(n.iri)}` : ""}`;
    setRunning(true);
    toggle("results", true);
    const t0 = performance.now();
    const o = await API.request(`/api/graphs/diff/rows?${q}`);
    const ms = Math.round(performance.now() - t0);
    setRunning(false);
    if (!o) return;
    if (o.outcome !== "result") { setResult({ cols: [], rows: [], count: 0, ms, label, error: LIB.outcomeLine(o) }); say(LIB.outcomeLine(o), "bad"); return; }
    const rows = n.role === "dblank" ? o.data.rows.filter((r) => r.component) : o.data.rows;
    const table = LIB.resultTable(diffBindings(rows), ["side", "s", "p", "o"]);
    setResult({ ...table, count: table.rows.length, ms, label, capped: o.data.next_page != null });
    note(`${label}: ${table.rows.length} rows · ${ms} ms${o.data.next_page != null ? " · first page" : ""}`, "ok");
  }, [level, toggle, say, note]);

  const drillInto = useCallback((n) => {
    if (!n) return;
    if (!level) {
      if (n.kind === "graph" && n.iri) push({ kind: "schema", graph: n.iri });
      return;
    }
    if (level.kind === "diff") {
      if (n.id === "a" || n.id === "b") setTrail([{ kind: "schema", graph: n.iri }]);
      else if (n.role === "dpred" || n.role === "dclass" || n.role === "dblank") void diffRows(n, n.removed >= n.added ? "removed" : "added");
      return;
    }
    if (n.role === "class") push({ kind: "class", graph: level.graph, cls: n.iri, count: n.n });
    else if (n.role === "iri" && n.iri && n.id !== "c") {
      if (!level.graph) { say("these rows span graphs: pick a graph first to look closer", "bad"); return; }
      push({ kind: "iri", graph: level.graph, iri: n.iri });
    }
    // With a lens on, the rows come with what its shapes ask of them, to read them against.
    const rules = n.role === "pred" && lens?.links ? { rules: lensRules(n, model, lens.links) } : null;
    if (n.role === "pred" && n.iri && level.kind === "iri") void runQuery(drillQueries.along(level.graph, level.iri, n.iri, n.id.startsWith("h:in:") ? "in" : "out"), n.label, 500, rules);
    else if (n.role === "pred" && n.iri) void runQuery(drillQueries.uses(level.graph, n.iri), `uses of ${n.label}`, 500, rules);
    else if (n.role === "more") void runQuery(drillQueries.along(level.graph, level.iri, n.iri, n.dir), `${n.dir === "in" ? "links in" : "links out"}: ${n.iri}`);
    else if (n.role === "page") void nextPage();
    else if (n.role === "blank") say("a blank node has no name to look it up by: the engine cannot be asked about it on its own");
  }, [level, push, runQuery, say, diffRows, nextPage, lens, model]);

  // ─── selection ───
  // Clicking a namespace opens or closes it as well as selecting it.
  const [compareFrom, setCompareFrom] = useState(null);
  // A pending compare belongs to the catalog it was started on.
  useEffect(() => { setCompareFrom(null); }, [levelKey]);
  // Semantic zoom on the catalog: a closed namespace you zoom in on opens; zooming far out
  // closes again the ones that opened this way (never one you opened or closed yourself).
  const [autoOpen, setAutoOpen] = useState(() => new Set());
  const onSettle = useCallback(({ k, k0, centre, pos }) => {
    if (!prefs.zoomOpens) return;
    // Inside a class, zooming in (not out) on its "+ N more" box reads the next page beside the others.
    if (level?.kind === "class" && !pages.reading && (k0 == null || k > k0) && zoomPage(model.nodes, pos, centre, k)) { void nextPage(); return; }
    if (level) return;
    const pick = zoomPick(model.nodes, pos, centre, k, closed);
    if (pick.open) {
      setOpened((s) => new Set(s).add(pick.open));
      setAutoOpen((s) => new Set(s).add(pick.open));
      note(`opened ${pick.open} as you zoomed in`);
    } else if (pick.closeAll && autoOpen.size) {
      const keep = selected?.startsWith("g:") ? selected.slice(2) : null;
      const shut = [...autoOpen].filter((ns) => !(keep && keep.startsWith(ns)));
      if (!shut.length) return;
      setOpened((s) => { const next = new Set(s); for (const ns of shut) next.delete(ns); return next; });
      setAutoOpen((s) => { const next = new Set(s); for (const ns of shut) next.delete(ns); return next; });
    }
  }, [level, prefs.zoomOpens, model, closed, autoOpen, selected, note, pages.reading, nextPage]);
  const select = useCallback((id, mods = {}) => {
    // Two graphs on the catalog: ⇧click the second (or "compare…" then a click) shows their difference.
    const from = compareFrom || (mods.shift && selected?.startsWith("g:") ? selected.slice(2) : null);
    if (!level && from && id?.startsWith("g:") && id.slice(2) !== from) {
      setCompareFrom(null);
      setSelected(null);
      setTrail([{ kind: "diff", a: from, b: id.slice(2) }]);
      return;
    }
    if (compareFrom && !id) setCompareFrom(null);
    setSelected(id);
    if (!id?.startsWith("ns:")) return;
    const ns = id.slice(3);
    const node = model.nodes.find((n) => n.id === id);
    if (!node) return;
    const flip = (set, add) => { const next = new Set(set); add ? next.add(ns) : next.delete(ns); return next; };
    // Opened or closed by hand: zooming out no longer closes it.
    setAutoOpen((s) => (s.has(ns) ? flip(s, false) : s));
    if (node.open) { setOpened((s) => flip(s, false)); setClosed((s) => flip(s, true)); }
    else { setClosed((s) => flip(s, false)); setOpened((s) => flip(s, true)); }
  }, [model, compareFrom, selected, level]);
  // A name picked in a list or a result: a graph is selected (or explored, below the
  // catalog); any other IRI is explored inside the graph on the stage, or copied.
  const pickIri = useCallback((iri) => {
    if (graphs.some((g) => g.iri === iri)) {
      if (level) { setSelected(null); setTrail([{ kind: "schema", graph: iri }]); } else setSelected(`g:${iri}`);
      return;
    }
    // Already drawn here: select its box (the camera flies there) and keep the drawing.
    const drawn = level ? model.nodes.find((n) => n.iri === iri && n.id !== "c") : null;
    if (drawn) { setSelected(drawn.id); return; }
    if (level?.graph && drillable({ graph: level.graph, iri })) { push({ kind: "iri", graph: level.graph, iri }); return; }
    navigator.clipboard?.writeText(iri).then(() => say(`copied ${LIB.shortenMiddle(iri, 60)}`, "ok"), () => {});
  }, [graphs, level, push, say, model]);

  // The card docks in a corner of the free gap (top right, or along the bottom when that leaves
  // the selection a squarer room: room.js) and the camera frames the selection in what is left.
  const narrowRoom = !!room && (phone || cardBelow(room, CARD_W));
  // On a very wide screen with the right dock open, the card is the dock's first panel: the
  // stage keeps all of its room.
  const dockCard = !!room && !narrowRoom && !phone && !middling && rightOpen && !bare && innerWidth >= 1800;
  const sheetH = room ? sheetHeight(room.y1 - room.y0) : 0;
  const cardStyle = !room ? null : narrowRoom
    ? { left: room.x0 + 6, width: room.x1 - room.x0 - 12, bottom: innerHeight - room.y1 + 6, maxHeight: sheetH }
    : { left: room.x1 - CARD_W - 10, top: room.y0 + 8, maxHeight: room.y1 - room.y0 - 16 };

  // Full screen on and off; a browser that refuses says why rather than failing silently.
  const fullScreen = useCallback(() => {
    const go = document.fullscreenElement ? document.exitFullscreen?.() : document.documentElement.requestFullscreen?.();
    go?.catch?.((err) => say(`the browser refused full screen${err?.message ? `: ${err.message}` : ""}`, "bad"));
  }, [say]);

  // ─── keys ───
  useEffect(() => {
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") {
        if (help) { closeHelp(); return; }
        // From a panel, the card or the trail, Esc first brings the keyboard back to the stage
        // (the selection stays; a second Esc clears it).
        if (e.target?.closest?.(".k-dock, .k-deck, .k-card, .k-trail, .k-where") && model.nodes.length) {
          navRef.current?.reveal(selected && model.nodes.some((n) => n.id === selected) ? selected : model.nodes[0].id);
          return;
        }
        setSelected(null); setCompareFrom(null);
        return;
      }
      if (typing(e)) return;
      if (e.key === "i" || e.key === "I") { e.preventDefault(); setGoto((g) => g || { text: "" }); return; }
      if (e.key === "E" || (e.key === "e" && e.shiftKey)) {
        e.preventDefault();
        const iri = selectedNode?.iri && expanded.has(selectedNode.iri) ? selectedNode.iri
          : [...expanded.keys()].filter((k) => model.nodes.some((n) => n.iri === k)).pop();
        if (iri) collapseTerm(iri);
        return;
      }
      if (e.key === "e") {
        e.preventDefault();
        if (level?.kind === "schema" && selectedNode?.role === "class" && selectedNode.iri) void expandClass(selectedNode.iri);
        else if (selectedNode?.role === "iri" && selectedNode.iri && level?.kind === "iri") void expandTerms([selectedNode.iri]);
        else say("select a term (or a class on a graph's map) to expand it here (e)");
        return;
      }
      if (e.key === "H" || (e.key === "h" && e.shiftKey)) { e.preventDefault(); setExpansion({ for: "", items: new Map() }); note("back to one hop"); return; }
      if (e.key === "h") { e.preventDefault(); void expandTerms(frontierOf(model, expanded)); return; }
      if (e.key === "B" || (e.key === "b" && e.shiftKey)) { e.preventDefault(); toggle("places"); return; }
      if (e.key === "b") { e.preventDefault(); saveHere(); return; }
      if (e.key === "O" || (e.key === "o" && e.shiftKey)) { e.preventDefault(); if (section) showAll(); return; }
      if (e.key === "o") { e.preventDefault(); widenSection(); return; }
      if (e.key === "M" || (e.key === "m" && e.shiftKey)) { e.preventDefault(); setPrefs((p) => ({ ...p, minimap: !p.minimap })); return; }
      if (e.key === "m" && level?.kind === "schema") { e.preventDefault(); setPrefs((p) => ({ ...p, schemaView: p.schemaView === "map" ? "lists" : "map" })); return; }
      if (e.key === "[" || e.key === "]") {
        const next = Math.round((prefs.spacing + (e.key === "]" ? SPACING.step : -SPACING.step)) * 10) / 10;
        if (next >= SPACING.min && next <= SPACING.max) { setPrefs({ ...prefs, spacing: next }); say(`spacing ${next.toFixed(1)}×`); }
        return;
      }
      if (e.key === "?" || (e.key === "/" && e.shiftKey)) { help ? closeHelp() : setHelp(true); return; }
      // Enter on a focused button or link does that button's job, not the stage's.
      if (e.key === "Enter" && e.target.closest?.("button, a[href]")) return;
      // A box reached by Tab but not yet selected: Enter selects it first.
      const focused = e.target.closest?.(".k-stage g.node")?.dataset.id;
      if (e.key === "Enter" && !selectedNode && focused) { e.preventDefault(); setSelected(focused); return; }
      if (e.key === "Enter" && selectedNode) { e.preventDefault(); drillInto(selectedNode); return; }
      if (e.key === "Backspace" && trail.length) { e.preventDefault(); goTo(trail.length - 1); return; }
      // Arrows and Tab move the selection on the stage; inside a panel they keep their usual job.
      const onStage = !e.target.closest?.(".k-dock, .k-deck, .k-card, .k-top, .k-help, .k-goto");
      const nav = navRef.current;
      if (nav && onStage && !help && isArrow(e.key)) {
        e.preventDefault();
        const pos = nav.pos();
        const next = nearest([...pos.values()], pos.get(selected ?? focused), e.key, nav.centre());
        if (next) { anchorRef.current = null; setSelected(next); nav.reveal(next); }
        return;
      }
      // c: into the selection's card (its links and buttons); Esc there comes back to the box.
      if (e.key === "c" && !help && document.querySelector(".k-card")) {
        const first = document.querySelector(".k-card button:not(:disabled), .k-card a[href], .k-card [tabindex='0']");
        if (first) { e.preventDefault(); first.focus(); }
        return;
      }
      if (nav && onStage && !help && e.key === "Tab" && selected) {
        const pos = nav.pos();
        let a = anchorRef.current;
        if (!pos.has(a) || (a !== selected && !neighbours(pos, model.edges, a).includes(selected))) a = selected;
        const step = e.shiftKey ? -1 : 1;
        let next = cycle(pos, model.edges, a, selected, step);
        // A box with one neighbour: the walk moves on to go round that neighbour instead.
        if (!next || next === selected) { const from = a; a = selected; next = cycle(pos, model.edges, a, from, step); }
        anchorRef.current = a;
        if (next) { e.preventDefault(); setSelected(next); nav.reveal(next); }
        return;
      }
      if (e.key === "f" || e.key === "F") fullScreen();
      else if (e.key === "l" || e.key === "L") setBare((b) => !b);
      else if (e.key === "0") setFitSignal((n) => n + 1);
      else if (e.key === "+" || e.key === "=") { e.preventDefault(); navRef.current?.zoomBy(1.4); }
      else if (e.key === "-" || e.key === "_") { e.preventDefault(); navRef.current?.zoomBy(1 / 1.4); }
      else if (e.key === "/") { e.preventDefault(); toggle("graphs", true); setTimeout(() => filterRef.current?.focus(), 0); }
      else if (/^[1-9]$/.test(e.key) && quick[Number(e.key) - 1]) runQuick(quick[Number(e.key) - 1]);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [quick, runQuick, toggle, selectedNode, drillInto, trail.length, goTo, help, closeHelp, selected, model, prefs, setPrefs, say, saveHere, expanded, expandTerms, collapseTerm, note, fullScreen, level, section, widenSection, showAll, expandClass]);

  // Words, not an IRI: look for them by name in the graph in focus. The list stays open while
  // you visit each hit (↵ goes to the next).
  const findName = useCallback(async (text) => {
    const words = text.trim();
    if (!focusGraph) { setGoto({ text, error: "select a graph first: names are looked for in the graph in focus (or paste an IRI)" }); return; }
    if (words.length < 2) { setGoto({ text, error: "type at least two letters" }); return; }
    setGoto({ text, loading: true });
    const g = focusGraph;
    const row = graphs.find((x) => x.iri === g);
    const big = (row?.asserted || 0) + (row?.inferred || 0) > NAME_SCAN_MAX;
    const q = nameQueries(g, words);
    if (!q) { setGoto({ text, error: "this graph's name cannot be put in a query" }); return; }
    const [lab, iri] = await Promise.all([
      API.call("query", { query: q.labels, limit_rows: 50, timeout_s: 20 }),
      big ? Promise.resolve(null) : API.call("query", { query: q.iris, limit_rows: 50, timeout_s: 20 }),
    ]);
    if (gotoRef.current?.text !== text) return;
    if (lab?.outcome !== "result") { setGoto({ text, error: lab ? LIB.outcomeLine(lab) : "the request was dropped" }); return; }
    const hits = nameHits(lab.data.rows, iri?.outcome === "result" ? iri.data.rows : []);
    setGoto({ text, graph: g, names: hits, at: -1, big, words });
  }, [focusGraph, graphs]);
  const visitName = useCallback((i) => {
    const h = goto?.names?.[i];
    if (!h) return;
    setGoto({ ...goto, at: i });
    setSelected(null);
    setTrail([{ kind: "schema", graph: goto.graph }, { kind: "iri", graph: goto.graph, iri: h.s }]);
  }, [goto]);

  const goExplore = useCallback((g, iri) => {
    setGoto(null);
    setSelected(null);
    setTrail([{ kind: "schema", graph: g }, { kind: "iri", graph: g, iri }]);
  }, []);
  const findIri = useCallback(async (text) => {
    const iri = text.trim().replace(/^<|>$/g, "");
    if (!isIri(iri)) { void findName(text); return; }
    setGoto({ text, loading: true });
    const q = whereQueries(iri);
    const [out, inn] = await Promise.all([
      API.call("query", { query: q.out, limit_rows: 20 }),
      API.call("query", { query: q.in, limit_rows: 20 }),
    ]);
    if (gotoRef.current?.text !== text) return;
    const bad = [out, inn].find((o) => o?.outcome !== "result");
    if (bad || !out || !inn) { setGoto({ text, error: bad ? LIB.outcomeLine(bad) : "the request was dropped" }); return; }
    const where = whereFrom(out.data.rows, inn.data.rows, focusGraph);
    // One graph holds it: nothing to choose, so go there on this ↵.
    if (where.length === 1) goExplore(where[0].g, iri);
    else setGoto({ text, iri, where });
  }, [focusGraph, findName, goExplore]);

  const switchMcp = useCallback(async (on) => {
    setSwitching(true);
    const o = await API.mcpExposure(on);
    setSwitching(false);
    if (o?.outcome === "result") { say(`/mcp is ${o.data.exposed ? "on" : "off"}`, "ok"); void loadMcp(); }
    else if (o) say(LIB.outcomeLine(o), "bad");
  }, [loadMcp, say]);

  // ─── panels' bodies ───
  const queryPanel = QueryPanel({ tab: queryTab, setTab: setQueryTab, sparql, setSparql, onRun: (t) => void runQuery(t), running, sql });
  const bodies = {
    graphs: { num: graphs.length || null, body: <GraphsPanel graphs={graphs} verdicts={verdicts} selectedIri={focusGraph} onPick={(iri) => { pickIri(iri); if (phone) setSolo(null); }} filterRef={filterRef}/> },
    queries: { num: quick.length ? quick.length : null, body: <QueriesPanel graphIri={focusGraph} classIri={focusClass} termIri={focusTerm} items={quick} onRun={runQuick} running={running}/> },
    mcp: { num: mcp && !mcp.error ? (mcp.exposed ? "on" : "off") : null, bad: mcp && !mcp.exposed, body: <McpPanel mcp={mcp} onSwitch={switchMcp} switching={switching} toast={say}/> },
    door: { num: door?.engine ? `pgRDF ${door.engine.version}` : null, body: <DoorPanel door={door} totals={totals}/> },
    shacl: {
      num: focusGraph ? LIB.shortenMiddle(focusGraph.replace(/^.*[/#:]/, ""), 18) : null,
      body: <ShaclPanel graphIri={focusGraph} graphs={graphs} judgedBy={judgedBy(rel, focusGraph)} readOnly={door?.posture === "read-only"} toast={say} lens={lens} onLens={putLens} onLensApplies={lensApplies}
        onPickGraph={pickIri}
        onPickShape={(iri) => { if (focusGraph) { setSelected(null); setTrail([{ kind: "schema", graph: focusGraph }, { kind: "iri", graph: focusGraph, iri }]); } }}
        onFocus={(g, iri) => { setSelected(null); setTrail([{ kind: "schema", graph: g }, { kind: "iri", graph: g, iri }]); }}/>,
    },
    preds: {
      num: level?.kind === "iri" && model.hidden?.preds ? `${model.hidden.preds} hidden`
        : onMap && fullModel.folded ? `${fullModel.folded.preds.length} left off` : level?.kind === "iri" || onMap ? flags.preset : null,
      body: <PredsPanel key={levelKey} flags={flags} onFlags={setFlags} of={onMap ? "map" : "term"}
        hidden={onMap ? (fullModel.folded ? { preds: fullModel.folded.preds.length, links: fullModel.folded.links } : null) : model.hidden}
        preds={level?.kind === "iri" && drill.for === levelKey && !drill.loading ? predList(drill) : onMap ? mapPredList(drill.map) : null}
        onPick={(p) => {
          // On the class map a predicate is a line, not a box: select a class it links.
          const id = onMap ? model.edges.find((e) => e.ps?.includes(p.p))?.from : `h:${p.dir}:${p.p}`;
          if (id && nodeById.has(id)) { setSelected(id); if (phone) setSolo(null); return; }
          const st = flag(p.p, p.dir);
          say(st === "hide" || st === "fold" ? `${LIB.abbreviate(p.p)} is ${st === "fold" ? "folded" : "hidden"}: show it first`
            : onMap ? `${LIB.abbreviate(p.p)} draws no line between two classes on the stage (a loop on one class, or its classes are not drawn)`
              : `${LIB.abbreviate(p.p)} is not drawn here`);
        }}/>,
    },
    places: {
      num: places.length || null,
      body: <PlacesPanel list={places} isHere={(b) => isHere(b, trail, selected)} suggested={placeName} canSave={!cantSave} whyNot={cantSave}
        pathOf={(b) => ["catalog", ...b.trail.map(crumb)].join(" › ")}
        visited={visited.filter((v) => !isAt(v, trail))} nameOf={(v) => crumb(v.trail[v.trail.length - 1])}
        onVisit={(t) => { setSelected(null); setTrail(t); if (innerWidth < 760) setSolo(null); }}
        onSave={saveHere} onGo={goPlace}
        onCopy={() => navigator.clipboard?.writeText(location.href).then(() => say("copied the address of this place", "ok"), () => say("the browser refused the clipboard", "bad"))}
        onRename={(id, n) => setPlaces(renameBookmark(places, id, n))}
        onRemove={(id) => setPlaces(removeBookmark(places, id))}
        onExport={() => { save(exportBookmarks(places), "pgrdf-places.json", "application/json"); note(`saved ${places.length} place${places.length === 1 ? "" : "s"} as a file`); }}
        onImport={(text) => {
          const r = importBookmarks(places, text);
          if (r.error) { say(`could not read places: ${r.error}`, "bad"); return; }
          setPlaces(r.list);
          say(`${r.added} new place${r.added === 1 ? "" : "s"}${r.updated ? ` · ${r.updated} already here, updated` : ""}`, "ok");
        }}/>,
    },
    view: { num: `${prefs.spacing.toFixed(1)}× · ${tone}`, body: <ViewPanel prefs={prefs} setPrefs={setPrefs} tones={TONES[theme]} tone={tone} onTone={(t) => { writeTone(theme, t); setToneTick((n) => n + 1); }}
      onUnpin={() => { const n = navRef.current?.unpin?.() ?? 0; say(n ? `${n} box${n === 1 ? "" : "es"} let go` : "no box is pinned here"); }}
      onRelayout={() => { navRef.current?.relayout?.(); say("laid out afresh: where this level's boxes were left is forgotten"); }}/> },
    log: { num: log.length ? (log.some((x) => x.kind === "bad") ? `${log.filter((x) => x.kind === "bad").length} bad` : log.length) : null, bad: log.some((x) => x.kind === "bad"),
      body: <LogPanel log={log} onClear={() => setLog([])}/> },
    calls: { num: calls.filter((c) => c.state === "running").length ? `${calls.filter((c) => c.state === "running").length} running` : calls.length || null, body: <CallsPanel calls={calls}/> },
    query: { num: null, tabs: queryPanel.tabs, body: queryPanel.body },
    results: {
      num: result ? (result.error ? "error" : `${result.count} row${result.count === 1 ? "" : "s"} · ${result.ms} ms${result.capped ? " · capped" : ""}`) : null,
      bad: !!result?.error,
      body: <ResultsPanel result={result} onStage={stageIris} onPickIri={(iri) => { pickIri(iri); if (phone) setSolo(null); }} onDraw={(rows) => {
        if (phone) setSolo(null);
        setPinned({ cols: result.cols, rows: rows || result.rows });
        push({ kind: "rows", graph: focusGraph ?? null, label: result.label || "query" });
      }}/>,
    },
  };
  const edgeOf = (id) => PANELS.find((p) => p.id === id)?.edge;
  const shown = (id) => (phone ? solo === id : open[id] && sideShown(edgeOf(id)));
  const panel = (def) => shown(def.id) && (
    <Panel key={def.id} def={def} recent={recent[def.edge] === def.id} onRoom={def.edge === "deck" ? null : () => setRecent((r) => ({ ...r, [def.edge]: def.id }))} num={bodies[def.id].num} numBad={bodies[def.id].bad} tabs={bodies[def.id].tabs} onFold={() => toggle(def.id, false)}>
      {bodies[def.id].body}
    </Panel>
  );
  // A rail button says whether its panel is open (aria-pressed), and its name shows beside it on
  // keyboard focus too (data-label), not only in a hover tooltip.
  const railButton = (def) => (
    <button key={def.id} className={"ico" + (shown(def.id) ? " on" : "")} title={def.tip || def.title}
      aria-pressed={shown(def.id)} data-label={def.title}
      aria-label={def.id === "mcp" && mcp?.totals?.active_5m ? `${def.title}, ${mcp.totals.active_5m} active` : def.title} onClick={() => {
      // A side that is put away comes back with this panel open, rather than closing it unseen.
      if (middling && def.edge !== "deck" && side !== def.edge) toggle(def.id, true);
      else toggle(def.id);
    }}>
      <Icon name={def.icon}/>
      {def.id === "mcp" && mcp?.totals?.active_5m ? <span className="badge">{mcp.totals.active_5m}</span> : null}
    </button>
  );

  // ─── the card ───
  const card = selectedNode && cardStyle && (() => {
    const n = selectedNode;
    // Drawn rows keep each link's predicate: the card lists the box's links with theirs.
    // At a term's level a box reached through a group links to the term itself (the group
    // is its predicate), and an expanded term's links name theirs.
    const touching = model.edges.filter((e) => e.from === n.id || e.to === n.id);
    const linkOf = (e) => {
      const out = e.from === n.id;
      const other = nodeById.get(out ? e.to : e.from);
      if (e.p) return { out, p: e.p, other };
      const via = /^h:(in|out):(.+)$/.exec(other?.id || "");
      return via ? { out: via[1] === "in", p: via[2], other: nodeById.get("c") } : null;
    };
    const links = level?.kind === "rows" ? touching.map((e) => ({ out: e.from === n.id, p: e.p, other: nodeById.get(e.from === n.id ? e.to : e.from) }))
      : level?.kind === "iri" && n.id !== "c" && !n.id.startsWith("h:") ? uniqueLinks(touching.map(linkOf).filter(Boolean))
      : level?.kind === "schema" && model.key.startsWith("map:") ? touching.map((e) => ({ out: e.from === n.id, p: e.p, other: nodeById.get(e.from === n.id ? e.to : e.from) }))
      : null;
    if (level?.kind === "diff") {
      const side = (k) => k === "removed" ? "only in A" : "only in B";
      const ab = n.id === "a" || n.id === "b";
      return (
        <>
          <h4><span>{n.id === "c" ? "difference" : ab ? `graph ${n.id.toUpperCase()}` : n.role === "dpred" ? "predicate" : n.role === "dclass" ? "type" : "blank nodes"}</span><span className="num">{n.val}</span></h4>
          <div className="iri">{n.iri || n.label}</div>
          <dl className="kv">
            {n.id === "c" && <><dt>A</dt><dd>{level.a}</dd><dt>B</dt><dd>{level.b}</dd><dt>shared</dt><dd>{n.sub}</dd>
              {model.left > 0 && <><dt>more</dt><dd>{model.left} predicates or types not drawn</dd></>}
              {model.same && <><dt>verdict</dt><dd className="okc">the same triples (blank nodes compared by structure)</dd></>}</>}
            {ab && <><dt>{side(n.side)}</dt><dd>{LIB.fullCount(n.n || 0)} triples</dd></>}
            {!ab && n.id !== "c" && <><dt>only in A</dt><dd>{LIB.fullCount(n.removed || 0)}</dd><dt>only in B</dt><dd>{LIB.fullCount(n.added || 0)}</dd></>}
          </dl>
          <div className="dim">{drill.diff?.method}</div>
          <div className="acts">
            {ab && <button className="btn primary" disabled={running || !n.n} onClick={() => void diffRows(n, n.side)} title="the first page of these rows, in the results">rows ⟶</button>}
            {!ab && n.id !== "c" && n.removed > 0 && <button className="btn primary" disabled={running} onClick={() => void diffRows(n, "removed")} title="rows only graph A holds">only in A ⟶</button>}
            {!ab && n.id !== "c" && n.added > 0 && <button className="btn primary" disabled={running} onClick={() => void diffRows(n, "added")} title="rows only graph B holds">only in B ⟶</button>}
            {ab && <button className="btn" onClick={() => setTrail([{ kind: "schema", graph: n.iri }])} title="this graph's class map">explore ⟶</button>}
            {n.id === "c" && <button className="btn" onClick={() => setTrail([{ kind: "diff", a: level.b, b: level.a }])} title="swap A and B">swap</button>}
            {n.iri && <button className="btn" onClick={() => navigator.clipboard?.writeText(n.iri).then(() => say("copied", "ok"), () => {})}>copy</button>}
          </div>
        </>
      );
    }
    const d = drill.for === levelKey ? drill : null;
    const words = level?.kind === "iri" && n.id === "c" ? termWords(d?.out)
      : n.role === "iri" && n.iri && expanded.get(n.iri)?.out ? termWords(expanded.get(n.iri).out)
      : heldWords.key === `${level?.graph} ${n.iri}` ? heldWords.words : null;
    if (level) return <DrillCard n={n} level={level} graph={graphRow} links={links} words={words} rules={lens?.links ? lensRules(n, model, lens.links) : null} onDrill={() => drillInto(n)} quick={quick} running={running}
      hidden={n.id === "c" ? model.hidden : null} onFlags={() => toggle("preds", true)}
      onExpand={level.kind === "iri" && n.role === "iri" && n.iri ? (expanded.has(n.iri) ? () => collapseTerm(n.iri) : () => void expandTerms([n.iri]))
        : level.kind === "schema" && n.role === "class" && n.iri ? (expanded.has(n.iri) ? () => collapseTerm(n.iri) : () => void expandClass(n.iri)) : null}
      isExpanded={!!n.iri && expanded.has(n.iri)}
      onPick={(id) => setSelected(id)} onPickIri={pickIri} verdict={graphRow ? verdictOf(rel, graphRow.iri) : null}
      alone={onMap && n.role === "class" && !links?.some((l) => l.other?.role === "class" && l.other.id !== n.id)
        ? { off: fullModel.folded?.preds.length || 0, cut: !!model.section && classLinked(fullModel, n.id) } : null}
      onRun={runQuick} openInText={openInText} toast={say}/>;
    if (n.kind === "graph") {
      const g = n.graph;
      // owl:imports either way, from every pair read (not only the ones drawn).
      const outs = imports.filter((p) => p.from === g.iri).map((p) => p.to);
      const ins = imports.filter((p) => p.to === g.iri).map((p) => p.from);
      // The engine's record about it: its verdict, what it judges, what it came from.
      const v = verdictOf(rel, g.iri);
      // What these shapes judged: the failing ones and the newest few; the SHACL panel lists every one.
      const judgedAll = relPairs.filter((p) => p.kind === "validated" && p.to === g.iri)
        .sort((a, b) => (b.state === "bad") - (a.state === "bad") || (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
      const judgedBad = judgedAll.filter((p) => p.state === "bad");
      const judgedShown = [...judgedBad.slice(0, 2 * JUDGED_SHOWN), ...judgedAll.filter((p) => p.state !== "bad").slice(0, Math.max(0, JUDGED_SHOWN - judgedBad.length))];
      const judgedMore = judgedAll.length - judgedShown.length;
      const recorded = [
        ...judgedShown.map((p) => [`judged ${p.state === "ok" ? "✓" : p.state === "bad" ? "✗" : "?"}`, p.from, p.state === "bad" ? "badc" : ""]),
        ...relPairs.filter((p) => p.kind !== "validated" && p.to === g.iri).map((p) => [`${p.kind} from`, p.from, ""]),
        ...relPairs.filter((p) => p.kind !== "validated" && p.from === g.iri).map((p) => [`${p.kind} into`, p.to, ""]),
      ];
      const pickGraph = (i) => (graphs.some((x) => x.iri === i) ? setSelected(`g:${i}`) : say(`${LIB.shortenMiddle(i, 60)} is not listed`));
      return (
        <>
          <h4><span>graph</span><span className="num">{lifecycle(g, verdictOf(rel, g.iri))}</span></h4>
          <div className="iri">{g.iri}</div>
          <dl className="kv">
            <dt>asserted</dt><dd>{LIB.fullCount(g.asserted)}</dd>
            <dt>inferred</dt><dd>{LIB.fullCount(g.inferred)}</dd>
            <dt>inferences</dt>
            <dd>{g.materialization === "never" ? <span className="dim">never materialized</span>
              : <><span className={g.materialization === "stale" ? "warnc" : "okc"}>{g.materialization}</span>
                  {g.inferred > 0 && <span className="dim"> · {LIB.fullCount(g.inferred)} inferred, {pct(g.inferred / Math.max(1, g.asserted + g.inferred))} of the graph</span>}
                  {g.materialization === "stale" && <div className="dim">the data changed since: its inferences are out of date until it is materialized again</div>}</>}</dd>
            <dt>locked</dt><dd>{g.locked ? "yes" : "no"}</dd>
            <dt>counts</dt><dd>{g.verified ? "verified" : <span className="warnc">unverified</span>}</dd>
            {busy.has(g.iri) && <><dt>now</dt><dd className="warnc">{busy.get(g.iri).map((r) => `${r.act}${r.declared?.agent || r.declared?.application_name ? ` by ${r.declared.agent || r.declared.application_name}` : ""} · started ${ago(r.started)}`).join("; ")}</dd></>}
            <dt>verdict</dt>
            <dd>{v
              ? <><span className={v.state === "bad" ? "badc" : v.state === "ok" ? "okc" : ""}>{verdictWords(v)}</span>
                  {v.other_iri && <> · against <button className="lnk" title={`${v.other_iri}\nselect the shapes graph`} onClick={() => pickGraph(v.other_iri)}>{localName(v.other_iri, namespaceOf(v.other_iri))}</button>
                    {" · "}<button className="lnk" title={`read the shapes of ${v.other_iri}, put that lens on and open this graph's class map: what they target and ask, here (reads only)`}
                      onClick={() => { void lensFor(v.other_iri); setSelected(null); setTrail([{ kind: "schema", graph: g.iri }]); }}>with its lens ⟶</button></>}
                  <span className="dim"> · {ago(v.at)}{v.materialization ? ` · inferences ${v.materialization}` : ""}</span></>
              : g.state === "validated"
                ? <span className="warnc" title="the console's own ledger says validated, but the engine holds no validate act for this graph">validated, by the console's ledger only</span>
                : <span className="dim">never validated</span>}</dd>
          </dl>
          {(outs.length > 0 || ins.length > 0 || recorded.length > 0) && (
            <div className="links">
              {[...outs.map((i) => ["imports →", i, ""]), ...ins.map((i) => ["← imported by", i, ""]), ...recorded].map(([how, i, cls]) => (
                <div key={how + i}>
                  <span className={cls || "dim"}>{how}</span>{" "}
                  <button className="lnk" title={`${i}\nselect this graph`} onClick={() => pickGraph(i)}>{LIB.shortenMiddle(localName(i, namespaceOf(i)) || i, 26)}</button>
                </div>
              ))}
              {judgedMore > 0 && (
                <div className="dim">+{judgedMore} more judged ·{" "}
                  <button className="lnk" title="the SHACL panel lists every verdict recorded against these shapes" onClick={() => toggle("shacl", true)}>the SHACL panel lists them</button>
                </div>
              )}
            </div>
          )}
          <TopClasses key={`top:${g.iri}`} iri={g.iri} asserted={g.asserted} onClass={(cls, count) => { setSelected(null); setTrail([{ kind: "schema", graph: g.iri }, { kind: "class", graph: g.iri, cls, count }]); }}/>
          <History iri={g.iri} key={`history:${g.iri}`}/>
          <div className="acts">
            {quick.slice(0, 4).map((q, i) => (
              <button key={q.key} className={"btn" + (q.warning ? " heavy" : "")} disabled={running} title={`${q.description}${q.warning ? `\n⚠ ${q.warning}` : ""} (${i + 1})`} onClick={() => runQuick(q)}>{q.label}</button>
            ))}
            <button className="btn primary" onClick={() => drillInto(n)} title="its classes and predicates on the stage (Enter)">explore ⟶</button>
            <button className="btn" onClick={() => openInText(g.iri)} title="open this graph in the text workbench">open in text</button>
            <button className={"btn" + (compareFrom === g.iri ? " primary" : "")} onClick={() => { setCompareFrom(compareFrom === g.iri ? null : g.iri); if (compareFrom !== g.iri) say("now click the graph to compare it with (or ⇧click it next time)"); }}
              title="compare it with another graph: click this, then the other one (or ⇧click the other one)">{compareFrom === g.iri ? "comparing… click a graph" : "compare…"}</button>
          </div>
        </>
      );
    }
    if (n.kind === "ns") {
      return (
        <>
          <h4><span>namespace</span><span className="num">{n.count} graphs</span></h4>
          <div className="iri">{n.ns}</div>
          <dl className="kv"><dt>asserted</dt><dd>{n.val}</dd><dt>shown</dt><dd>{n.open ? "open: its graphs are on the stage" : "closed: click the box to open"}</dd></dl>
          {/* Its graphs, biggest first: a click selects one (a closed namespace opens for it). */}
          {(() => {
            const under = graphsUnder(graphs, n.ns);
            return under.length > 0 && (
              <div className="links">
                {under.slice(0, 16).map((g) => (
                  <div key={g.iri}>
                    <button className="lnk" title={`${g.iri}\nselect this graph`} onClick={() => select(`g:${g.iri}`)}>{LIB.shortenMiddle(g.iri.slice(n.ns.length) || g.iri, 34)}</button>
                    <span className="dim"> {LIB.compactCount(g.asserted || 0)}</span>
                  </div>
                ))}
                {under.length > 16 && <div className="dim">+{under.length - 16} more: open it to see them all</div>}
              </div>
            );
          })()}
          <div className="acts"><button className="btn" onClick={() => select(n.id)}>{n.open ? "close" : "open"}</button></div>
        </>
      );
    }
    return (
      <>
        <h4><span>door</span><span className="num">{door?.posture}</span></h4>
        <DoorPanel door={door} totals={totals}/>
      </>
    );
  })();

  return (
    <div className={"kframe" + (bare ? " bare" : "") + (phone ? " phone" : "") + (phone && solo ? " solo" : "")} data-theme-name={theme}>
      <Stage model={model} edgeMarks={lensLinks?.edges} label={level ? crumb(level) : "every graph"} place={(levelKey || "catalog") + (model.key.startsWith("map:") ? "|map" : "")} selected={selected} onSelect={(id, mods) => { anchorRef.current = null; select(id, mods); }} room={room} mini={prefs.minimap && !bare && !phone} fitSignal={fitSignal} marks={marks} badges={badges} navRef={navRef}
        prefs={prefs}
        onSettle={onSettle}
        onDouble={(id) => {
          const n = nodeById.get(id);
          if (level?.kind === "iri" && n?.role === "iri" && n.iri) void expandTerms([n.iri]);
          else if (level?.kind === "schema" && n?.role === "class" && n.iri) void expandClass(n.iri);
          else if (n?.role === "page") void nextPage();
        }}
        focusRoom={room && selectedNode && !bare && !dockCard ? (narrowRoom ? { ...room, y1: room.y1 - sheetH - 12 } : { ...room, x1: room.x1 - CARD_W - 20, wx1: Math.min(room.wx1, room.x1 - CARD_W - 20) }) : room}/>
      <div className="k-veil"/>
      {lost && (
        <div className="k-banner" role="alert">
          <span className="led bad"/>
          <span><b>lost</b> · {lost.why}</span>
          <span className="dim">retry {lost.tries + 1} in {Math.round(Math.min(30000, 2000 * 2 ** lost.tries) / 1000)} s · the stage keeps what it has</span>
          <button className="btn" onClick={() => void loadGraphs()}>retry now</button>
        </div>
      )}
      {!graphs.length && <div className="k-empty">{live === false ? "the database could not be read" : "reading the catalog…"}</div>}

      <header className="k-top">
        <span className="k-brand chrome"><span className="name">PG · RDF</span><span>{door?.core?.version ? `v${door.core.version}` : ""}</span></span>
        <span className={"k-status chrome " + (live ? "live" : live === false ? "lost" : "")}><span className="dot"/><span>{door?.door || "connecting"}</span></span>
        <span className="k-stats chrome">
          {totals && <>
            <span>graphs <b>{totals.graphs_total}</b></span>
            <span title="triples as loaded; the inferred ones are counted apart, beside it">asserted <b>{LIB.compactCount(totals.asserted)}</b></span>
            <span className="wide">inferred <b>{LIB.compactCount(totals.inferred)}</b></span>
            <span className="wide">terms <b>{LIB.compactCount(totals.terms)}</b></span>
          </>}
          {door?.engine && <span className="wide">engine <b>{door.engine.version}</b></span>}
          {busy.size > 0 && <span className="warnc" title={[...busy].map(([g, rs]) => `${g}: ${rs.map((r) => r.act).join(", ")}`).join("\n")}>busy <b>{busy.size}</b></span>}
          {mcp && !mcp.error && <span className={mcp.exposed ? "acc" : "bad"}>mcp <b>{mcp.exposed ? `${mcp.totals?.active_5m ?? 0} active` : "off"}</b></span>}
        </span>
        <span className="k-chips">
          {quick.slice(0, 9).map((q, i) => (
            <button key={q.key} className={"chip" + (q.warning ? " heavy" : "")} disabled={running} title={`${q.description}${q.warning ? `\n⚠ ${q.warning}` : ""}`} onClick={() => runQuick(q)}>
              <span className="n">{i + 1}</span>{q.label}
            </button>
          ))}
        </span>
        <span className="k-end">
          <button className="ico" title="Fit to the window (0)" onClick={() => setFitSignal((n) => n + 1)}><Icon name="fit"/></button>
          <button className="ico opt" title="Save the stage as an SVG file" onClick={() => {
            const text = stageSvg(document.querySelector(".k-stage"));
            if (!text) { say("nothing on the stage to save", "bad"); return; }
            const what = (level ? crumb(level) : "catalog").replace(/[^\w.-]+/g, "-").replace(/^-|-$/g, "");
            save(text, `pgrdf-${what || "stage"}-${new Date().toISOString().slice(0, 10)}.svg`);
            say("saved the stage as SVG", "ok");
          }}><Icon name="save"/></button>
          <button className="ico" title="Full screen (F)" onClick={fullScreen}><Icon name="full"/></button>
          <button className={"ico" + (bare ? " on" : "")} title="Hide every control (L)" onClick={() => setBare((b) => !b)}><Icon name="eye"/></button>
          <button className={"ico" + (help ? " on" : "")} title="Keys, lights and modes (?)" onClick={() => (help ? closeHelp() : setHelp(true))}><span className="q">?</span></button>
          {chrome}
        </span>
      </header>
      {/* Where you are comes right after the top bar, for the keyboard too (Tab order follows this). */}
      {(trail.length > 0 || model.section) && (
        <nav className="k-trail" aria-label="where you are" ref={trailRef}>
          <button onClick={() => goTo(0)} title="back to every graph">catalog</button>
          {trail.map((l, i) => (
            <React.Fragment key={i}>
              <span className="sep">›</span>
              <button className={i === trail.length - 1 ? "on" : ""} onClick={() => goTo(i + 1)} title={l.iri || l.cls || l.graph}>{crumb(l)}</button>
            </React.Fragment>
          ))}
          {level?.kind === "schema" && (
            <span className="k-seg" role="group" aria-label="how to draw this graph">
              {[["map", "its classes and how they connect"], ["lists", "its classes and predicates, as two lists"]].map(([v, t]) => (
                <button key={v} className={prefs.schemaView === v ? "on" : ""} aria-pressed={prefs.schemaView === v}
                  disabled={v === "map" && drill.for === levelKey && !drill.loading && !drill.map}
                  title={v === "map" && drill.for === levelKey && !drill.loading && !drill.map ? `no class map: ${drill.mapWhy || "nothing to draw"}` : `${t} (m)`}
                  onClick={() => setPrefs((p) => ({ ...p, schemaView: v }))}>{v}</button>
              ))}
            </span>
          )}
          {level?.kind === "schema" && prefs.schemaView === "map" && model.left > 0 && <span className="hint">{model.left} more classes not drawn</span>}
          {level?.kind === "schema" && model.nodes.some((n) => n.tx != null) && (
            <span className="k-narrow">
              <input className="field" type="search" value={listText} placeholder="narrow the lists" aria-label="show the classes and predicates whose name holds this text; ↵ steps through them"
                onChange={(e) => {
                  setListText(e.target.value);
                  // a phone's trail scrolls sideways: keep the count beside the field in view
                  const box = e.currentTarget.parentElement;
                  requestAnimationFrame(() => box?.scrollIntoView?.({ block: "nearest", inline: "nearest" }));
                }}
                onKeyDown={(e) => {
                  // Esc clears the words; on an empty field it goes on to the frame, which brings
                  // the keyboard back to the stage like every other field
                  if (e.key === "Escape") { if (listText) { e.stopPropagation(); setListText(""); } }
                  else if (e.key === "Enter" && narrowed?.hits.length) {
                    e.preventDefault();
                    const n = narrowed.hits.length, i = narrowed.hits.indexOf(selected);
                    const next = narrowed.hits[i < 0 ? (e.shiftKey ? n - 1 : 0) : (i + (e.shiftKey ? -1 : 1) + n) % n];
                    setSelected(next);
                  }
                }}/>
              {narrowed && <span className="dim">{narrowed.hits.length} of {narrowed.of}</span>}
            </span>
          )}
          {model.section && (
            <span className="k-sec" role="group" aria-label="a section of this level">
              <span title="o keeps the selection and what is near it">section · {model.section.shown} of {model.section.of} · {section.hops} hop{section.hops === 1 ? "" : "s"}</span>
              <button onClick={wider} disabled={section.hops >= SECTION_HOPS} title="one hop wider around the same boxes">wider</button>
              <button onClick={showAll} title="everything again (⇧O)">show all</button>
            </span>
          )}
          {trail.length > 0 && <span className="hint">{drill.for === levelKey && drill.loading ? "reading…" : "↵ closer · ⌫ back"}</span>}
        </nav>
      )}
      {trail.length > 0 && (
        <div className="k-where">
          {where.map((p, i) => (
            <React.Fragment key={i}>
              {i > 0 && " · "}
              {typeof p === "string" ? p : <button onClick={() => toggle("preds", true)} title="the predicates panel: which links are drawn, folded or hidden">{p.text}</button>}
            </React.Fragment>
          ))}
          {judged && <> · <span className="judged" title={`the shapes of ${lens.shapes} target this: validating with them would judge it`}>{judged}</span></>}
          {inferred && <> · <span className={"inf" + (inferred.stale ? " stale" : "")} title={inferred.title}>{inferred.text}</span></>}
        </div>
      )}

      <nav className="k-rail left">
        {PANELS.filter((p) => p.edge === "left").map(railButton)}
        <div className="gap"/>
        {PANELS.filter((p) => p.edge === "deck").map(railButton)}
      </nav>
      <nav className="k-rail right">{PANELS.filter((p) => p.edge === "right").map(railButton)}</nav>

      <div className="k-dock left">{PANELS.filter((p) => p.edge === "left").map(panel)}</div>
      <div className="k-dock right">
        {card && dockCard && <div className="k-card docked">{card}</div>}
        {PANELS.filter((p) => p.edge === "right").map(panel)}
      </div>
      <div className="k-deck" ref={deckRef}>{PANELS.filter((p) => p.edge === "deck").map(panel)}</div>

      {goto && (
        <div className="k-goto" role="dialog" aria-label="go to an IRI"
          onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setGoto(null); } }}>
          <input className="field" autoFocus placeholder={focusGraph ? `paste an IRI, or type a name to find in ${crumb({ kind: "schema", graph: focusGraph })} · ↵   (Esc closes)` : "paste an IRI, then ↵   (Esc closes)"} value={goto.text}
            onChange={(e) => setGoto({ text: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Escape") { e.stopPropagation(); setGoto(null); }
              else if (e.key === "Enter") {
                e.preventDefault();
                if (goto.where?.length && goto.iri === goto.text.trim().replace(/^<|>$/g, "")) goExplore(goto.where[0].g, goto.iri);
                else if (goto.names?.length && goto.words === goto.text.trim()) visitName(e.shiftKey ? Math.max(0, goto.at - 1) : (goto.at + 1) % goto.names.length);
                else void findIri(goto.text);
              }
            }}/>
          {goto.loading && <div className="dim">looking in every graph…</div>}
          {goto.error && <div className="badc">{goto.error}</div>}
          {goto.where && !goto.where.length && <div className="dim">No graph holds this IRI, as subject or as object.</div>}
          {goto.where?.map((w, i) => (
            <div key={w.g} className={"row click" + (i === 0 ? " sel" : "")} {...pressable(() => goExplore(w.g, goto.iri))} title={w.g}>
              <div className="t">
                <span className="name">{LIB.shortenMiddle(w.g, 46)}{w.g === focusGraph ? <span className="acc"> · in focus</span> : null}</span>
                <span className="lab numf">{w.out} out · {w.in} in</span>
              </div>
            </div>
          ))}
          {goto.where?.length > 0 && <small className="dim">↵ explores it in the first graph; click another to go there.</small>}
          {goto.names && !goto.names.length && <div className="dim">Nothing named like that in this graph{goto.big ? " (labels only: it is too large to scan its IRIs)" : ""}.</div>}
          {goto.names?.length > 0 && (
            <div className="k-hits">
              {goto.names.map((h, i) => (
                <div key={h.s} className={"row click" + (i === goto.at ? " sel" : "")} {...pressable(() => visitName(i))} title={h.s}>
                  <div className="t"><span className="name">{h.label || LIB.abbreviate(h.s)}</span>{h.label && <span className="lab">{LIB.shortenMiddle(LIB.abbreviate(h.s), 40)}</span>}</div>
                </div>
              ))}
            </div>
          )}
          {goto.names?.length > 0 && <small className="dim">{goto.names.length}{goto.names.length >= 50 ? "+" : ""} found · ↵ next, ⇧↵ back · the list stays while you look{goto.big ? " · labels only (large graph)" : ""}</small>}
        </div>
      )}
      {lens && (
        <div className="k-lens" title={`${lens.shapes}${lens.at ? `\nread at ${new Date(lens.at).toLocaleTimeString()} (kept for this tab; the SHACL panel reads it again)` : ""}`}>
          <span className="led ask"/><span>lens<span className="iri"> · {LIB.shortenMiddle(lens.shapes, 34)}</span> · {lens.targets.size} target{lens.targets.size === 1 ? "" : "s"}</span>
          {lens.failing?.size ? <span className="badc"> · {lens.failing.size} failing</span> : null}
          {lensMarks && <span className="dim" title={lensMarks.size ? undefined : "none of the classes or nodes its shapes target is drawn on this level — on the catalog, the graphs that hold them are ringed"}> · {lensMarks.size ? "" : "0 on the stage"}</span>}
          {lensMarks?.size > 0 && (
            <button className="lnk" title={"select the next one it marks and fly there (⇧-click: the one before)"}
              onClick={(e) => { const id = nextMark([...lensMarks.keys()], selected, e.shiftKey); if (id === selected) navRef.current?.frame?.(); else select(id); }}>{lensMarks.size} on the stage</button>
          )}
          {/* Predicate boxes are already counted "on the stage"; the lines between classes are not. */}
          {lensLinks?.edges.size > 0 && <span className="dim links"> · {lensLinks.edges.size} constrained link{lensLinks.edges.size === 1 ? "" : "s"}</span>}
          {!level && lens.appliesCapped && <span className="warnc links" title="where these apply found more than 30 graphs: the first 30 are ringed (the SHACL panel lists them)"> · 30 of 30+ ringed</span>}
          <button className="ico" title="take the lens off" onClick={() => putLens(null)}>×</button>
        </div>
      )}
      {card && !dockCard && <div className={"k-card" + (narrowRoom ? " sheet" : "")} style={cardStyle}>{card}</div>}
      <div className="k-live" role="status" aria-live="polite">{toast && <div className={"k-toast " + toast.kind}>{toast.text}</div>}</div>
      <div className="k-sr" role="status" aria-live="polite">{level && arrived.key === levelKey ? arrived.text : ""}</div>
      {help && <Help onClose={closeHelp}/>}
    </div>
  );
}
