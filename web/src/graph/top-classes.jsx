import React, { useEffect, useState } from "react";
import * as API from "../lib/api.js";
import * as LIB from "../lib/lib.js";
import { heldClasses } from "./drill.js";

// A graph's biggest classes, in its catalog card, when the console already holds its summary.
// It reads only what the server holds (a glance never computes a summary), a moment after the
// selection settles, so walking the catalog with the arrows asks for nothing on the way.
const SETTLE_MS = 250;

export function TopClasses({ iri, onClass }) {
  const [held, setHeld] = useState(null);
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
        <div className="dim">{held.state === "computing" ? "its summary is being computed now" : "classes: not summarized yet · explore reads them"}</div>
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
