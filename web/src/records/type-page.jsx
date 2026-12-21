import React, { useEffect, useMemo, useRef, useState } from "react";
import { typeReads, wordsRead, fieldsQuery } from "./sparql.js";
import { readEach, readFields, ruleCollections, ruleReads, rulesFor } from "./reads.js";
import { typeFields, vocabFrom, distinctNames, holdsNote } from "./fields.js";
import { endOf, isIdentifier, nameWords, namedFrom, notReadOf } from "./collection.js";
import { records, useRecords } from "./store.js";
import { trailTo } from "./levels.js";
import { Evidence } from "./evidence.jsx";
import { Roving } from "./collection-page.jsx";
import { RdfName, RDF_NAME } from "./rdf-names.jsx";
import { SCAFFOLDING, RULE_LINK_TYPE } from "./terms.js";
import { plural } from "../lib/meaning.js";

// At most this many collections that define the type are read for its fields.
const DECLARERS_MAX = 6;
const WORDS_MAX = 400;

const and = (xs) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const by = (key) => (r) => r.key === key;

/** One type, as a record of it holds: its fields, from a rule, the vocabulary, the records and any record may. */
export function TypePage({ collection, type, go, navigate }) {
  const { graphs, names: collectionNames } = useRecords();
  const tr = useMemo(() => typeReads(collection, type), [collection, type]);
  const [run, setRun] = useState(0);
  const [found, setFound] = useState({}); // key → rows
  const [timings, setTimings] = useState([]);
  const [asked, setAsked] = useState([]);
  const [profile, setProfile] = useState(null);
  const [s1, setS1] = useState(null);
  const [more, setMore] = useState(false);
  const heading = useRef(null);
  const wordsAsked = useRef(new Set());

  useEffect(() => { heading.current?.focus(); }, [collection, type]);
  useEffect(() => records.onChanged((changed) => {
    if (!Array.isArray(changed) || changed.includes(collection)) setRun((n) => n + 1);
  }), [collection]);

  const take = (list) => setAsked((was) => [...was, ...list.filter((r) => !was.some(by(r.key)))]);
  const land = (r) => {
    setFound((was) => ({ ...was, [r.key]: r.error ? [] : r.rows }));
    setTimings((was) => [...was.filter((t) => t.key !== r.key), r]);
  };

  // Where the type is defined and which rules aim at it; then each definer's reads, and the rules.
  useEffect(() => {
    if (!tr) return undefined;
    const ac = new AbortController();
    setFound({}); setTimings([]); setAsked([]); setProfile(null); setS1(null); setMore(false);
    wordsAsked.current = new Set();
    const first = [tr.declaredIn, tr.rulesIn, tr.rulesImplicit];
    take(first);
    (async () => {
      const got = {};
      for await (const r of readEach(first, ac.signal)) {
        if (ac.signal.aborted) return;
        got[r.key] = r.error ? [] : r.rows;
        land(r);
        if (r.key === "declaredIn") {
          const reads = got.declaredIn.map((x) => x.g).filter(isIdentifier).slice(0, DECLARERS_MAX)
            .flatMap((g) => tr.perDeclarer(g).map((q) => ({ ...q, key: `${q.key} ${g}`, what: `${q.what} (in ${g})`, g })));
          take(reads);
          (async () => { for await (const x of readEach(reads, ac.signal)) if (!ac.signal.aborted) land(x); })();
        }
        if ("rulesIn" in got && "rulesImplicit" in got && !got.rulesAsked) {
          got.rulesAsked = true;
          const reads = ruleReads(ruleCollections(got.rulesIn, got.rulesImplicit).read);
          take(reads);
          (async () => { for await (const x of readEach(reads, ac.signal)) if (!ac.signal.aborted) land(x); })();
        }
      }
    })();
    readFields(collection, type, { signal: ac.signal }).then(({ profile: p, ms }) => {
      if (ac.signal.aborted) return;
      setProfile(p);
      setS1({ ms, fromCache: !!p?.from_cache });
    });
    return () => ac.abort();
  }, [tr, run]);

  // Nothing of this type here: where its records are.
  const none = profile && !profile.error && Number(profile.records) === 0;
  useEffect(() => {
    if (!none || !tr) return undefined;
    const ac = new AbortController();
    take([tr.elsewhere]);
    (async () => { for await (const r of readEach([tr.elsewhere], ac.signal)) if (!ac.signal.aborted) land(r); })();
    return () => ac.abort();
  }, [none, tr]);

  const declarers = useMemo(() => (found.declaredIn || []).map((x) => x.g).filter(isIdentifier).slice(0, DECLARERS_MAX), [found.declaredIn]);
  const definers = useMemo(() => distinctNames(declarers, collectionNames), [declarers, collectionNames]);
  const vocab = useMemo(() => declarers.filter((g) => `domains ${g}` in found).map((g) => vocabFrom(g, definers.get(g), Object.fromEntries(
    tr.perDeclarer(g).map((q) => [q.key, found[`${q.key} ${g}`]]),
  ))), [declarers, found, definers, tr]);
  const ruleAsked = asked.filter((r) => r.key.startsWith("statements ") || r.key.startsWith("types ") || r.key.startsWith("lists "));
  const rules = useMemo(() => (ruleAsked.length && ruleAsked.every((r) => r.key in found) ? rulesFor(type, ruleAsked, found) : []), [found, type, asked]);
  const rulesAt = ruleCollections(found.rulesIn, found.rulesImplicit);

  // The words of everything named on the page, in the collection in view and in each definer.
  const subjects = useMemo(() => {
    const s = new Set([type]);
    for (const v of vocab) {
      for (const e of v.edges) { s.add(e.c); s.add(e.d); }
      for (const c of v.children) s.add(c);
      for (const d of v.domains) { s.add(d.p); s.add(d.d); }
      for (const p of v.noDomain) s.add(p);
      for (const [, r] of v.ranges) s.add(r);
    }
    for (const r of rules) {
      s.add(r.property.predicate);
      for (const c of r.property.constraints || []) if (c.component === RULE_LINK_TYPE) s.add(c.value);
    }
    for (const f of profile?.fields || []) s.add(f.property);
    return [...s].filter(isIdentifier).slice(0, WORDS_MAX);
  }, [vocab, rules, profile, type]);
  useEffect(() => {
    const fresh = subjects.filter((x) => !wordsAsked.current.has(x));
    if (!fresh.length || !("declaredIn" in found)) return;
    for (const x of fresh) wordsAsked.current.add(x);
    const n = wordsAsked.current.size;
    const reads = [...new Set([collection, ...declarers])].map((g) => {
      const w = wordsRead(g, fresh);
      return w && { ...w, key: `words ${n} ${g}`, what: `the names and definitions of ${plural(fresh.length, "term")} (in ${g})`, g };
    }).filter(Boolean);
    take(reads);
    const ac = new AbortController();
    (async () => { for await (const r of readEach(reads, ac.signal)) if (!ac.signal.aborted) land(r); })();
  }, [subjects, declarers, "declaredIn" in found]);

  // Names: the collection in view first, then each definer in turn.
  const words = useMemo(() => {
    const order = [collection, ...declarers.filter((g) => g !== collection)];
    const out = new Map();
    for (const g of order) {
      const rows = asked.filter((r) => r.g === g && r.key.startsWith("words ")).flatMap((r) => found[r.key] || []);
      for (const [iri, w] of namedFrom(rows)) if (!out.has(iri)) out.set(iri, { ...w, g });
    }
    return out;
  }, [asked, found, collection, declarers]);
  const nameOf = (iri) => words.get(iri)?.name ?? nameWords(endOf(iri));
  const names = useMemo(() => new Map([...words].map(([iri, w]) => [iri, w.name])), [words]);

  const model = useMemo(() => typeFields({ type, rules, vocab, profile, names }), [type, rules, vocab, profile, names]);
  const parents = [...new Set(vocab.flatMap((v) => v.edges.filter((e) => e.c === type).map((e) => e.d)))].filter((d) => isIdentifier(d) && !SCAFFOLDING.includes(d));
  const children = [...new Set(vocab.flatMap((v) => v.children))].filter((c) => c !== type);
  const toType = (t, g = collection) => navigate(trailTo({ collection: g, type: t }));
  const toCollection = (g) => navigate(trailTo({ collection: g }));
  // A plain element, not a component made in render: a remount would drop the reader's focus.
  const typeLink = (t) => <button className="r-link" onClick={() => toType(t)} title={t}>{nameOf(t)}</button>;

  if (!tr) return <p className="r-note">This type's name cannot be written into a read. ⌫ goes back.</p>;
  const graph = graphs?.find((g) => g.iri === collection);
  const here = collectionNames.get(collection) ?? endOf(collection);
  const me = words.get(type);
  const vocabRead = declarers.length > 0 && declarers.every((g) => `domains ${g}` in found);
  const reading = !("declaredIn" in found) || (declarers.length > 0 && !vocabRead);
  const elsewhere = (found.elsewhere || []).filter((r) => r.g !== collection && Number(r.n) > 0);
  // A read of its definitions or rules that failed: said, never taken for "none".
  const unread = notReadOf(timings, asked.filter((r) => !r.key.startsWith("words ") && r.key !== "elsewhere").map((r) => r.key));
  const s1Read = {
    key: "fields", what: `how many of its records use each field — ${s1 ? (s1.fromCache ? "answered from the kept count" : "counted now and kept") : "counting"}`,
    query: fieldsQuery(collection, type),
  };
  const s1Timing = s1 && { key: "fields", ms: s1.ms, rows: profile?.fields || [], error: profile?.error };

  return (
    <article className="r-page r-type">
      <header className="r-page-head">
        <h1 ref={heading} tabIndex={-1}>{nameOf(type)}<RdfName iri={type}/></h1>
        <p className="r-id">{type}</p>
        {me?.full && (
          <div className="r-about">
            <p className={more ? "r-full" : "r-full r-clamp"}>{me.full}</p>
            {me.full.length > 240 && <button className="r-link" onClick={() => setMore((m) => !m)} aria-expanded={more}>{more ? "less" : "more"}</button>}
            {me.g !== collection && <span className="r-dim r-from"> words from {definers.get(me.g) ?? collectionNames.get(me.g) ?? endOf(me.g)}</span>}
          </div>
        )}
        {parents.length > 0 && <p className="r-facts">is a kind of{" "}{parents.map((p, i) => <React.Fragment key={p}>{i > 0 && ", "}{typeLink(p)}</React.Fragment>)}<RdfName text={RDF_NAME.parent}/></p>}
        {children.length > 0 && <p className="r-facts">more specific kinds:{" "}{children.map((c, i) => <React.Fragment key={c}>{i > 0 && ", "}{typeLink(c)}</React.Fragment>)}</p>}
        <p className="r-facts">
          {!profile ? <span className="r-beat">counting its records{graph?.asserted > 0 ? ` among ${Number(graph.asserted).toLocaleString("en")} facts` : ""}…</span>
            : profile.error ? <span className="r-warn">its records not counted: {profile.error}</span>
            : <>{plural(profile.records, "record")} in {here}</>}
        </p>
        <p className="r-facts">
          {!("declaredIn" in found) ? "reading where it is defined…"
            : declarers.length ? <>defined in {declarers.map((g, i) => (
              <React.Fragment key={g}>{i > 0 && (i === declarers.length - 1 ? " and " : ", ")}<button className="r-link" onClick={() => toCollection(g)} title={g}>{definers.get(g)}</button></React.Fragment>
            ))}</> : notReadOf(timings, ["declaredIn"]) ?? "no collection defines it as a type"}
          {rulesAt.read.length > 0 && <> · rules for it in {rulesAt.read.map((g, i) => (
            <React.Fragment key={g}>{i > 0 && ", "}<button className="r-link" onClick={() => toCollection(g)}>{collectionNames.get(g) ?? endOf(g)}</button></React.Fragment>
          ))}{rulesAt.more > 0 && <span className="r-dim"> and {plural(rulesAt.more, "more collection")}, not read</span>}</>}
        </p>
        <p className="r-go">
          <button className="r-btn" onClick={() => go("graph")}>see it in graph ⇄</button>
          <button className="r-btn" onClick={() => go("text")}>open in text ⇄</button>
        </p>
      </header>

      <section aria-labelledby="r-tf-h">
        <h2 id="r-tf-h">What a record of this type holds{model.rows.length ? ` (${model.rows.length})` : ""}<RdfName text={`${RDF_NAME.field} · ${RDF_NAME.link}`}/></h2>
        {model.notes.map((n) => <p key={n} className="r-dim">{n}.</p>)}
        {unread && model.rows.length > 0 && <p className="r-warn">{unread} The fields below may be fewer than there are.</p>}
        {!model.rows.length ? (reading || !profile ? <p className="r-reading r-beat">reading…</p>
          : <p className={unread || profile.error ? "r-warn" : "r-dim"}>{holdsNote({ anyMay: model.anyMay, profile, unread })}</p>) : (
          <table className="r-ftable">
            <caption className="r-sr">its fields, what each holds, and how full</caption>
            <thead>
              <tr>{["Field", "Value type", "How many", "Rule", "From", "Filled in"].map((h) => <th key={h} scope="col">{h}</th>)}</tr>
            </thead>
            <Roving as="tbody" label="its fields">
              {model.rows.map((r) => {
                const inherited = r.sources.find((s) => s.says.startsWith("from "));
                return (
                  <React.Fragment key={r.iri}>
                    <tr className={[r.disagree.length ? "r-has-note" : "", r.unused ? "r-unused" : ""].join(" ").trim() || undefined}>
                      <th scope="row" className="r-fname" title={r.iri}>{r.name}<RdfName iri={r.iri}/>{inherited && <span className="r-dim r-inh"> {inherited.says}</span>}</th>
                      <td data-h="Value type">
                        {r.valueType?.link ? <button className="r-link" onClick={() => toType(r.valueType.link)} title={r.valueType.link}>{r.valueType.name}</button>
                          : r.valueType ? r.valueType.name : <span className="r-dim">not said</span>}
                        {r.valueType?.hint && <span className="r-dim"> {r.valueType.hint}</span>}
                      </td>
                      <td data-h="How many">{r.howMany}</td>
                      <td data-h="Rule">{r.rule || <span className="r-dim">—</span>}</td>
                      <td data-h="From" title={r.sources.map((s) => `${s.collection}: ${s.says}`).join("\n")}>{r.from.join(" · ")}</td>
                      <td data-h="Filled in">{r.filled == null ? <span className="r-dim r-beat">counting…</span> : r.filled || <span className="r-dim">—</span>}</td>
                    </tr>
                    {r.disagree.length > 0 && <tr className="r-disagree"><td colSpan={6}>{r.disagree.map((d) => <div key={d} className="r-warn">{d}</div>)}</td></tr>}
                  </React.Fragment>
                );
              })}
            </Roving>
          </table>
        )}
        {model.anyMay.length > 0 && (
          <details className="r-anymay" open={!model.rows.length || undefined}>
            <summary>Fields any record may use ({model.anyMay.length})<RdfName text={RDF_NAME.anyRecordMay}/></summary>
            <ul className="r-inline">
              {model.anyMay.map((f) => (
                <li key={f.iri} title={f.iri}>{f.name}{f.valueType && <span className="r-dim"> · {f.valueType.name}</span>}</li>
              ))}
            </ul>
          </details>
        )}
      </section>

      {none && (
        <section aria-labelledby="r-else-h">
          <h2 id="r-else-h">Records of this type</h2>
          <p>No records of this type in {here}.</p>
          {!("elsewhere" in found) ? <p className="r-reading r-beat">looking in the other collections…</p>
            : !elsewhere.length ? (notReadOf(timings, ["elsewhere"]) ? <p className="r-warn">{notReadOf(timings, ["elsewhere"])}</p> : <p className="r-dim">Not in any other collection either.</p>)
            : (
              <>
                <p className="r-dim">Elsewhere:</p>
                <Roving className="r-types" label="collections that hold records of this type">
                  {elsewhere.map((r) => (
                    <li key={r.g}><button className="r-link" onClick={() => toType(type, r.g)}>{collectionNames.get(r.g) ?? endOf(r.g)}</button><span className="r-dim">{plural(r.n, "record")}</span></li>
                  ))}
                </Roving>
              </>
            )}
        </section>
      )}

      <Evidence title={`How this was read: ${asked.length + 1} reads`} reads={[s1Read, ...asked]} timings={s1Timing ? [s1Timing, ...timings] : timings}/>
    </article>
  );
}
