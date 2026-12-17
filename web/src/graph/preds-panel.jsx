import React, { useState } from "react";
import * as LIB from "../lib/lib.js";
import { PRESETS, STATES, narrowPreds, presetState, stateOf, vocabOf } from "./flags.js";
import { radioGroup } from "./press.js";

// Which links of the term on the stage are drawn: a preset, then each predicate shown, folded
// to a count or hidden. Clicking a predicate's name selects its box on the stage.

const LABEL = { show: "show", fold: "fold", hide: "hide" };
const TITLE = {
  show: "draw its terms (up to 12, then + N more)",
  fold: "one box with its count, no terms",
  hide: "leave it out (the term's card counts what is hidden)",
};

// A term with more predicates than this gets a field to narrow the list.
const FIND_FROM = 8;

export function PredsPanel({ preds, flags, onFlags, onPick, hidden, of = "term" }) {
  const [find, setFind] = useState("");
  if (!preds) return <div className="dim">Explore a term (↵ on a box, or i to go to an IRI) to choose which of its links are drawn.</div>;
  const set = (p, st) => {
    const overrides = { ...flags.overrides };
    // Back to what the preset says: no override needed.
    if (st === presetState(p.p, p.dir, flags.preset)) delete overrides[p.p];
    else overrides[p.p] = st;
    onFlags({ ...flags, overrides });
  };
  const shown = narrowPreds(preds, preds.length > FIND_FROM ? find : "");
  // Every predicate the field leaves, at once.
  const setAll = (st) => {
    const overrides = { ...flags.overrides };
    for (const p of shown) {
      if (st === presetState(p.p, p.dir, flags.preset)) delete overrides[p.p];
      else overrides[p.p] = st;
    }
    onFlags({ ...flags, overrides });
  };
  const overridden = Object.keys(flags.overrides || {}).length;
  // Each group of choices is one Tab stop; the arrows move within it.
  const presets = radioGroup(Object.keys(PRESETS), flags.preset, (k) => onFlags({ ...flags, preset: k }));
  return (
    <>
      <div className="k-knob">
        <span className="lab">preset</span>
        <div className="k-seg" role="radiogroup" aria-label="preset" onKeyDown={presets.onKeyDown}>
          {Object.entries(PRESETS).map(([k, o]) => (
            <button key={k} role="radio" aria-checked={flags.preset === k} tabIndex={presets.tab(k)} className={flags.preset === k ? "on" : ""} title={o.title} onClick={() => onFlags({ ...flags, preset: k })}>{o.label}</button>
          ))}
        </div>
      </div>
      <div className="dim k-preds-note">
        {hidden?.preds ? `${hidden.preds} ${of === "map" ? "left off the map" : "hidden"} · ${LIB.fullCount(hidden.links)} links` : "nothing hidden"}
        {overridden > 0 && <> · <button className="lnk" title="forget your choices for this graph; the preset decides again" onClick={() => onFlags({ ...flags, overrides: {} })}>reset {overridden}</button></>}
      </div>
      {preds.length > FIND_FROM && (
        <div className="k-preds-find">
          <input className="field" type="search" value={find} placeholder={`narrow ${preds.length} predicates`} aria-label="show only the predicates whose name holds this text"
            onChange={(e) => setFind(e.target.value)}/>
          {find.trim() && <span className="dim">{shown.length}</span>}
          {find.trim() && shown.length > 0 && <>
            <button className="lnk" title={`draw the terms of these ${shown.length} predicates`} onClick={() => setAll("show")}>show</button>
            <button className="lnk" title={`leave these ${shown.length} predicates out`} onClick={() => setAll("hide")}>hide</button>
          </>}
        </div>
      )}
      {shown.map((p) => {
        const st = stateOf(p.p, p.dir, flags);
        const rg = radioGroup(st === "tag" ? ["tag", ...STATES] : STATES, st, (k) => { if (k !== "tag") set(p, k); });
        return (
          <div key={`${p.dir}:${p.p}`} className={"row k-pred" + (st === "hide" ? " off" : "")}>
            <div className="t">
              <button className="lnk name" title={`${p.p}\n${of === "map" ? "links between classes · select a class it links" : `${p.dir === "in" ? "links into" : "links out of"} the term · select its box`}`} onClick={() => onPick(p)}>
                {p.dir === "in" ? "← " : ""}{LIB.abbreviate(p.p)}
              </button>
              {vocabOf(p.p) && <span className="dim">{vocabOf(p.p)}</span>}
              <span className="lab numf">{LIB.compactCount(p.n)}</span>
            </div>
            <div className="k-seg sm" role="radiogroup" aria-label={`${p.p} links`} onKeyDown={rg.onKeyDown}>
              {st === "tag" && <button className="on" role="radio" aria-checked tabIndex={rg.tab("tag")} title="written on the term's own box (a class), not drawn as links">tag</button>}
              {STATES.map((k) => (
                <button key={k} role="radio" aria-checked={st === k} tabIndex={rg.tab(k)} className={st === k ? "on" : ""} title={TITLE[k]} onClick={() => set(p, k)}>{LABEL[k]}</button>
              ))}
            </div>
          </div>
        );
      })}
    </>
  );
}
