// Where am I: one quiet line under the trail that says what this level holds, counted from
// the drawing itself (no query). Empty while the level is being read; the box says so.
import { abbreviate, compactCount } from "../lib/lib.js";

const plural = (n, one, many = `${one}s`) => `${compactCount(n)} ${n === 1 ? one : many}`;
const count = (nodes, ...roles) => nodes.filter((n) => roles.includes(n.role)).length;

/** The line as its parts; a part `{ text, flags: true }` names hidden predicates (a way to the predicates panel). */
export function whereParts(level, model, view = "map") {
  if (!level || !model?.nodes?.length) return [];
  const nodes = model.nodes;
  const centre = nodes.find((n) => n.id === "c");
  if (centre?.state === "reading") return [];
  const parts = [];
  if (level.kind === "schema") {
    const classes = count(nodes, "class");
    if (view === "map" && model.left != null) {
      const links = model.edges.filter((e) => e.kind !== "inst" && e.from.startsWith("class:") && e.to.startsWith("class:")).length;
      parts.push("class map", plural(classes, "class", "classes"), plural(links, "link"));
      if (model.left > 0) parts.push(`${compactCount(model.left)} more not drawn`);
      // Links between classes the flags leave off, in the flags' own words (folded, hidden).
      const off = model.folded;
      if (off?.preds.length) {
        const fold = off.folded ?? off.preds.length, hide = off.hidden ?? 0;
        const words = [fold && `${plural(fold, "predicate")} folded`, hide && (fold ? `${compactCount(hide)} hidden` : `${plural(hide, "predicate")} hidden`)].filter(Boolean).join(", ");
        parts.push({ text: `${words}${off.preds.length === 1 ? ` (${abbreviate(off.preds[0])})` : ""}`, flags: true });
      }
    } else {
      const cut = (key) => nodes.find((n) => n.id === `h:${key}`)?.cut;
      const preds = count(nodes, "pred");
      parts.push("two lists",
        // The list's classes are the ones in use (as rdf:type); the map also draws declared ones.
        cut("classes") ? `the ${compactCount(classes)} biggest classes in use` : plural(classes, "class in use", "classes in use"),
        cut("predicates") ? `the ${compactCount(preds)} biggest predicates` : plural(preds, "predicate"));
    }
    const beside = count(nodes, "iri", "blank");
    if (beside) parts.push(`${plural(beside, "instance")} beside`);
  } else if (level.kind === "class") {
    const drawn = count(nodes, "iri", "blank");
    const total = model.count ?? level.count;
    parts.push("class", total === 0 || (!drawn && total == null) ? "no instances" : total != null ? `${compactCount(drawn)} of ${plural(total, "instance")}` : plural(drawn, "instance"));
  } else if (level.kind === "iri") {
    const sum = (dir) => nodes.filter((n) => n.role === "pred" && n.id.startsWith(`h:${dir}:`)).reduce((a, n) => a + (n.total ?? n.count ?? 0), 0);
    // rdf:type drawn as tags on the term's own box are links out too.
    const tags = nodes.find((n) => n.id === "c")?.tags?.length || 0;
    const out = sum("out") + tags;
    const inn = sum("in");
    parts.push("term", !out && !inn && !model.hidden?.links ? "no links" : `${plural(out, "link")} out, ${compactCount(inn)} in`);
    const preds = count(nodes, "pred") + (tags ? 1 : 0);
    if (preds) parts.push(plural(preds, "predicate"));
    const opened = nodes.filter((n) => n.expanded).length;
    if (opened) parts.push(`${compactCount(opened)} opened`);
    // Hidden predicates are left out of the counts above; their links are said here, so the sums add up.
    if (model.hidden?.preds) parts.push({ text: `${plural(model.hidden.preds, "predicate")} hidden${model.hidden.links ? ` (${plural(model.hidden.links, "link")})` : ""}`, flags: true });
  } else if (level.kind === "rows") {
    parts.push("query rows", plural(nodes.length, "term"), plural(model.edges.length, "link"));
    if (model.dropped) parts.push(`${compactCount(model.dropped)} rows not drawn`);
  } else if (level.kind === "diff") {
    if (model.same) parts.push("A ↔ B", "the same triples");
    else {
      const p = count(nodes, "dpred");
      const c = count(nodes, "dclass");
      const what = [p && plural(p, "predicate"), c && plural(c, "class", "classes")].filter(Boolean);
      parts.push("A ↔ B", `${what.join(" and ") || "the counts"} ${p + c === 1 ? "differs" : "differ"}`);
      if (count(nodes, "dblank")) parts.push("blank-node structures differ");
      if (model.left > 0) parts.push(`${compactCount(model.left)} more not drawn`);
    }
  }
  return parts;
}

/**
 * A level inside a graph that holds inferred triples says so: its counts and links include them,
 * and pgRDF 0.6.44's SPARQL cannot tell an inferred triple from a stored one (the flag lives on
 * the row, with no surface), so the console cannot mark which.
 */
export function inferredNote(level, row) {
  if (!level || !row || !(row.inferred > 0) || !["schema", "class", "iri"].includes(level.kind)) return null;
  const all = (row.asserted || 0) + row.inferred;
  const share = all ? Math.round((row.inferred / all) * 100) : 0;
  const stale = row.materialization === "stale";
  return {
    text: `incl. ${compactCount(row.inferred)} inferred${stale ? " (stale)" : ""}`,
    title: `this graph holds ${row.inferred.toLocaleString("en")} inferred triples${share ? ` (${share}% of it)` : ""}, made by materialize${stale ? "; the data changed since, so they are out of date" : ""}.\nThe counts and links here include them: pgRDF 0.6.44 keeps the inferred flag on each row but SPARQL cannot read it, so the console cannot mark which links were inferred.`,
    stale,
  };
}

export const whereLine = (level, model, view = "map") => whereParts(level, model, view).map((p) => (typeof p === "string" ? p : p.text)).join(" · ");
