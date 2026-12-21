// The words Records uses (spec §6). Records speaks to people who maintain meaning — enterprise
// architects, business owners, ontologists reading for meaning — in the words of records, fields
// and rules, never in RDF's. The templates for rules (phase 4) join this module.

const XSD = "http://www.w3.org/2001/XMLSchema#";
const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";

/** Words Records never shows (unless the reader asks for RDF names). "graph" names a mode. */
export const NEVER_SAY = [
  "triple", "predicate", "iri", "class", "instance", "individual", "resource", "node", "shape",
  "literal", "conforms", "violation", "subclass", "inherits", "dataset", "edge", "attribute",
  "table", "empty", "blank", "null", "none", "focus node", "named graph", "object property",
  "datatype property", "validation report", "constraint component",
];

/**
 * The Records word for each W3C term (spec §6.2): `rdf` is the term an ontologist knows, `says`
 * what Records shows. "Recorded as none" is reserved for an explicit absence and waits until a
 * collection uses one (spec §8), so it is not listed.
 */
export const WORDS = [
  { rdf: "named graph", says: "collection" },
  { rdf: "rdfs:Class, owl:Class", says: "type" },
  { rdf: "instance", says: "record" },
  { rdf: "owl:DatatypeProperty", says: "field" },
  { rdf: "owl:ObjectProperty", says: "link" },
  { rdf: "literal", says: "value" },
  { rdf: "IRI", says: "identifier" },
  { rdf: "rdfs:label, skos:prefLabel", says: "name" },
  { rdf: "rdfs:comment, skos:definition", says: "definition" },
  { rdf: "rdf:type", says: "types" },
  { rdf: "rdfs:subClassOf", says: "is a kind of" },
  { rdf: "sh:NodeShape, sh:PropertyShape", says: "rules" },
  { rdf: "SHACL validation", says: "check" },
  { rdf: "sh:Violation, sh:Warning, sh:Info", says: "must fix · should check · note" },
  { rdf: "focus nodes", says: "records checked" },
  { rdf: "inferred (materialized)", says: "derived" },
  { rdf: "absent triple", says: "not recorded" },
  { rdf: "blank node", says: "nested details" },
  { rdf: "owl:sameAs", says: "the same thing under another identifier" },
];

const TEXT = new Set(["string", "normalizedString", "token"]);
const WHOLE = new Set([
  "integer", "int", "long", "short", "byte", "nonNegativeInteger", "positiveInteger", "negativeInteger",
  "nonPositiveInteger", "unsignedInt", "unsignedLong", "unsignedShort", "unsignedByte",
]);
const NAMED = {
  decimal: ["Number", ""], double: ["Number", ""], float: ["Number", ""],
  date: ["Date", "YYYY-MM-DD"],
  dateTime: ["Date and time", "YYYY-MM-DDThh:mm:ss"], dateTimeStamp: ["Date and time", "YYYY-MM-DDThh:mm:ss"],
  time: ["Time", "hh:mm:ss"],
  gYear: ["Year", "YYYY"],
  duration: ["Duration", "e.g. P1Y2M"],
  boolean: ["Yes/No", "true or false"],
  anyURI: ["Web address", ""],
};

const localPart = (iri) => String(iri).slice(Math.max(String(iri).lastIndexOf("#"), String(iri).lastIndexOf("/")) + 1) || String(iri);

/** A value's type by its friendly name, with a format hint where it helps. */
export function valueType(datatype, lang) {
  if (lang) return { name: "Text with language", hint: `in ${lang}` };
  if (!datatype) return { name: "Text", hint: "" };
  if (datatype === "http://www.w3.org/2000/01/rdf-schema#Literal") return { name: "Any value", hint: "" };
  if (datatype === `${RDF}langString`) return { name: "Text with language", hint: "" };
  if (datatype.startsWith(XSD)) {
    const t = datatype.slice(XSD.length);
    if (TEXT.has(t)) return { name: "Text", hint: "" };
    if (WHOLE.has(t)) return { name: "Whole number", hint: "" };
    if (NAMED[t]) return { name: NAMED[t][0], hint: NAMED[t][1] };
  }
  return { name: localPart(datatype), hint: "" };
}

/** "Link to a Person record", "Link to an Organisation record"; "any": "Link to any record". */
export const linkTo = (typeName) => typeName === "any"
  ? "Link to any record"
  : `Link to ${/^[aeiou]/i.test(typeName) ? "an" : "a"} ${typeName} record`;

/** "1 type", "59 types", "102,800 records". */
export const plural = (n, one, many = `${one}s`) => `${Number(n).toLocaleString("en")} ${Number(n) === 1 ? one : many}`;
