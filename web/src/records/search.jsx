import React, { forwardRef, useEffect, useLayoutEffect, useRef, useState } from "react";
import { searchText, searchGroups, searchFooter } from "./search.js";
import { searchReads } from "./sparql.js";
import { readEach } from "./reads.js";
import { useRecords } from "./store.js";
import { distinctNames } from "./fields.js";
import { trailTo } from "./levels.js";
import { rovingFocus, rovingKey, rovingStops } from "./roving.js";

const PAUSE_MS = 300;

/** The top bar's search over every collection's names and definitions; its results drop down under it. */
export const Search = forwardRef(function Search({ navigate }, input) {
  const { graphs, names } = useRecords();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState(null); // { groups, footer } | { error }
  const [busy, setBusy] = useState(false);
  const list = useRef(null);
  const box = useRef(null);
  const text = searchText(q);

  // After a pause, the words; then what kind each term is.
  useEffect(() => {
    if (!text) { setAnswer(null); setBusy(false); return undefined; }
    const ac = new AbortController();
    const timer = setTimeout(async () => {
      setBusy(true);
      const t0 = performance.now();
      const got = {};
      for await (const r of readEach(searchReads(text), ac.signal)) got[r.key] = r;
      if (ac.signal.aborted) return;
      const failed = Object.values(got).find((r) => r.error);
      if (failed) { setAnswer({ error: failed.error }); setBusy(false); return; }
      const words = Object.values(got).flatMap((r) => r.rows);
      const kindsRead = searchReads(text, words.map((r) => r.s))[3];
      let kinds = [];
      if (kindsRead) for await (const r of readEach([kindsRead], ac.signal)) kinds = r.error ? [] : r.rows;
      if (ac.signal.aborted) return;
      const groups = searchGroups(words, kinds, distinctNames((graphs || []).map((g) => g.iri), names), text.replace(/\\'/g, "'"));
      const shown = groups.reduce((n, g) => n + g.hits.length, 0);
      const rows = Math.max(got.names.rows.length, got.definitions.rows.length);
      setAnswer({ groups, footer: searchFooter({ collections: graphs?.length ?? 0, ms: performance.now() - t0, shown, rows }) });
      setBusy(false);
      setOpen(true);
    }, PAUSE_MS);
    return () => { clearTimeout(timer); ac.abort(); };
  }, [text]);

  useLayoutEffect(() => rovingStops(list.current));
  // A click anywhere else closes the results.
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => { if (!box.current?.contains(e.target)) setOpen(false); };
    addEventListener("pointerdown", away);
    return () => removeEventListener("pointerdown", away);
  }, [open]);

  const choose = (h) => {
    setOpen(false);
    navigate(trailTo(h.kind === "type" ? { collection: h.collection, type: h.iri } : { collection: h.collection }));
  };
  const close = (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    setOpen(false);
    input.current?.focus();
  };

  return (
    <div className="r-search" ref={box} onKeyDown={close}>
      <input ref={input} type="search" value={q} placeholder="search names and definitions ( / )"
        aria-label="search the names and definitions in every collection" aria-expanded={open && !!answer} aria-controls="r-results"
        onChange={(e) => { setQ(e.target.value); setOpen(true); }}
        onFocus={() => answer && setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && list.current) { e.preventDefault(); list.current.querySelector("button")?.focus(); }
          if (e.key === "Enter" && answer?.groups?.[0]) { e.preventDefault(); choose(answer.groups[0].hits[0]); }
        }}/>
      {busy && <span className="r-search-beat r-beat" aria-hidden="true">…</span>}
      {open && answer && (
        <div className="r-results" id="r-results">
          {answer.error ? <p className="r-warn">The search stopped: {answer.error}</p> : (
            <>
              <p className="r-dim r-results-head" role="status">{answer.footer}</p>
              {answer.groups.length > 0 && (
                <div ref={list} onKeyDown={rovingKey} onFocus={rovingFocus}>
                  {answer.groups.map((g) => (
                    <section key={g.label} aria-label={g.label}>
                      <h3>{g.label}</h3>
                      <ul>
                        {g.hits.map((h) => (
                          <li key={`${h.collection} ${h.iri}`}>
                            <button onClick={() => choose(h)} title={h.iri}>
                              <span className="r-hit">{h.name}</span><span className="r-dim"> · {h.collectionName}</span>
                              {h.where === "definition" && <span className="r-hit-text">{h.text}</span>}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </section>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
});
