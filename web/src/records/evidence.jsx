import React from "react";

/** The folded "How this was read": each read's question, its time and its answer's size. */
export function Evidence({ title, reads, timings }) {
  return (
    <details className="r-evidence">
      <summary>{title}</summary>
      <ol>
        {reads.map((r) => {
          const t = timings.find((x) => x.key === r.key);
          return (
            <li key={r.key}>
              <div>{r.what} — {t ? (t.error ? `not read: ${t.error}` : `${(t.ms / 1000).toFixed(2)} s · ${t.rows.length} rows`) : "reading…"}</div>
              <pre>{r.query}</pre>
            </li>
          );
        })}
      </ol>
    </details>
  );
}
