import React from "react";
import { Icon } from "./icons.jsx";
import { MODES } from "./modes.js";

const TITLES = { records: "Records mode (R)", graph: "Graph mode (G)", text: "Text mode (X)" };

/** Records, graph or text, and light or dark: the same control in all three modes. */
export function ModeSwitch({ mode, go, theme, toggleTheme }) {
  return (
    <div className="ms" role="group" aria-label="mode">
      {MODES.map((m) => (
        <button key={m} className={"ms-seg" + (mode === m ? " on" : "")} aria-pressed={mode === m} onClick={() => go(m)} title={TITLES[m]}>
          <Icon name={m} size={13}/><span>{m}</span>
        </button>
      ))}
      <button className="ms-theme" onClick={toggleTheme} title={`Switch to ${theme === "dark" ? "light" : "dark"} (T)`}>
        <Icon name={theme === "dark" ? "sun" : "moon"} size={14}/>
      </button>
    </div>
  );
}
