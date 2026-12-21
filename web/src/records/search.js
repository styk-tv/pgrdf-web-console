// The search across every collection (Records spec §9): what is searched, the hits grouped by what
// they are, and the line that says what was searched. The reads are in sparql.js.
import { NAMES, DEFINITIONS, TYPE_KINDS } from "./terms.js";
import { isIdentifier, endOf, nameWords, firstSentence } from "./collection.js";
import { SEARCH_LIMIT } from "./sparql.js";
import { plural } from "../lib/meaning.js";

const english = (lang) => !lang || lang === "en" || lang.startsWith("en-");
const GROUPS = [["type", "types"], ["field", "fields and links"], ["other", "other words"]];

/** What is searched for: lower case, letters, digits, spaces and - _ . ' only, ' escaped; null under 3 characters. */
export function searchText(raw) {
  const s = String(raw ?? "").toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s\-_.']/gu, "").replace(/\s+/g, " ").trim();
  return [...s].length < 3 ? null : s.replace(/'/g, "\\'");
}

// The sentence of `text` that holds `needle`, else its first; on one line, at most 160 characters.
function sentenceWith(text, needle) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!needle) return firstSentence(s);
  const sentences = s.split(/(?<=[.!?])\s+(?=[A-Z])/);
  return firstSentence(sentences.find((x) => x.toLowerCase().includes(needle)) ?? s);
}

/**
 * The hits, each term once per collection, grouped: types, fields and links, other words. `words`
 * and `kinds` are the rows of searchReads; `names` names the collections; `needle` is what was
 * searched (unescaped), to show the sentence of a definition that holds it.
 */
export function searchGroups(words, kinds, names, needle = "") {
  const found = new Map();
  for (const r of Array.isArray(words) ? words : []) {
    if (!r?.g || !isIdentifier(r.s) || r.t == null) continue;
    const k = `${r.g} ${r.s}`;
    if (!found.has(k)) found.set(k, { iri: r.s, collection: r.g, rows: [] });
    found.get(k).rows.push(r);
  }
  const kindsOf = (g, s) => {
    const here = (kinds || []).filter((k) => k.s === s && k.g === g).map((k) => k.k);
    return here.length ? here : (kinds || []).filter((k) => k.s === s).map((k) => k.k);
  };
  const hits = [...found.values()].map(({ iri, collection, rows }) => {
    const said = (preds) => rows.filter((r) => preds.includes(r.p)).sort((a, b) => english(b.lang) - english(a.lang))[0];
    const name = said(NAMES);
    const definition = said(DEFINITIONS);
    const ks = kindsOf(collection, iri);
    return {
      exact: !!name && !!needle && String(name.t).trim().toLowerCase() === needle,
      iri, collection, collectionName: names?.get?.(collection) ?? endOf(collection),
      name: nameWords(name ? String(name.t).trim() : endOf(iri)),
      where: name ? "name" : "definition",
      text: name ? String(name.t).trim() : sentenceWith(definition?.t, needle),
      kind: ks.some((k) => TYPE_KINDS.includes(k)) ? "type" : ks.length ? "field" : "other",
    };
  });
  const order = (a, b) => b.exact - a.exact || (a.where === b.where ? 0 : a.where === "name" ? -1 : 1)
    || a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.collectionName.localeCompare(b.collectionName, "en");
  return GROUPS.map(([kind, label]) => ({ label, hits: hits.filter((h) => h.kind === kind).sort(order) })).filter((g) => g.hits.length);
}

/** "searched all 151 collections · 0.87 s · 12 shown (more may exist)"; "nothing found in all 151 collections · 0.56 s". */
export function searchFooter({ collections, ms, shown, rows }) {
  const s = `${(ms / 1000).toFixed(2)} s`;
  if (!shown) return `nothing found in all ${plural(collections, "collection")} · ${s}`;
  return `searched all ${plural(collections, "collection")} · ${s} · ${shown} shown${rows >= SEARCH_LIMIT ? " (more may exist)" : ""}`;
}

/** The answer only when it was read for this text: an earlier search's results are never shown or acted on. */
export const currentAnswer = (answer, text) => (answer && answer.for === text ? answer : null);

/** The hit ↵ opens: the first of the answer's first group, or null (no answer for this text yet, or none). */
export const firstHit = (answer) => answer?.groups?.[0]?.hits?.[0] ?? null;
