import React, { useEffect, useState } from "react";
import * as API from "../lib/api.js";
import * as LIB from "../lib/lib.js";
import { ago } from "./relations.js";

// A graph's history, as the engine recorded it: every act on it, newest first, read only
// when asked for, a page at a time.
const PAGE = 8;

/** Who did it, as well as the record says: the declared agent, else the application, else the role. */
export function whoDid(a) {
  const d = a?.declared || {};
  return d.agent || d.application_name || d.harness || a?.verified?.acting_role || "";
}

/** One line on what an act did, from its detail. */
export function actLine(a) {
  const d = a?.detail || {};
  switch (a?.act) {
    case "validate":
      return d.conforms === true ? `conforms${d.mode ? ` · ${d.mode}` : ""}`
        : d.conforms === false ? `fails · ${d.results ?? "?"} result${d.results === 1 ? "" : "s"}${d.mode ? ` · ${d.mode}` : ""}`
        : "judged";
    case "materialize":
      return [d.profile, d.inferred_written != null ? `${LIB.compactCount(d.inferred_written)} inferred` : ""].filter(Boolean).join(" · ");
    case "carve": case "copy": case "move":
      return d.from != null ? `from graph ${d.from}` : "";
    default:
      return typeof d.note === "string" ? d.note : "";
  }
}

export function History({ iri }) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState({ acts: [], next: null, loading: false, error: null, done: false });
  const load = async (after) => {
    setPage((p) => ({ ...p, loading: true }));
    const o = await API.acts(iri, { max: PAGE, after });
    if (!o) return;
    if (o.outcome !== "result") { setPage((p) => ({ ...p, loading: false, error: LIB.outcomeLine(o) })); return; }
    setPage((p) => ({ acts: [...(after != null ? p.acts : []), ...(o.data.acts || [])], next: o.data.next, loading: false, error: null, done: o.data.next == null }));
  };
  useEffect(() => { if (open && !page.acts.length && !page.loading && !page.error && !page.done) void load(null); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!open) {
    return <div className="acts"><button className="btn" onClick={() => setOpen(true)} title="what the engine recorded on this graph, newest first">history</button></div>;
  }
  return (
    <div className="links k-history">
      <div className="dim">history · newest first <button className="lnk" onClick={() => setOpen(false)}>hide</button></div>
      {page.error && <div className="badc">{page.error}</div>}
      {!page.error && page.done && !page.acts.length && <div className="dim">No act recorded on this graph.</div>}
      {page.acts.map((a) => (
        <div key={a.act_id} title={`act ${a.act_id} · ${a.at}\n${whoDid(a) ? `by ${whoDid(a)}\n` : ""}${JSON.stringify(a.detail || {}, null, 1).slice(0, 600)}`}>
          <span className={a.act === "validate" ? (a.detail?.conforms === false ? "badc" : a.detail?.conforms ? "okc" : "") : "coolc"}>{a.act}</span>{" "}
          <span>{actLine(a)}</span>
          <span className="dim"> · {ago(a.at)}{whoDid(a) ? ` · ${whoDid(a)}` : ""}</span>
        </div>
      ))}
      {page.loading && <div className="dim">reading…</div>}
      {!page.loading && page.next != null && <button className="lnk" onClick={() => void load(page.next)}>older</button>}
    </div>
  );
}
