// One collection as a model (Records spec §9): the types it defines, A–Z with a one-line definition;
// its fields and links with the types they are used on and what they hold or lead to; the types
// its rules are for. Built from the answers of collectionReads (sparql.js); a read not answered is
// simply left out.
import { XSD, NAMES, DEFINITIONS, VALUE_RANGES, OBJECT_PROPERTY, DATATYPE_PROPERTY, SCAFFOLDING, ANY_RECORD } from "./terms.js";

const DEFINITION_MAX = 160;

/** A term written with a scheme; the engine gives a nested detail (a blank node) a bare id. */
export const isIdentifier = (term) => /^[A-Za-z][A-Za-z0-9+.-]*:/.test(String(term ?? ""));
// The rule the home counts types by (sparql.js): named, and not the vocabulary scaffolding.
const ownType = (iri) => isIdentifier(iri) && !SCAFFOLDING.includes(iri);
const aType = (iri) => isIdentifier(iri) && !ANY_RECORD.includes(iri);
const english = (lang) => !lang || lang === "en" || lang.startsWith("en-");
const list = (rows) => (Array.isArray(rows) ? rows : []);

/** The end of an identifier: after its last #, / or :. */
export const endOf = (iri) => {
  const s = String(iri);
  return s.slice(Math.max(s.lastIndexOf("#"), s.lastIndexOf("/"), s.lastIndexOf(":")) + 1) || s;
};

/** A one-word name written in CamelCase, as words: "InstantaneousEvent" → "Instantaneous event". */
export function nameWords(name) {
  const s = String(name ?? "");
  if (/[\s_\d]/.test(s) || !/[a-z][A-Z]|[A-Z][A-Z][a-z]/.test(s)) return s;
  const words = s.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(" ");
  return words.map((w, i) => (i === 0 || /^[A-Z]{2,}$/.test(w) ? w : w.toLowerCase())).join(" ");
}

/** The first sentence of a text, on one line, at most 160 characters. */
export function firstSentence(text) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  const end = s.search(/[.!?](?=\s+[A-Z]|$)/);
  const one = end >= 0 ? s.slice(0, end + 1) : s;
  return one.length > DEFINITION_MAX ? `${one.slice(0, DEFINITION_MAX - 1).trimEnd()}…` : one;
}

// The words said about each term, by predicate, in row order.
function wordsBy(rows) {
  const out = new Map();
  for (const r of list(rows)) {
    if (!r?.s || r.t == null) continue;
    if (!out.has(r.s)) out.set(r.s, []);
    out.get(r.s).push(r);
  }
  return out;
}

// English or untagged first, in the order of `preds`; then any language.
function pick(said, preds) {
  const these = (said || []).filter((w) => preds.includes(w.p));
  const ranked = (ws) => preds.map((p) => ws.find((w) => w.p === p)).find(Boolean);
  return ranked(these.filter((w) => english(w.lang))) ?? ranked(these) ?? null;
}

const named = (iri, said) => {
  const name = pick(said, NAMES);
  const definition = pick((said || []).filter((w) => english(w.lang)), DEFINITIONS);
  return { iri, name: nameWords(name ? String(name.t).trim() : endOf(iri)), definition: definition ? firstSentence(definition.t) : "" };
};

/** Each term's name, one-line definition and whole definition, from a words read's rows. */
export function namedFrom(rows) {
  return new Map([...wordsBy(rows)].map(([iri, said]) => {
    const full = pick(said.filter((w) => english(w.lang)), DEFINITIONS);
    return [iri, { ...named(iri, said), full: full ? String(full.t).replace(/\s+/g, " ").trim() : "" }];
  }));
}

const byName = (a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.iri.localeCompare(b.iri);
const isValueRange = (r) => r.startsWith(XSD) || VALUE_RANGES.includes(r);

/** `answers` holds each read's rows by key (types, props, domains, unionDomains, ranges, words, ruleTypes, ruleTypesImplicit). */
export function collectionModel(answers = {}) {
  const words = wordsBy(answers.words);
  const typeIris = [...new Set(list(answers.types).map((r) => r.c).filter(ownType))];
  const types = typeIris.map((iri) => named(iri, words.get(iri))).sort(byName);

  // A field typed both the plain way and an OWL way is one field, of the OWL kind.
  const kinds = new Map();
  for (const r of list(answers.props)) {
    if (!isIdentifier(r.p)) continue;
    if (!kinds.has(r.p)) kinds.set(r.p, new Set());
    kinds.get(r.p).add(r.k);
  }
  const usedOn = new Map();
  const use = (p, t) => {
    if (!aType(t)) return;
    if (!usedOn.has(p)) usedOn.set(p, []);
    if (!usedOn.get(p).includes(t)) usedOn.get(p).push(t);
  };
  for (const r of list(answers.domains)) use(r.p, r.d);
  for (const r of list(answers.unionDomains)) use(r.p, r.m);
  const ranges = new Map();
  // The first named range; one that is any record at all says no more than none.
  for (const r of list(answers.ranges)) if (isIdentifier(r.r) && !ranges.has(r.p)) ranges.set(r.p, aType(r.r) ? r.r : null);

  const fields = [...kinds].map(([iri, ks]) => {
    const range = ranges.get(iri) ?? null;
    const kind = ks.has(OBJECT_PROPERTY) ? "link"
      : ks.has(DATATYPE_PROPERTY) ? "field"
      : range && !isValueRange(range) ? "link" : "field";
    return { ...named(iri, words.get(iri)), kind, usedOn: usedOn.get(iri) ?? [], range };
  }).sort(byName);

  const ruleTypes = [...new Set([...list(answers.ruleTypes), ...list(answers.ruleTypesImplicit)].map((r) => r.c).filter(isIdentifier))];
  return { types, fields, ruleTypes };
}

/** The terms whose words the page asks for: its types and fields, at most `max`. */
export const wordSubjects = (answers, max = 400) => [...new Set([...list(answers.types).map((r) => r.c).filter(ownType), ...list(answers.props).map((r) => r.p).filter(isIdentifier)])].slice(0, max);

/**
 * One sentence for the reads among `keys` that failed, or null when each was answered (or has
 * not landed yet). A read that failed is said as not read: its empty answer never stands for
 * "there are none".
 */
export function notReadOf(timings, keys) {
  const missed = (timings || []).filter((t) => t?.error && keys.includes(t.key));
  return missed.length ? `Not read: ${missed.map((t) => `${t.what} (${t.error})`).join("; ")}.` : null;
}

/** A collection is said to define nothing only when its type and field reads were answered. */
export const definesNothing = ({ landed, model, timings }) =>
  !!landed && !model.types.length && !model.fields.length && !notReadOf(timings, ["types", "props"]);
