import React from "react";

// The help card (?): what each mode is for, every key, and what each light means. It opens
// by itself once, on the first visit.
// Keys by what they are for.
const KEYS = [
  ["find", [
    ["/", "filter the graphs; ↓ walks the list, ↵ selects"],
    ["i", "go to any IRI (held by one graph: straight there), or find a name in the graph in focus"],
    ["1 – 9", "run a quick query for the graph in focus"],
  ]],
  ["move", [
    ["← ↑ → ↓", "select the nearest box that way"],
    ["Tab · ⇧Tab · c", "walk round the selected box's neighbours · into its card (Esc: back)"],
    ["0 · + · −", "fit the stage to the window · zoom in (brings more) · out"],
    ["⇧M", "the overview map (while part of the drawing is out of sight)"],
    ["[ · ]", "boxes closer together · further apart"],
  ]],
  ["look closer", [
    ["↵ · ⌫", "go closer (graph → classes → instances → links; on “+ N more”, the next page) · back one level"],
    ["m", "a graph's class map, or its two lists"],
    ["e · ⇧E", "a term's links (or a class's instances, on a map): add them beside it · take them off"],
    ["h · ⇧H", "one more hop from every open term · back to one hop"],
    ["o · ⇧O", "keep only the selection and what is near it (o again on it: one hop wider) · show all"],
  ]],
  ["keep", [
    ["b · ⇧B", "save this place · open your places"],
  ]],
  ["screen", [
    ["G · X", "graph mode · text mode"],
    ["T", "dark or light"],
    ["F · L", "full screen · hide every control"],
    ["Esc · ?", "clear the selection, close this card · this card"],
  ]],
];
const MOUSE = [
  ["click", "select a box; on a namespace, open or close it (its card lists its graphs)"],
  ["drag a box", "pin it where you drop it (the view panel lets every pin go, or lays the level out afresh)"],
  ["double-click", "a pinned box: unpin it · a term: add its links beside it"],
  ["⇧click", "a second graph on the catalog: what differs between the two"],
  ["drag the stage", "move around; let go moving and it coasts"],
  ["two fingers", "trackpad: move around · pinch: zoom (in: brings more)"],
  ["wheel", "mouse: zoom at the pointer (the view panel can change it)"],
  ["a column's name", "results: sort by it (again: the other way, then as answered); the field above narrows the rows"],
  ["a panel's title", "give it the room in its dock (the others keep their heads)"],
];
const LIGHTS = [
  ["cool", "ingested: loaded, not yet materialized"],
  ["teal", "materialized (or a predicate): “incl. N inferred”"],
  ["ok", "conforms: the engine's last validation passed"],
  ["bad", "fails: the engine's last validation found results"],
  ["warn", "locked: no more changes"],
  ["acc", "a closed namespace, or an agent's call in flight"],
  ["ask", "a class; on a graph, judged with no verdict recorded"],
  ["ring", "empty, idle, or a literal"],
];

const LINES = [
  ["", "holds: a namespace and what is in it; a link between terms"],
  ["imports", "owl:imports between graphs"],
  ["judged ok", "validated against: the engine's last verdict passed"],
  ["judged bad", "validated against: the last verdict failed"],
  ["derived", "carved, copied or moved from (the engine's record)"],
  ["decl", "class map: a property's declared domain → range"],
  ["sub", "class map: subclass of"],
  ["inst", "class map: an instance drawn beside its class (e)"],
  ["gone", "compare: only in A"],
  ["new", "compare: only in B"],
  ["lens-path", "lens: a link its shapes constrain (the card says what they ask)"],
];

export function Help({ onClose }) {
  return (
    <div className="k-help-veil" onClick={onClose}>
      <div className="k-help" role="dialog" aria-label="help" onClick={(e) => e.stopPropagation()}>
        <h4><span>pgRDF console</span><button className="ico" title="close (Esc)" onClick={onClose}>×</button></h4>
        <div className="cols">
          <section>
            <div className="subh">two modes</div>
            <p><b>graph</b> — the database as a map. Every graph is a box, grouped by namespace. Select one and press ↵ to see its classes and predicates; go closer to instances and to one term's links. The line under the trail says what a level holds; its hidden or folded count opens the predicates panel. On the two lists, a field in the trail narrows them.</p>
            <p><b>text</b> — the workbench: write SPARQL, read the SQL it becomes, browse a graph's triples, materialize, validate. Both modes see the same database; a graph's header there opens it “on the map”.</p>
            <p>A judged graph's card opens it “with its lens” — the shapes that judged it. A copied address keeps the place, the selection and the lens.</p>
            <div className="subh">mouse</div>
            <dl className="kv">{MOUSE.map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>)}</dl>
          </section>
          <section>
            {KEYS.map(([group, keys]) => (
              <React.Fragment key={group}>
                <div className="subh">keys · {group}</div>
                <dl className="kv">{keys.map(([k, v]) => <React.Fragment key={k}><dt><kbd>{k}</kbd></dt><dd>{v}</dd></React.Fragment>)}</dl>
              </React.Fragment>
            ))}
          </section>
          <section>
            <div className="subh">lights</div>
            <dl className="kv">{LIGHTS.map(([k, v]) => <React.Fragment key={k}><dt><span className={`led ${k}`}/></dt><dd>{v}</dd></React.Fragment>)}</dl>
            <div className="subh">lines</div>
            <dl className="kv">{LINES.map(([cls, v]) => <React.Fragment key={cls}><dt><svg width="26" height="8" aria-hidden="true"><path className={`k-edge ${cls}`} d="M1,4 H25"/></svg></dt><dd>{v}</dd></React.Fragment>)}</dl>
            <div className="subh">shacl lens badge</div>
            <p className="dim">A class the chosen shapes target carries its constraints per layer: <b>C</b> cardinality · <b>T</b> value type · <b>R</b> range &amp; string · <b>L</b> enumerations &amp; logic · <b>P</b> property pairs &amp; SPARQL. A node targeted by name carries one too. The pill's “N on the stage” walks what it marks; on the catalog, the graphs it applies to are ringed.</p>
          </section>
        </div>
      </div>
    </div>
  );
}
