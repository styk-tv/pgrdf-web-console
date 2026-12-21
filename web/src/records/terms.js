// The W3C identifiers Records reads by. Never shown to a reader, so the jargon test leaves this
// file out (test/jargon.test.ts).
export const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
export const RDFS = "http://www.w3.org/2000/01/rdf-schema#";
export const OWL = "http://www.w3.org/2002/07/owl#";
export const XSD = "http://www.w3.org/2001/XMLSchema#";
export const SKOS = "http://www.w3.org/2004/02/skos/core#";

/** Ranges that hold a value, not a link to a record. */
export const VALUE_RANGES = [`${RDFS}Literal`, `${RDF}langString`, `${RDF}PlainLiteral`];
export const NAMES = [`${SKOS}prefLabel`, `${RDFS}label`];
/** In this order: the standard ones, then PROV's own (it gives most of its definitions so), then a description. */
export const DEFINITIONS = [`${SKOS}definition`, `${RDFS}comment`, "http://www.w3.org/ns/prov#definition", "http://purl.org/dc/terms/description"];
export const OBJECT_PROPERTY = `${OWL}ObjectProperty`;
export const DATATYPE_PROPERTY = `${OWL}DatatypeProperty`;

/** The vocabulary scaffolding a collection may declare as a type without defining it. */
export const SCAFFOLDING = [
  `${OWL}Thing`, `${OWL}Nothing`, `${RDFS}Resource`, `${RDFS}Class`, `${OWL}Class`, `${RDF}Property`, `${RDFS}Literal`, `${RDFS}Datatype`,
];
/** A field used on, or leading to, one of these may be used on, or lead to, any record. */
export const ANY_RECORD = [`${OWL}Thing`, `${RDFS}Resource`];
/** The rule part that names the type a link leads to (sh:class), by the name the rules reader gives it. */
export const RULE_LINK_TYPE = "class";
/** The kinds of term that are types. */
export const TYPE_KINDS = [`${OWL}Class`, `${RDFS}Class`];
