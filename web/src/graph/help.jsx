import React from "react";

// The help card (?): what each mode is for, every key, and what each light means. It opens
// by itself once, on the first visit.
const KEYS = [
  ["G · X", "graph mode · text mode"],
  ["T", "dark or light"],
  ["F", "full screen"],
  ["L", "hide every control"],
  ["0", "fit the stage to the window"],
  ["/", "filter the graphs"],
  ["i", "go to any IRI (where it lives), or find a name in the graph in focus"],
  ["1 – 9", "run a quick query for the graph in focus"],
  ["← ↑ → ↓", "select the nearest box that way"],
  ["Tab · ⇧Tab", "walk round the selected box's neighbours"],
  ["↵", "go closer: graph → classes → instances → links"],
  ["⌫", "go back one level"],
  ["e · ⇧E", "a term's links: add them beside it · take them off"],
  ["h · ⇧H", "one more hop from every open term · back to one hop"],
  ["m", "a graph's class map, or its two lists"],
  ["⇧M", "the overview map (shown while part of the drawing is out of sight)"],
  ["o · ⇧O", "keep only the selection and what is near it (o again: one hop wider) · show everything"],
  ["b · ⇧B", "save this place · open your places"],
  ["[ · ]", "boxes closer together · further apart"],
  ["Esc", "clear the selection, close this card"],
  ["?", "this card"],
];
const MOUSE = [
  ["click", "select a box; on a namespace, open or close it"],
  ["drag a box", "pin it where you drop it"],
  ["double-click", "a pinned box: unpin it · a term: add its links beside it"],
  ["⇧click", "a second graph on the catalog: what differs between the two"],
  ["drag the stage", "move around; let go moving and it coasts"],
  ["two fingers", "trackpad: move around · pinch: zoom"],
  ["wheel", "mouse: zoom at the pointer (the view panel can change it)"],
];
const LIGHTS = [
  ["cool", "ingested: loaded, not yet materialized"],
  ["teal", "materialized: inferences computed (or a predicate)"],
  ["ok", "conforms: the engine's last validation passed"],
  ["bad", "fails: the engine's last validation found results"],
  ["warn", "locked: no more changes"],
  ["acc", "a closed namespace, or an agent's call in flight"],
  ["ask", "a class; on a graph, judged with no verdict recorded"],
  ["ring", "empty, idle, or a literal"],
];

export function Help({ onClose }) {
  return (
    <div className="k-help-veil" onClick={onClose}>
      <div className="k-help" role="dialog" aria-label="help" onClick={(e) => e.stopPropagation()}>
        <h4><span>pgRDF console</span><button className="ico" title="close (Esc)" onClick={onClose}>×</button></h4>
        <div className="cols">
          <section>
            <div className="subh">two modes</div>
            <p><b>graph</b> — the database as a map. Every graph is a box, grouped by namespace. Select one and press ↵ to see its classes and predicates; go closer to instances and to one term's links.</p>
            <p><b>text</b> — the workbench: write SPARQL, read the SQL it becomes, browse a graph's triples, materialize, validate. Both modes see the same database.</p>
            <div className="subh">mouse</div>
            <dl className="kv">{MOUSE.map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>)}</dl>
          </section>
          <section>
            <div className="subh">keys</div>
            <dl className="kv">{KEYS.map(([k, v]) => <React.Fragment key={k}><dt><kbd>{k}</kbd></dt><dd>{v}</dd></React.Fragment>)}</dl>
            <div className="subh">lights</div>
            <dl className="kv">{LIGHTS.map(([k, v]) => <React.Fragment key={k}><dt><span className={`led ${k}`}/></dt><dd>{v}</dd></React.Fragment>)}</dl>
            <div className="subh">lines</div>
            <dl className="kv">
              <dt><svg width="26" height="8" aria-hidden="true"><path className="k-edge" d="M1,4 H25"/></svg></dt><dd>holds: a namespace and what is in it</dd>
              <dt><svg width="26" height="8" aria-hidden="true"><path className="k-edge imports" d="M1,4 H25"/></svg></dt><dd>owl:imports between graphs (dashed)</dd>
            </dl>
            <div className="subh">shacl lens badge</div>
            <p className="dim">A class the chosen shapes target carries its constraints per layer: <b>C</b> cardinality · <b>T</b> value type · <b>R</b> range &amp; string · <b>L</b> enumerations &amp; logic · <b>P</b> property pairs &amp; SPARQL.</p>
          </section>
        </div>
      </div>
    </div>
  );
}
