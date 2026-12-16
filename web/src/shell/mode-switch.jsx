import React from "react";
import { Icon } from "./icons.jsx";

/** Graph or text, and light or dark: the same control in both modes. */
export function ModeSwitch({ mode, setMode, theme, toggleTheme }) {
  return (
    <div className="ms" role="group" aria-label="view">
      <button className={"ms-seg" + (mode === "graph" ? " on" : "")} onClick={() => setMode("graph")} title="Graph mode (G)">
        <Icon name="graph" size={13}/><span>graph</span>
      </button>
      <button className={"ms-seg" + (mode === "text" ? " on" : "")} onClick={() => setMode("text")} title="Text mode (X)">
        <Icon name="text" size={13}/><span>text</span>
      </button>
      <button className="ms-theme" onClick={toggleTheme} title={`Switch to ${theme === "dark" ? "light" : "dark"} (T)`}>
        <Icon name={theme === "dark" ? "sun" : "moon"} size={14}/>
      </button>
    </div>
  );
}
