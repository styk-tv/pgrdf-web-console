// What a record of one type holds (Records spec §9.2), from four sources, each named: a rule (the
// shapes aimed at the type), the vocabulary (the fields declared on the type or on a kind it is),
// the records themselves (the field profile the console counts once per content), and the fields
// any record may use (declared on no type at all). Where the sources disagree, the row says so.
import { RDF, RDFS, XSD, VALUE_RANGES, OBJECT_PROPERTY, OWL, ANY_RECORD, RULE_LINK_TYPE } from "./terms.js";
import { isIdentifier, endOf, nameWords } from "./collection.js";
import { valueType as valueTypeOf, linkTo, plural } from "../lib/meaning.js";

const FUNCTIONAL = `${OWL}FunctionalProperty`;
/** Never a field: a record's types, the kinds a type is, and the vocabulary's top and bottom fields. */
const NOT_FIELDS = new Set([`${RDF}type`, `${RDFS}subClassOf`, ...["top", "bottom"].flatMap((e) => [`${OWL}${e}ObjectProperty`, `${OWL}${e}DataProperty`])]);
const list = (v) => (Array.isArray(v) ? v : []);
const isValueRange = (r) => r.startsWith(XSD) || VALUE_RANGES.includes(r);
const n = (v) => Number(v).toLocaleString("en");

/** The type and every kind it is, by the kind-of pairs `[{c, d}]`; unnamed kinds are left out, a loop ends. */
export function ancestorsOf(type, edges) {
  const seen = new Set([type]);
  const todo = [type];
  while (todo.length) {
    const c = todo.pop();
    for (const e of list(edges)) {
      if (e?.c !== c || !isIdentifier(e.d) || seen.has(e.d)) continue;
      seen.add(e.d);
      todo.push(e.d);
    }
  }
  return seen;
}

/** A vocabulary entry from one declarer's answers (typeReads().perDeclarer): union domains join the domains. */
export function vocabFrom(collection, name, answers = {}) {
  const kinds = new Map();
  for (const r of list(answers.kinds)) {
    if (!isIdentifier(r.p)) continue;
    if (!kinds.has(r.p)) kinds.set(r.p, new Set());
    kinds.get(r.p).add(r.k);
  }
  const ranges = new Map();
  // A range that is an unnamed list of types (one of several) is a range all the same.
  const unnamedRanges = new Set();
  for (const r of list(answers.ranges)) {
    if (isIdentifier(r.r)) { if (!ranges.has(r.p)) ranges.set(r.p, r.r); } else if (r.r) unnamedRanges.add(r.p);
  }
  const domains = [...list(answers.domains).map((r) => ({ p: r.p, d: r.d })), ...list(answers.unionDomains).map((r) => ({ p: r.p, d: r.m, union: true }))];
  return { collection, name, edges: list(answers.edges).map((r) => ({ c: r.c, d: r.d })), domains, kinds, ranges, unnamedRanges, noDomain: list(answers.noDomain).map((r) => r.p).filter(isIdentifier), children: list(answers.children).map((r) => r.c).filter(isIdentifier) };
}

const nameOf = (names, iri) => names?.get?.(iri) || nameWords(endOf(iri));

function valueFromRange(range, kinds, names) {
  if (range && ANY_RECORD.includes(range)) return { name: linkTo("any"), hint: "", link: null };
  if (range && isIdentifier(range)) {
    if (isValueRange(range)) return { ...valueTypeOf(range), link: null };
    return { name: linkTo(nameOf(names, range)), hint: "", link: range };
  }
  if (kinds?.has(OBJECT_PROPERTY)) return { name: linkTo("any"), hint: "", link: null };
  return null;
}

function howMany(min, max, functional) {
  if (min != null && max != null) return min === max ? (min === 1 ? "exactly one" : `exactly ${min}`) : `${min} to ${max}`;
  if (min != null) return min === 1 ? "at least one" : `at least ${min}`;
  if (max != null) return max === 1 ? "at most one" : `at most ${max}`;
  return functional ? "at most one" : "any number";
}

function filledIn(profile, iri) {
  if (!profile) return null;
  if (profile.error) return `not counted: ${profile.error}`;
  const total = Number(profile.records) || 0;
  if (!total) return "";
  const f = list(profile.fields).find((x) => x.property === iri);
  if (!f) return profile.complete === false ? "not among the most used" : `in 0 of ${plural(total, "record")}`;
  return `in ${n(f.records)} of ${plural(total, "record")}${Number(f.values) > Number(f.records) ? ` · ${n(f.values)} values` : ""}`;
}

const had = (profile, iri) => {
  if (!profile || profile.error) return null;
  const f = list(profile.fields).find((x) => x.property === iri);
  if (f) return Number(f.records);
  return profile.complete === false ? null : 0;
};

/**
 * The rows of a type's fields. `rules`: `[{collection, property: {predicate, constraints}}]`;
 * `vocab`: vocabFrom entries; `profile`: `{records, complete, fields}`, `{error}` or null (not read
 * yet); `names`: a Map from identifier to its name, when the words have been read.
 */
export function typeFields({ type, rules = [], vocab = [], profile = null, names = null } = {}) {
  const rows = new Map();
  const anyMay = new Map();
  const row = (iri) => {
    if (!rows.has(iri)) rows.set(iri, { iri, name: nameOf(names, iri), ruled: [], vocab: [], counted: false });
    return rows.get(iri);
  };

  for (const r of list(rules)) {
    const p = r?.property?.predicate;
    if (!isIdentifier(p) || NOT_FIELDS.has(p)) continue;
    row(p).ruled.push(r);
  }

  for (const v of list(vocab)) {
    const ancestors = ancestorsOf(type, v.edges);
    for (const { p, d, union } of list(v.domains)) {
      if (!isIdentifier(p) || NOT_FIELDS.has(p)) continue;
      if (ANY_RECORD.includes(d)) { anyMay.set(p, { iri: p, v }); continue; }
      if (!ancestors.has(d)) continue;
      const says = d === type ? (union ? "used on this type and others" : "used on this type") : `from ${nameOf(names, d)}`;
      const at = row(p);
      if (!at.vocab.some((x) => x.v === v)) at.vocab.push({ v, says });
    }
    for (const p of list(v.noDomain)) if (isIdentifier(p) && !NOT_FIELDS.has(p) && !anyMay.has(p)) anyMay.set(p, { iri: p, v });
  }

  if (profile && !profile.error) {
    for (const f of list(profile.fields)) {
      if (!isIdentifier(f.property) || NOT_FIELDS.has(f.property) || !(Number(f.records) > 0)) continue;
      row(f.property).counted = true;
    }
  }

  const total = profile && !profile.error ? Number(profile.records) || 0 : 0;
  const out = [...rows.values()].map((at) => {
    const cons = at.ruled.flatMap((r) => list(r.property.constraints));
    const nums = (c) => cons.filter((x) => x.component === c && Number.isFinite(Number(x.value))).map((x) => Number(x.value));
    const mins = nums("minCount");
    const maxes = nums("maxCount");
    const min = mins.length ? Math.max(...mins) : null;
    const max = maxes.length ? Math.min(...maxes) : null;
    const pick = cons.find((x) => x.component === "in");
    const functional = at.vocab.some(({ v }) => v.kinds?.get(at.iri)?.has(FUNCTIONAL));

    const cls = cons.find((x) => x.component === RULE_LINK_TYPE && isIdentifier(x.value));
    const dt = cons.find((x) => x.component === "datatype" && isIdentifier(x.value));
    let valueType = cls ? { name: linkTo(nameOf(names, cls.value)), hint: "", link: cls.value }
      : dt ? { ...valueTypeOf(dt.value), link: null } : null;
    for (const { v } of at.vocab) valueType ??= valueFromRange(v.ranges?.get(at.iri), v.kinds?.get(at.iri), names);
    const free = anyMay.get(at.iri);
    if (!valueType && free) valueType = valueFromRange(free.v.ranges?.get(at.iri), free.v.kinds?.get(at.iri), names);

    const from = [];
    if (at.ruled.length) from.push("a rule");
    if (at.vocab.length) from.push("the vocabulary");
    if (at.counted) from.push("the records");

    const sources = [
      ...at.ruled.map((r) => ({ collection: r.collection, says: list(r.property.constraints).map((c) => `${c.component} ${c.text ?? c.value}`).join(" · ") || "a rule" })),
      ...at.vocab.map(({ v, says }) => ({ collection: v.name, says })),
      ...(free && !at.vocab.length ? [{ collection: free.v.name, says: "any record may use it" }] : []),
    ];

    const disagree = [];
    const has = had(profile, at.iri);
    if (min >= 1 && total > 0 && Number.isFinite(has) && has < total) disagree.push(`the rules require it; ${n(has)} of ${plural(total, "record")} have it`);
    const ranged = at.vocab.filter(({ v }) => v.ranges?.get(at.iri));
    const bare = at.vocab.filter(({ v }) => !v.ranges?.get(at.iri) && !v.unnamedRanges?.has(at.iri));
    if (ranged.length && bare.length) disagree.push(`${ranged.map(({ v }) => v.name).join(" and ")} ${ranged.length === 1 ? "gives" : "give"} it a range; ${bare.map(({ v }) => v.name).join(" and ")} ${bare.length === 1 ? "does" : "do"} not`);
    const said = [...new Set(ranged.map(({ v }) => v.ranges.get(at.iri)))];
    if (said.length > 1) disagree.push(ranged.map(({ v }) => `${v.name} says ${valueFromRange(v.ranges.get(at.iri), null, names)?.name}`).join("; "));

    return {
      iri: at.iri, name: at.name, valueType,
      howMany: howMany(min, max, functional),
      rule: [min != null && min >= 1 ? "required" : "", pick ? `pick list (${list(pick.value).length})` : ""].filter(Boolean).join(" · "),
      from, filled: filledIn(profile, at.iri), sources, disagree,
    };
  });

  // The rules' fields first, in their order; then the fields the records use, most used first; then
  // the rest of the vocabulary, the type's own before its kinds', A–Z.
  const used = (r) => had(profile, r.iri) ?? 0;
  const rank = (r) => (r.from[0] === "a rule" ? 0 : used(r) > 0 ? 1 : r.sources[0]?.says.startsWith("from ") ? 3 : 2);
  const order = new Map(out.map((r, i) => [r.iri, i]));
  out.sort((a, b) => rank(a) - rank(b)
    || (rank(a) === 0 ? order.get(a.iri) - order.get(b.iri) : rank(a) === 1 ? used(b) - used(a) : 0)
    || a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
  for (const r of out) r.unused = total > 0 && had(profile, r.iri) === 0;

  const free = [...anyMay.values()].filter(({ iri }) => !rows.has(iri)).map(({ iri, v }) => ({
    iri, name: nameOf(names, iri), valueType: valueFromRange(v.ranges?.get(iri), v.kinds?.get(iri), names), collection: v.name,
  })).sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));

  const notes = [];
  if (profile && !profile.error && profile.complete === false) notes.push("only the most used fields were counted");
  return { rows: out, anyMay: free, notes };
}

/** Each collection's name, the end of its identifier added where two share a name. */
export function distinctNames(iris, names) {
  const base = (g) => names?.get?.(g) ?? endOf(g);
  const seen = new Map();
  for (const g of iris) seen.set(base(g), (seen.get(base(g)) ?? 0) + 1);
  const tail = (g) => { const e = endOf(g); return e.length > 13 ? `${e.slice(0, 12)}…` : e; };
  return new Map(iris.map((g) => [g, seen.get(base(g)) > 1 ? `${base(g)} (${tail(g)})` : base(g)]));
}

/**
 * What the type page says when it can list no field. A read that was not answered (`unread`, a
 * sentence) or records that were not counted (`profile.error`) are said as such: they never
 * become "nothing says" or "no record using one".
 */
export function holdsNote({ anyMay, profile, unread }) {
  if (unread) return `${unread} What a record of this type holds cannot be said until it is.`;
  const counted = profile && !profile.error;
  if (anyMay?.length) return "No field is declared on it or on a kind it is: its records may use the fields any record may use, below.";
  if (!counted) return `No rule or field is declared on it. Its records were not counted (${profile?.error ?? "not yet"}), so the fields they use are not known.`;
  return "Nothing says what it holds: no rule, no field declared on it, no record using one.";
}
