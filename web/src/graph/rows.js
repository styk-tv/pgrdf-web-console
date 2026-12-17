// The rows a query already returned, looked at another way: sorted by a column, or narrowed to
// the ones that mention some text. Nothing is asked of the database again.

import { abbreviate } from "../lib/lib.js";

const NUMERIC = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** Every non-empty value of column `j` reads as a number. */
export function numericColumn(rows, j) {
  let any = false;
  for (const r of rows) {
    const v = r[j];
    if (v == null || v === "") continue;
    if (!NUMERIC.test(String(v).trim())) return false;
    any = true;
  }
  return any;
}

/**
 * The rows narrowed to those where some cell holds `text` (any case; an IRI also matches by its
 * short form, so "rdf:type" finds the full name), then sorted by column `col` (`dir` 1 or -1;
 * `col` < 0 keeps the order the query gave). Each row comes with its place in the answer, `at`.
 */
export function viewRows(rows, { col = -1, dir = 1, text = "" } = {}) {
  const needle = text.trim().toLowerCase();
  let out = rows.map((r, at) => ({ r, at }));
  if (needle) {
    out = out.filter(({ r }) => r.some((v) => {
      if (v == null) return false;
      const s = String(v);
      return s.toLowerCase().includes(needle) || abbreviate(s).toLowerCase().includes(needle);
    }));
  }
  if (col >= 0) {
    const num = numericColumn(rows, col);
    const key = (v) => (v == null || v === "" ? null : num ? Number(v) : String(v));
    out.sort((a, b) => {
      const x = key(a.r[col]);
      const y = key(b.r[col]);
      // Empty cells go last whichever way the column is sorted.
      if (x === null || y === null) return x === y ? a.at - b.at : x === null ? 1 : -1;
      const c = num ? x - y : x.localeCompare(y, undefined, { numeric: true, sensitivity: "base" });
      return c ? c * dir : a.at - b.at;
    });
  }
  return out;
}
