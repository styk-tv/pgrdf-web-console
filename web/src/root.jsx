import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { ModeSwitch } from "./shell/mode-switch.jsx";
import { typing } from "./shell/keys.js";
import { carry } from "./shell/address.js";
import { MODE_KEYS, modeFrom } from "./shell/modes.js";
import "./shell/tokens.css";
import "./shell/mode-switch.css";

// Each mode is its own chunk: the page loads only the one it shows.
const TextApp = lazy(() => import("./text/app.jsx"));
const GraphApp = lazy(() => import("./graph/graph-app.jsx"));
const RecordsApp = lazy(() => import("./records/records-app.jsx"));

// A mode that cannot load or crashes says so, rather than leaving a blank page. The usual
// cause: the console was updated while this page was open, so the mode's chunk is gone.
const STALE = /dynamically imported module|Importing a module script failed|error loading dynamically imported/i;
class Guard extends React.Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const stale = STALE.test(String(error?.message || error));
    return (
      <div className="k-broken" role="alert">
        <p>{stale ? "The console was updated while this page was open." : "This mode stopped with an error."}</p>
        {!stale && <p className="why">{String(error?.message || error)}</p>}
        <p><button onClick={() => location.reload()}>reload</button>{this.props.other && <> or press {this.props.other} for another mode</>}</p>
      </div>
    );
  }
}

const read = (key, fallback) => { try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; } };
const write = (key, value) => { try { localStorage.setItem(key, value); } catch { /* private mode */ } };


// The keys of the two modes a reader is not in, for the "stopped" notice.
const OTHER = { records: "G or X", graph: "R or X", text: "R or G" };

export function Root() {
  const [mode, setMode] = useState(() => modeFrom(read("pgrdf.mode", null)));
  const [theme, setTheme] = useState(() => (read("pgrdf.theme", "dark") === "light" ? "light" : "dark"));
  const current = useRef(mode);
  current.current = mode;

  useEffect(() => { document.documentElement.dataset.theme = theme; write("pgrdf.theme", theme); }, [theme]);
  useEffect(() => { document.documentElement.dataset.mode = mode; write("pgrdf.mode", mode); }, [mode]);

  const toggleTheme = useCallback(() => setTheme((t) => (t === "dark" ? "light" : "dark")), []);

  // Every mode change goes through carry(): the place a reader is at moves with them.
  const go = useCallback((to, target = null) => {
    const next = carry(location.search, current.current, to, target);
    history.replaceState(history.state, "", `${location.pathname}${next}${location.hash}`);
    setMode(to);
  }, []);
  const openInText = useCallback((iri) => go("text", { graph: iri }), [go]);
  const openInGraph = useCallback((graph, iri) => go("graph", { graph, term: iri }), [go]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e)) return;
      if (e.key === "t" || e.key === "T") { toggleTheme(); return; }
      const to = MODE_KEYS[e.key.toLowerCase()];
      if (to) go(to);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [toggleTheme, go]);

  const chrome = <ModeSwitch mode={mode} go={go} theme={theme} toggleTheme={toggleTheme}/>;
  return (
    <Guard key={mode} other={OTHER[mode]}>
      <Suspense fallback={<div className="boot">pgRDF</div>}>
        {mode === "text" ? <TextApp chrome={chrome} openInGraph={openInGraph}/>
          : mode === "records" ? <RecordsApp chrome={chrome} theme={theme} go={go}/>
          : <GraphApp chrome={chrome} theme={theme} openInText={openInText}/>}
      </Suspense>
    </Guard>
  );
}
