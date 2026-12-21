import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { homeRows, recordTypes } from "./collections.js";
import { collectionModel, definesNothing, endOf, nameWords, notReadOf, wordSubjects } from "./collection.js";
import { collectionReads, wordsRead } from "./sparql.js";
import { readEach, readSummary } from "./reads.js";
import { records, useRecords } from "./store.js";
import { trailTo } from "./levels.js";
import { Evidence } from "./evidence.jsx";
import { RdfName, RDF_NAME } from "./rdf-names.jsx";
import { rovingFocus, rovingKey, rovingStops } from "./roving.js";
import { linkTo, plural, valueType } from "../lib/meaning.js";

const BIG = 1_000_000;

// A list of buttons with one Tab stop.
export function Roving({ as: Tag = "ul", className, label, children }) {
  const ref = useRef(null);
  useLayoutEffect(() => rovingStops(ref.current));
  return <Tag ref={ref} className={className} aria-label={label} onKeyDown={rovingKey} onFocus={rovingFocus}>{children}</Tag>;
}

/** One collection: its types, its records by type, its fields and links, its rules. */
export function CollectionPage({ iri, go, navigate }) {
  const { graphs, reads, verdicts } = useRecords();
  const graph = graphs?.find((g) => g.iri === iri) ?? null;
  const [answers, setAnswers] = useState({});
  const [timings, setTimings] = useState([]);
  const [run, setRun] = useState(0);
  const [summary, setSummary] = useState(undefined);
  const [counting, setCounting] = useState(false);
  const heading = useRef(null);
  const asked = useMemo(() => collectionReads(iri), [iri]);
  const [wordsAsked, setWordsAsked] = useState(null);

  useEffect(() => { heading.current?.focus(); }, [iri]);
  // A change to this collection reads it again.
  useEffect(() => records.onChanged((changed) => {
    if (!Array.isArray(changed) || changed.includes(iri)) { setRun((n) => n + 1); setSummary(undefined); }
  }), [iri]);

  // Its reads at once; then the names and definitions of what they found.
  useEffect(() => {
    const ac = new AbortController();
    setTimings([]);
    (async () => {
      const got = {};
      for await (const r of readEach(asked, ac.signal)) {
        if (ac.signal.aborted) return;
        got[r.key] = r.error ? [] : r.rows;
        setAnswers((was) => ({ ...was, [r.key]: got[r.key] }));
        setTimings((was) => [...was, r]);
      }
      const w = wordsRead(iri, wordSubjects(got));
      setWordsAsked(w);
      if (!w) return;
      for await (const r of readEach([w], ac.signal)) {
        if (ac.signal.aborted) return;
        setAnswers((was) => ({ ...was, words: r.error ? [] : r.rows }));
        setTimings((was) => [...was, r]);
      }
    })();
    return () => ac.abort();
  }, [iri, asked, run]);

  useEffect(() => {
    if (summary !== undefined) return;
    const ac = new AbortController();
    readSummary(iri, { signal: ac.signal }).then((s) => !ac.signal.aborted && setSummary(s ?? null), () => !ac.signal.aborted && setSummary(null));
    return () => ac.abort();
  }, [iri, summary]);

  const count = async () => {
    setCounting(true);
    try { setSummary(await readSummary(iri, { count: true })); }
    catch (e) { setSummary({ state: "failed", rows: [], error: String(e?.message || e) }); }
    finally { setCounting(false); }
  };

  const model = useMemo(() => collectionModel(answers), [answers]);
  const typeName = useMemo(() => {
    const own = new Map(model.types.map((t) => [t.iri, t.name]));
    return (t) => own.get(t) ?? nameWords(endOf(t));
  }, [model]);
  const own = new Set(model.types.map((t) => t.iri));
  const toType = (type) => navigate(trailTo({ collection: iri, type }));
  // A plain element, not a component made in render: a remount would drop the reader's focus.
  const typeLink = (t) => <button className="r-link" onClick={() => toType(t)}>{typeName(t)}</button>;

  if (!graphs) return <p className="r-reading r-beat">Reading the collections…</p>;
  if (!graph) return <p className="r-note">This collection is not in the list any more. ⌫ goes back.</p>;
  const row = homeRows([graph], reads, verdicts, new Map(summary ? [[iri, summary]] : []))[0];
  const rulesIri = verdicts.get(iri)?.other_iri;
  const held = summary && (summary.state === "cached" || summary.state === "stale");
  const kinds = held ? recordTypes(summary.rows) : [];
  const landed = asked.every((r) => r.key in answers);
  const all = wordsAsked ? [...asked, wordsAsked] : asked;
  // A collection that defines nothing (records only, or rules only): its rules first, then its
  // records, and what it does not define in one quiet line.
  const nothing = definesNothing({ landed, model, timings });
  const typesUnread = notReadOf(timings, ["types"]);
  const fieldsUnread = notReadOf(timings, ["props"]);
  const rulesPart = model.ruleTypes.length > 0 && (
    <section aria-labelledby="r-rules-h">
      <h2 id="r-rules-h">Rules for these types<RdfName text={RDF_NAME.rule}/></h2>
      <Roving className="r-inline" label="types its rules are for">
        {model.ruleTypes.map((t) => <li key={t}><button className="r-link" onClick={() => toType(t)}>{typeName(t)}</button></li>)}
      </Roving>
    </section>
  );

  return (
    <article className="r-page r-collection">
      <header className="r-page-head">
        <h1 ref={heading} tabIndex={-1}>{row.name}</h1>
        <p className="r-id">{iri}</p>
        <p className="r-facts">{[...row.holds, row.size, row.state].join(" · ")}</p>
        <p className="r-facts">
          last check: {row.check}
          {rulesIri && rulesIri !== iri && <> · <button className="r-link" onClick={() => navigate(trailTo({ collection: rulesIri }))}>the rules it was checked against</button></>}
        </p>
        <p className="r-go">
          <button className="r-btn" onClick={() => go("graph")}>see it in graph ⇄</button>
          <button className="r-btn" onClick={() => go("text")}>open in text ⇄</button>
        </p>
      </header>

      {nothing && rulesPart}
      {!nothing && (
        <section aria-labelledby="r-types-h">
          <h2 id="r-types-h">Types it defines{model.types.length ? ` (${model.types.length})` : ""}<RdfName text={RDF_NAME.type}/></h2>
          {!landed && !model.types.length ? <p className="r-reading r-beat">reading…</p>
            : !model.types.length ? (typesUnread ? <p className="r-warn">{typesUnread}</p> : <p className="r-dim">It defines no types of its own.</p>)
            : (
              <Roving className="r-glossary" label="types it defines, A to Z">
                {model.types.map((t) => (
                  <li key={t.iri}>
                    <button className="r-term" onClick={() => toType(t.iri)} title={t.iri}>{t.name}</button>
                    <RdfName iri={t.iri}/>
                    {t.definition && <div className="r-def">{t.definition}</div>}
                  </li>
                ))}
              </Roving>
            )}
        </section>
      )}

      <section aria-labelledby="r-held-h">
        <h2 id="r-held-h">Records it holds, by type<RdfName text={RDF_NAME.records}/></h2>
        {summary === undefined ? <p className="r-reading r-beat">reading…</p> : (
          <>
            {kinds.length > 0 && (
              <Roving className="r-types" label="its records by type">
                {kinds.map((t) => (
                  <li key={t.iri}><button className="r-link" onClick={() => toType(t.iri)}>{typeName(t.iri)}</button><span className="r-dim">{plural(t.n, "record")}</span></li>
                ))}
              </Roving>
            )}
            {held && !summary.cut && !kinds.length && <p className="r-dim">No records of its own: it describes types and fields.</p>}
            {graph.asserted > 0 && (!held || summary.cut) && (
              summary?.state === "failed" ? <p className="r-warn">Counting its records stopped: {summary.error}</p>
              : counting || summary?.state === "computing" ? <p className="r-beat">counting its records…</p>
              : (
                <p className="r-ask">{held ? `Only its ${summary.rows.length} biggest types are counted.` : "Its records are not counted yet."}{" "}
                  <button className="r-btn" onClick={count}>
                    {held ? "count them all" : "count them"}{graph.asserted > BIG ? ` (reads all ${Number(graph.asserted).toLocaleString("en")} facts once)` : ""}
                  </button>
                </p>
              )
            )}
          </>
        )}
      </section>

      {nothing && <p className="r-dim r-gap">It defines no types or fields of its own.</p>}
      {!nothing && (
        <section aria-labelledby="r-fields-h">
          <h2 id="r-fields-h">Fields and links{model.fields.length ? ` (${model.fields.length})` : ""}<RdfName text={`${RDF_NAME.field} · ${RDF_NAME.link}`}/></h2>
          {!landed && !model.fields.length ? <p className="r-reading r-beat">reading…</p>
            : !model.fields.length ? (fieldsUnread ? <p className="r-warn">{fieldsUnread}</p> : <p className="r-dim">It describes no fields of its own.</p>)
            : (
              <Roving className="r-fields" label="its fields and links, A to Z">
                {model.fields.map((f) => (
                  <li key={f.iri}>
                    <div className="r-fname"><span title={f.iri}>{f.name}</span><RdfName iri={f.iri}/></div>
                    <div className="r-fused">
                      {f.usedOn.length ? <>used on {[...f.usedOn].sort((a, b) => typeName(a).localeCompare(typeName(b))).map((t, i) => (
                        <React.Fragment key={t}>{i > 0 && ", "}{own.has(t) ? typeLink(t) : typeName(t)}</React.Fragment>
                      ))}</> : <span className="r-dim">any record may use it<RdfName text={RDF_NAME.anyRecordMay}/></span>}
                    </div>
                    <div className="r-fholds">
                      {f.kind === "link"
                        ? (f.range ? <>→ {own.has(f.range) ? typeLink(f.range) : typeName(f.range)}</> : linkTo("any"))
                        : valueType(f.range).name}
                    </div>
                    {f.definition && <div className="r-def">{f.definition}</div>}
                  </li>
                ))}
              </Roving>
            )}
        </section>
      )}
      {!nothing && rulesPart}

      <Evidence title={`How this was read: ${all.length} reads of this collection`} reads={all} timings={timings}/>
    </article>
  );
}
