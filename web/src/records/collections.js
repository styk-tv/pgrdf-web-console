// The collections home as a model (Records spec §8): every collection's name, what it holds, its
// size, its state and its last check, in plain words. Built from /api/graphs, the stored verdicts
// and the home reads in sparql.js; a read not landed yet is simply left out, a refused one is
// named once.
import { sameName } from "../graph/imports.js";
import { namespaceOf, namespaceHubs, OPEN_UP_TO } from "../graph/model.js";
import { ago } from "../graph/relations.js";
import { plural } from "../lib/meaning.js";
import { trailOf } from "../shell/address.js";
import { HOME_READS } from "./sparql.js";

const english = (lang) => !lang || lang === "en" || lang.startsWith("en-");
export const tailOf = (iri) => {
  const ns = namespaceOf(iri);
  return ns !== iri && iri.length > ns.length ? iri.slice(ns.length) : iri;
};

/**
 * A collection's name: the title of its main ontology (the one named like the collection, else
 * its only one, else the first with words), English or untagged first; else its identifier's end.
 */
export function collectionName(iri, onts) {
  const byOnt = new Map();
  for (const r of onts || []) {
    if (!r?.o) continue;
    if (!byOnt.has(r.o)) byOnt.set(r.o, []);
    if (r.t) byOnt.get(r.o).push(r);
  }
  const all = [...byOnt.keys()].sort();
  const own = sameName(iri);
  const main = all.find((o) => sameName(o) === own) ?? (all.length === 1 ? all[0] : all.find((o) => byOnt.get(o).length));
  const said = main ? byOnt.get(main) : [];
  for (const via of ["title", "dc", "label"]) {
    const these = said.filter((w) => (w.via ?? "title") === via);
    const pick = these.find((w) => english(w.lang)) ?? these[0];
    if (pick) return { name: String(pick.t).trim(), from: via === "label" ? "label" : "title" };
  }
  return { name: identifierName(iri), from: "identifier" };
}

// The end of an identifier, with the part before it when the end alone is no name ("390", "c1").
function identifierName(iri) {
  const tail = tailOf(iri);
  if (tail.length > 3 && /[A-Za-z]{3}/.test(tail)) return tail;
  const parts = iri.slice(0, iri.length - tail.length).split(/[:/#]+/).filter(Boolean);
  const before = parts[parts.length - 1];
  return before && !/^(urn|https?)$/i.test(before) ? `${before} ${tail}` : tail;
}

// The vocabulary's own bookkeeping (its types, fields, rules) is not records.
const BOOKKEEPING = [
  "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
  "http://www.w3.org/2000/01/rdf-schema#",
  "http://www.w3.org/2002/07/owl#",
  "http://www.w3.org/ns/shacl#",
  "http://www.w3.org/2001/XMLSchema#",
];

/** The types a collection holds records of, biggest first, from its summary's rows. */
export const recordTypes = (rows) => (rows || [])
  .filter((r) => typeof r?.iri === "string" && !BOOKKEEPING.some((ns) => r.iri.startsWith(ns)))
  .map((r) => ({ iri: r.iri, n: Number(r.n) || 0 }))
  .sort((a, b) => b.n - a.n);

/** What a collection holds, as parts of one line. Nothing is claimed that was not read. */
export function holdsWords(c, summary) {
  const out = [];
  const vocabulary = [c.types ? plural(c.types, "type") : "", c.fields ? plural(c.fields, "field") : ""].filter(Boolean);
  if (vocabulary.length) out.push(`a vocabulary: ${vocabulary.join(", ")}`);
  if (c.rules) out.push(c.ruleTypes ? `rules for ${plural(c.ruleTypes, "type")}` : `rules (${c.rules}), aimed at named records`);
  const held = summary && (summary.state === "cached" || summary.state === "stale");
  const records = held ? recordTypes(summary.rows) : [];
  if (records.length) {
    const [top, ...more] = records;
    // A summary cut at its biggest types says no number for the rest: it was not counted.
    const others = summary.cut ? " and more types" : more.length ? ` and ${plural(more.length, "more type", "more types")}` : "";
    out.push(`records: ${top.n.toLocaleString("en")} ${tailOf(top.iri)}${others}${summary.state === "stale" ? " (counted before the last change)" : ""}`);
  }
  if (!out.length) out.push(!c.asserted ? "holds nothing yet" : held && !summary.cut ? "no records counted" : "records: not counted yet");
  return out;
}

/** The collection's state, in the words of what was done to it (spec §18a). */
export function stateWords(g) {
  if (g.locked) return "sealed";
  const derived = Number(g.inferred) || 0;
  if (derived && g.materialization === "current") return `loaded · ${plural(derived, "derived fact")}, still current`;
  if (derived && g.materialization === "stale") return `loaded · ${plural(derived, "derived fact")}, out of date: the data changed since`;
  return "loaded";
}

const DERIVED_THEN = { current: "derived facts current then", never: "derived facts not worked out then", stale: "derived facts out of date then" };

/** The last stored check, always with its scope; what the record does not keep is said so. */
export function lastCheckWords(v, nameOf, now = Date.now()) {
  if (!v) return "not checked yet";
  const met = v.conforms === true || v.state === "ok";
  const parts = [`last check: against ${nameOf(v.other_iri)}`];
  if (v.at) parts.push(ago(v.at, now));
  parts.push(met ? "met the rules" : `${v.results != null ? plural(v.results, "result") : "results"} to look at`);
  if (DERIVED_THEN[v.materialization]) parts.push(DERIVED_THEN[v.materialization]);
  parts.push("records checked: not recorded");
  return parts.join(" · ");
}

const counted = (rows) => new Map((Array.isArray(rows) ? rows : []).map((r) => [r.g, Number(r.n) || 0]));
// Rows of (collection, type) from several reads, as the number of distinct types per collection.
const distinct = (...reads) => {
  const by = new Map();
  for (const rows of reads) for (const r of Array.isArray(rows) ? rows : []) {
    if (!by.has(r.g)) by.set(r.g, new Set());
    by.get(r.g).add(r.c);
  }
  return new Map([...by].map(([g, set]) => [g, set.size]));
};

/**
 * One row per collection. `reads` holds each landed read by key (its rows, or { error }),
 * `verdicts` the stored check per collection, `summaries` the summaries read so far.
 */
/** Every collection's name ({ name, from }) from the home reads that name them. */
export function collectionNames(graphs, reads = {}) {
  const onts = new Map();
  const add = (rows, via) => {
    for (const r of Array.isArray(rows) ? rows : []) {
      if (!onts.has(r.g)) onts.set(r.g, []);
      onts.get(r.g).push({ o: r.o, t: r.t, lang: r.lang, via });
    }
  };
  add(reads.ontologies, "title");
  add(reads.titles, "title");
  add(reads.dcTitles, "dc");
  add(reads.labels, "label");
  return new Map((graphs || []).map((g) => [g.iri, collectionName(g.iri, onts.get(g.iri))]));
}

export function homeRows(graphs, reads = {}, verdicts = new Map(), summaries = new Map()) {
  const n = Object.fromEntries(["types", "datatypeFields", "linkFields", "plainFields", "fieldsTypedTwice", "rules"].map((k) => [k, counted(reads[k])]));
  n.ruleTypes = distinct(reads.ruleTypes, reads.ruleTypesImplicit);
  const missing = HOME_READS.filter((r) => reads[r.key]?.error).map((r) => `${r.what}: not read (${reads[r.key].error})`);
  const names = collectionNames(graphs, reads);
  const nameOf = (iri) => names.get(iri)?.name ?? tailOf(String(iri ?? ""));
  return graphs.map((g) => {
    const at = (k) => n[k].get(g.iri) || 0;
    const c = {
      asserted: Number(g.asserted) || 0,
      types: at("types"),
      // A field typed both the plain way and an OWL way is one field.
      fields: Math.max(0, at("datatypeFields") + at("linkFields") + at("plainFields") - at("fieldsTypedTwice")),
      rules: at("rules"),
      ruleTypes: at("ruleTypes"),
    };
    const { name, from } = names.get(g.iri);
    return {
      iri: g.iri, name, nameFrom: from, idTail: g.iri,
      holds: holdsWords(c, summaries.get(g.iri) || null),
      size: plural(c.asserted, "fact"),
      state: stateWords(g),
      check: lastCheckWords(verdicts.get(g.iri) || null, nameOf),
      missing,
    };
  });
}

/** Rows grouped by the catalog's namespaces; collections in none go last, as "others". */
export function homeGroups(rows) {
  const { parentOf } = namespaceHubs(rows.map((r) => r.iri));
  const by = new Map();
  for (const r of rows) {
    const ns = parentOf(r.iri);
    if (!by.has(ns)) by.set(ns, []);
    by.get(ns).push(r);
  }
  const byName = (a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" });
  return [...by.entries()]
    .map(([ns, list]) => ({ ns, label: ns ?? "others", rows: list.sort(byName), open: list.length <= OPEN_UP_TO }))
    .sort((a, b) => (a.ns === null) - (b.ns === null) || a.label.localeCompare(b.label));
}
/** The groups of the whole list, each keeping only the collections whose name or identifier holds the text. */
export function narrowGroups(groups, text) {
  const f = String(text || "").trim().toLowerCase();
  if (!f) return groups;
  return groups
    .map((g) => ({ ...g, rows: g.rows.filter((r) => r.name.toLowerCase().includes(f) || r.iri.toLowerCase().includes(f)) }))
    .filter((g) => g.rows.length);
}

/** The collection the address names: ?graph= first, then the trail's; never one not held. */
export function selectedFrom(search, graphIris) {
  const held = new Set(graphIris);
  const graph = new URLSearchParams(search).get("graph");
  if (graph && held.has(graph)) return graph;
  const trail = trailOf(search);
  const g = trail.find((e) => e.kind === "g")?.name ?? (trail[0]?.kind === "d" ? trail[0].name.split(" ")[0] : null);
  return g && held.has(g) ? g : null;
}
