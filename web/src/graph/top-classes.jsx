import React, { useEffect, useState } from "react";
import * as API from "../lib/api.js";
import * as LIB from "../lib/lib.js";
import { heldClasses } from "./drill.js";

// A graph's biggest classes, in its catalog card, when the console already holds its summary.
// It reads only what the server holds (a glance never computes a summary), a moment after the
// selection settles, so walking the catalog with the arrows asks for nothing on the way.
const SETTLE_MS = 250;
// Above this many triples, reading the classes is said to take a while.
const BIG = 5_000_000;

export function TopClasses({ iri, asserted = 0, onClass }) {
  const [held, setHeld] = useState(null);
  const [reading, setReading] = useState({ busy: false, error: null });
  // Reads (and the server keeps) the class summary now: the same read the schema level makes.
  const readNow = async () => {
    setReading({ busy: true, error: null });
    const o = await API.shape(iri, "classes");
    if (o?.outcome !== "result") { setReading({ busy: false, error: LIB.outcomeLine(o) }); return; }
    setReading({ busy: false, error: null });
    setHeld(heldClasses({ state: "cached", classes: { rows: o.data.rows, computed_at: o.data.computed_at || new Date().toISOString() } }));
  };
  useEffect(() => {
    setHeld(null);
    const ac = new AbortController();
    const t = setTimeout(async () => {
      const o = await API.glance(iri, ac.signal);
      if (!ac.signal.aborted && o) setHeld(o.outcome === "result" ? heldClasses(o.data?.shape) : null);
    }, SETTLE_MS);
    return () => { clearTimeout(t); ac.abort(); };
  }, [iri]);
  if (!held) return null;
  if (!held.rows.length) {
    return (
      <div className="links k-bigcls">
        {held.state === "computing" ? <div className="dim">its summary is being computed now</div> : held.at && (held.state === "cached" || held.state === "stale") ? (
          <div className="dim">classes: none — no typed instances in this graph</div>
        ) : (
          <div className="dim">
            classes: not summarized yet ·{" "}
            <button className="lnk" disabled={reading.busy} onClick={() => void readNow()}
              title={`read this graph's classes now (the server keeps them)${asserted > BIG ? `\n⚠ ${LIB.compactCount(asserted)} triples: this may take a while` : ""}`}>
              {reading.busy ? "reading…" : asserted > BIG ? "read them (a big graph)" : "read them"}
            </button>
          </div>
        )}
        {reading.error && <div className="badc">{reading.error}</div>}
      </div>
    );
  }
  return (
    <div className="links k-bigcls">
      <div className="dim" title={held.at ? `summary computed ${held.at}` : ""}>
        biggest classes{held.state === "stale" ? <span className="warnc"> · from before the last change</span>
          : held.state === "computing" ? <span className="warnc" title="the server is computing this graph's summary now: these may be from before its last change"> · being read again</span> : null}
      </div>
      {held.rows.map((c) => (
        <div key={c.iri}>
          <button className="lnk" title={`${c.iri}\nits instances`} onClick={() => onClass(c.iri, c.n)}>{LIB.shortenMiddle(c.name, 36)}</button>
          <span className="dim"> {LIB.compactCount(c.n)}</span>
        </div>
      ))}
      {held.more > 0 && <div className="dim">+{held.more} more on its map</div>}
    </div>
  );
}
