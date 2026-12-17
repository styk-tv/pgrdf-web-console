// Predicate flags: which links of a term are drawn. Each predicate is shown (its terms drawn),
// folded (one box with its count), hidden (left out), or — for rdf:type out of the term — a tag
// on the term's own box. A preset decides the default; the user's choices override it, per
// graph, kept in this browser.

import { abbreviate } from "../lib/lib.js";

/** The predicates (`{p}`) whose name, short or full, holds `text`, any case. */
export function narrowPreds(preds, text) {
  const t = text.trim().toLowerCase();
  if (!t) return preds;
  return preds.filter((p) => p.p.toLowerCase().includes(t) || abbreviate(p.p).toLowerCase().includes(t));
}

export const NS = {
  rdf: "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
  rdfs: "http://www.w3.org/2000/01/rdf-schema#",
  owl: "http://www.w3.org/2002/07/owl#",
  sh: "http://www.w3.org/ns/shacl#",
  xsd: "http://www.w3.org/2001/XMLSchema#",
  skos: "http://www.w3.org/2004/02/skos/core#",
};
export const RDF_TYPE = `${NS.rdf}type`;
export const OWL_THING = `${NS.owl}Thing`;
// Names people read: always drawn in the data preset.
const NAMES = new Set([`${NS.rdfs}label`, `${NS.rdfs}comment`, `${NS.skos}prefLabel`, `${NS.skos}altLabel`, `${NS.skos}definition`]);

export const PRESETS = {
  data: { label: "data", title: "the data first: rdf:type as a tag, W3C vocabulary folded to a count, names and labels drawn, owl:Thing left out" },
  schema: { label: "schema", title: "the vocabulary: RDF, RDFS and OWL links drawn, everything else folded" },
  everything: { label: "all", title: "every link drawn" },
};
export const STATES = ["show", "fold", "hide"];
export const nextState = (s) => STATES[(STATES.indexOf(s) + 1) % STATES.length];

// The W3C vocabulary a predicate belongs to, if any.
export function vocabOf(p) {
  for (const [k, ns] of Object.entries(NS)) if (typeof p === "string" && p.startsWith(ns)) return k;
  return null;
}

// What the preset alone does with a predicate, in a direction ("out" of the term or "in").
export function presetState(p, dir, preset = "data") {
  if (preset === "everything") return "show";
  const v = vocabOf(p);
  if (preset === "schema") return v === "rdf" || v === "rdfs" || v === "owl" ? "show" : "fold";
  if (p === RDF_TYPE && dir === "out") return "tag";
  if (NAMES.has(p)) return "show";
  return v ? "fold" : "show";
}

// The state used: the user's override, else the preset's. A "tag" overridden to show is drawn.
export function stateOf(p, dir, flags) {
  const o = flags?.overrides?.[p];
  if (o && STATES.includes(o)) return o;
  return presetState(p, dir, flags?.preset);
}

// The function the models take: (p, dir) → state, plus whether owl:Thing is left out.
export function flagger(flags) {
  const f = (p, dir) => stateOf(p, dir, flags);
  f.dropThing = (flags?.preset ?? "data") === "data";
  f.sig = `${flags?.preset ?? "data"}|${Object.entries(flags?.overrides || {}).sort().map(([k, v]) => `${k}=${v}`).join(",")}`;
  return f;
}

// Kept per graph: { preset, overrides: { predicate: state } }, at most MAX_GRAPHS graphs.
export const FLAGS_KEY = "pgrdf.graph.flags";
const MAX_GRAPHS = 60;
export const DEFAULT_FLAGS = { preset: "data", overrides: {} };

export function cleanFlags(raw) {
  const preset = raw && raw.preset in PRESETS ? raw.preset : "data";
  const overrides = {};
  if (raw?.overrides && typeof raw.overrides === "object") {
    for (const [k, v] of Object.entries(raw.overrides)) if (typeof k === "string" && STATES.includes(v)) overrides[k] = v;
  }
  return { preset, overrides };
}

export function readFlags(graph, store = globalThis.localStorage) {
  try {
    const all = JSON.parse(store?.getItem(FLAGS_KEY) || "{}");
    return cleanFlags(all?.[graph]?.f);
  } catch { return { ...DEFAULT_FLAGS, overrides: {} }; }
}

export function writeFlags(graph, flags, store = globalThis.localStorage, now = Date.now()) {
  try {
    let all = {};
    try { all = JSON.parse(store?.getItem(FLAGS_KEY) || "{}") || {}; } catch { all = {}; }
    all[graph] = { f: cleanFlags(flags), at: now };
    const keep = Object.entries(all).filter(([, v]) => v && typeof v === "object").sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, MAX_GRAPHS);
    store?.setItem(FLAGS_KEY, JSON.stringify(Object.fromEntries(keep)));
  } catch { /* private mode or full */ }
}
