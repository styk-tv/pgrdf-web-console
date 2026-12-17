import { test } from "node:test";
import assert from "node:assert/strict";
import { NS, OWL_THING, RDF_TYPE, cleanFlags, flagger, nextState, presetState, readFlags, stateOf, vocabOf, writeFlags } from "../src/graph/flags.js";
// @ts-expect-error — plain JavaScript
import { iriModel } from "../src/graph/drill.js";

const RDFS_LABEL = `${NS.rdfs}label`;
const RDFS_DOMAIN = `${NS.rdfs}domain`;

test("the data preset tags rdf:type, folds the W3C vocabulary, keeps names and the data", () => {
  assert.equal(presetState(RDF_TYPE, "out", "data"), "tag");
  assert.equal(presetState(RDF_TYPE, "in", "data"), "fold");
  assert.equal(presetState(RDFS_DOMAIN, "in", "data"), "fold");
  assert.equal(presetState(RDFS_LABEL, "out", "data"), "show");
  assert.equal(presetState("urn:my:knows", "out", "data"), "show");
  assert.equal(presetState(RDFS_DOMAIN, "in", "schema"), "show");
  assert.equal(presetState("urn:my:knows", "out", "schema"), "fold");
  assert.equal(presetState(RDF_TYPE, "out", "everything"), "show");
  assert.equal(vocabOf(`${NS.sh}path`), "sh");
  assert.equal(vocabOf("urn:x"), null);
});

test("an override wins over the preset, and the states cycle", () => {
  const f = { preset: "data", overrides: { [RDF_TYPE]: "show", "urn:my:knows": "hide" } };
  assert.equal(stateOf(RDF_TYPE, "out", f), "show");
  assert.equal(stateOf("urn:my:knows", "in", f), "hide");
  assert.deepEqual(["show", "fold", "hide"].map(nextState), ["fold", "hide", "show"]);
  assert.notEqual(flagger(f).sig, flagger({ preset: "data", overrides: {} }).sig);
});

test("flags are kept per graph and junk is cleaned", () => {
  const m = new Map<string, string>();
  const s = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  writeFlags("urn:g1", { preset: "schema", overrides: { "urn:p": "hide", "urn:q": "bogus" } }, s, 1);
  writeFlags("urn:g2", { preset: "nope" }, s, 2);
  assert.deepEqual(readFlags("urn:g1", s), { preset: "schema", overrides: { "urn:p": "hide" } });
  assert.deepEqual(readFlags("urn:g2", s), { preset: "data", overrides: {} });
  assert.deepEqual(readFlags("urn:none", s), { preset: "data", overrides: {} });
  assert.deepEqual(cleanFlags(null), { preset: "data", overrides: {} });
});

test("a term under the data preset: classes as tags, vocabulary folded with its count, hidden ones counted", () => {
  const me = "urn:me";
  const out = [
    { p: RDF_TYPE, o: "urn:my:Person", dt: null, lang: "" },
    { p: RDF_TYPE, o: OWL_THING, dt: null, lang: "" },
    { p: RDFS_LABEL, o: "Me", dt: null, lang: "en" },
    { p: "urn:my:knows", o: "urn:you", dt: null, lang: "" },
    { p: "urn:my:secret", o: "x", dt: `${NS.xsd}string`, lang: "" },
  ];
  const inn = [{ s: "urn:prop", p: RDFS_DOMAIN }];
  const degrees = { out: new Map([[RDF_TYPE, 2], [RDFS_LABEL, 1], ["urn:my:knows", 1], ["urn:my:secret", 5]]), in: new Map([[RDFS_DOMAIN, 30]]) };
  const m = iriModel("urn:g", me, out, inn, "", degrees, flagger({ preset: "data", overrides: { "urn:my:secret": "hide" } }));
  const ids = new Set(m.nodes.map((n: { id: string }) => n.id));
  const c = m.nodes.find((n: { id: string }) => n.id === "c");
  assert.deepEqual(c.tags, ["urn:my:Person"]);
  assert.ok(!ids.has(`h:out:${RDF_TYPE}`), "rdf:type is a tag, not a hub");
  assert.ok(!ids.has(`t:${OWL_THING}`), "owl:Thing is never drawn");
  const dom = m.nodes.find((n: { id: string }) => n.id === `h:in:${RDFS_DOMAIN}`);
  assert.ok(dom.folded);
  assert.equal(dom.val, "30");
  assert.ok(!ids.has("t:urn:prop"), "a folded hub draws no terms");
  assert.ok(!ids.has(`m:h:in:${RDFS_DOMAIN}`), "nor a + more box");
  assert.ok(!ids.has("h:out:urn:my:secret"));
  assert.deepEqual(m.hidden, { preds: 1, links: 5 });
  assert.ok(ids.has("t:urn:you"));
});
