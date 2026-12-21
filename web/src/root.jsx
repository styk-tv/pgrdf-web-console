import React, { Suspense, lazy, useCallback, useEffect, useState } from "react";
import { ModeSwitch } from "./shell/mode-switch.jsx";
import { typing } from "./shell/keys.js";
import "./shell/tokens.css";
import "./shell/mode-switch.css";

// Each mode is its own chunk: the page loads only the one it shows.
const TextApp = lazy(() => import("./text/app.jsx"));
const GraphApp = lazy(() => import("./graph/graph-app.jsx"));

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
        <p><button onClick={() => location.reload()}>reload</button>{this.props.other && <> or press {this.props.other} for the other mode</>}</p>
      </div>
    );
  }
}

const read = (key, fallback) => { try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; } };
const write = (key, value) => { try { localStorage.setItem(key, value); } catch { /* private mode */ } };


export function Root() {
  const [mode, setMode] = useState(() => (read("pgrdf.mode", "graph") === "text" ? "text" : "graph"));
  const [theme, setTheme] = useState(() => (read("pgrdf.theme", "dark") === "light" ? "light" : "dark"));

  useEffect(() => { document.documentElement.dataset.theme = theme; write("pgrdf.theme", theme); }, [theme]);
  useEffect(() => { document.documentElement.dataset.mode = mode; write("pgrdf.mode", mode); }, [mode]);

  const toggleTheme = useCallback(() => setTheme((t) => (t === "dark" ? "light" : "dark")), []);

  // Opens a graph in the text workbench: it reads the selection from the address.
  const openInText = useCallback((iri) => {
    const params = new URLSearchParams(location.search);
    iri ? params.set("graph", iri) : params.delete("graph");
    history.replaceState(null, "", `${location.pathname}${params.size ? `?${params}` : ""}`);
    setMode("text");
  }, []);

  // Opens one term of a graph in graph mode: the trail is read from the address.
  const openInGraph = useCallback((graph, iri) => {
    const params = new URLSearchParams(location.search);
    params.delete("at");
    params.delete("sel");
    if (graph) {
      params.set("graph", graph);
      params.append("at", `g:${graph}`);
      if (iri) params.append("at", `t:${iri}`);
    }
    history.replaceState(null, "", `${location.pathname}${params.size ? `?${params}` : ""}`);
    setMode("graph");
  }, []);

  useEffect(() => {
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e)) return;
      if (e.key === "t" || e.key === "T") toggleTheme();
      else if (e.key === "g" || e.key === "G") setMode("graph");
      else if (e.key === "x" || e.key === "X") setMode("text");
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [toggleTheme]);

  const chrome = <ModeSwitch mode={mode} setMode={setMode} theme={theme} toggleTheme={toggleTheme}/>;
  return (
    <Guard key={mode} other={mode === "text" ? "G" : "X"}>
      <Suspense fallback={<div className="boot">pgRDF</div>}>
        {mode === "text"
          ? <TextApp chrome={chrome} openInGraph={openInGraph}/>
          : <GraphApp chrome={chrome} theme={theme} openInText={openInText}/>}
      </Suspense>
    </Guard>
  );
}
