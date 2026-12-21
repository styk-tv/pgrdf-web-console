import React, { useEffect } from "react";
import { readTone } from "../graph/prefs.js";
import { Home } from "./home.jsx";
import "./records.css";

// Records: the collections, their types and their records in plain words, for the people who
// maintain meaning. Read-only. The switch (chrome) moves the place to graph or text mode.
export default function RecordsApp({ chrome, theme, go }) {
  // The tone chosen in graph mode's view panel colours Records too.
  useEffect(() => { document.documentElement.dataset.tone = readTone(theme); }, [theme]);
  return (
    <div className="krec">
      <header className="r-top">
        {chrome}
        <span className="r-brand">Records</span>
        <nav className="r-trail" aria-label="where you are"><b>collections</b></nav>
      </header>
      <main className="r-main">
        <Home go={go}/>
      </main>
    </div>
  );
}
