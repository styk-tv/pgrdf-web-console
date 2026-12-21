import React, { useCallback, useEffect, useRef, useState } from "react";
import { readTone } from "../graph/prefs.js";
import { Home } from "./home.jsx";
import { CollectionPage } from "./collection-page.jsx";
import { TypePage } from "./type-page.jsx";
import { levelOf, trailTo, upFrom } from "./levels.js";
import { useRecords } from "./store.js";
import { tailOf } from "./collections.js";
import { RdfNamesSwitch } from "./rdf-names.jsx";
import { Search } from "./search.jsx";
import "./records.css";

const typing = (el) => !!el?.closest?.("input, textarea, select, [contenteditable='true']");

// Records: the collections, their types and their records in plain words, for the people who
// maintain meaning. Read-only. The switch (chrome) moves the place to graph or text mode; the
// level is the trail in the address, shared with graph mode.
export default function RecordsApp({ chrome, theme, go }) {
  // The tone chosen in graph mode's view panel colours Records too.
  useEffect(() => { document.documentElement.dataset.tone = readTone(theme); }, [theme]);
  const [search, setSearch] = useState(location.search);
  const navigate = useCallback((s) => {
    history.replaceState(history.state, "", `${location.pathname}${s}${location.hash}`);
    setSearch(s);
  }, []);
  const at = levelOf(search);
  const { names } = useRecords();
  const nameOf = (iri) => names.get(iri) ?? tailOf(iri);
  const open = useCallback((iri) => navigate(trailTo({ collection: iri })), [navigate]);

  const searchField = useRef(null);
  // ⌫ goes up one level and / goes to the search, unless the key is typing.
  useEffect(() => {
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
      if (e.key === "/") { e.preventDefault(); searchField.current?.focus(); return; }
      if (e.key !== "Backspace") return;
      const up = upFrom(location.search);
      if (up === null) return;
      e.preventDefault();
      navigate(up);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [navigate]);

  const crumbs = [{ label: "collections", to: { collection: null } }];
  if (at.collection) crumbs.push({ label: nameOf(at.collection), to: { collection: at.collection } });
  if (at.type) crumbs.push({ label: tailOf(at.type), to: { collection: at.collection, type: at.type } });

  return (
    <div className="krec">
      <header className="r-top">
        {chrome}
        <span className="r-brand">Records</span>
        <nav className="r-trail" aria-label="where you are">
          {crumbs.map((c, i) => (
            <React.Fragment key={i}>
              {i > 0 && <span className="r-sep" aria-hidden="true">›</span>}
              <button className={"r-crumb" + (i === crumbs.length - 1 ? " here" : "")}
                aria-current={i === crumbs.length - 1 ? "page" : undefined}
                onClick={() => navigate(trailTo(c.to))}>{c.label}</button>
            </React.Fragment>
          ))}
        </nav>
        <Search ref={searchField} navigate={navigate}/>
        <RdfNamesSwitch/>
      </header>
      <main className="r-main">
        {at.level === "collections" && <Home go={go} open={open}/>}
        {at.level === "collection" && <CollectionPage key={at.collection} iri={at.collection} go={go} navigate={navigate}/>}
        {at.level === "type" && <TypePage key={`${at.collection} ${at.type}`} collection={at.collection} type={at.type} go={go} navigate={navigate}/>}
      </main>
    </div>
  );
}
