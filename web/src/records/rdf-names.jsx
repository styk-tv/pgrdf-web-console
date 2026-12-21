// "Show RDF names": for a reader who knows RDF, a quiet alias beside each Records word (a type ·
// owl:Class). Off by default; the choice is kept in this browser. This file is the one place in
// Records that may say the RDF words, so the jargon test leaves it out.
import React, { useSyncExternalStore } from "react";
import { abbreviate } from "../lib/lib.js";

export const RDF_NAME = {
  type: "owl:Class · rdfs:Class",
  field: "owl:DatatypeProperty",
  link: "owl:ObjectProperty",
  plainField: "rdf:Property",
  rule: "sh:property",
  vocabulary: "rdfs:domain",
  parent: "rdfs:subClassOf",
  definition: "rdfs:comment · skos:definition",
  name: "rdfs:label · skos:prefLabel",
  records: "rdf:type",
  anyRecordMay: "no rdfs:domain",
};

const KEY = "pgrdf.records.rdfnames";
const store = () => (typeof localStorage === "undefined" ? null : localStorage);
const listeners = new Set();

export function rdfNamesOn(storage = store()) {
  try { return storage?.getItem(KEY) === "1"; } catch { return false; }
}

export function setRdfNames(on, storage = store()) {
  try { storage?.setItem(KEY, on ? "1" : "0"); } catch { /* not kept: this page still follows it */ }
  for (const fn of listeners) fn();
}

const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
export const useRdfNames = () => useSyncExternalStore(subscribe, () => rdfNamesOn());

/** The RDF name of an identifier (`iri`) or of a word (`text`), shown only while the switch is on. */
export function RdfName({ iri, text }) {
  const on = useRdfNames();
  if (!on) return null;
  return <span className="r-rdf">· {text ?? abbreviate(iri)}</span>;
}

/** The top bar's switch. */
export function RdfNamesSwitch() {
  const on = useRdfNames();
  return (
    <button className={"r-switch" + (on ? " on" : "")} aria-pressed={on} onClick={() => setRdfNames(!on)}
      aria-label="RDF names" title="show the RDF name beside each word">RDF<span className="r-wide"> names</span></button>
  );
}
