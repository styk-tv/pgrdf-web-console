import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectionModel, nameWords, firstSentence } from '../src/records/collection.js';
import { collectionReads } from '../src/records/sparql.js';

const OWL = 'http://www.w3.org/2002/07/owl#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const DCAT = 'http://www.w3.org/ns/dcat#';
const PROV = 'http://www.w3.org/ns/prov#';

test('DCAT: distribution is a link used on Dataset, leading to Distribution', () => {
  const m = collectionModel({
    types: [{ c: `${DCAT}Dataset` }, { c: `${DCAT}Distribution` }],
    props: [{ p: `${DCAT}distribution`, k: `${OWL}ObjectProperty` }, { p: `${DCAT}distribution`, k: `${RDF}Property` }],
    domains: [{ p: `${DCAT}distribution`, d: `${DCAT}Dataset` }],
    ranges: [{ p: `${DCAT}distribution`, r: `${DCAT}Distribution` }],
  });
  assert.equal(m.fields.length, 1, 'typed both ways: one row');
  assert.deepEqual(m.fields[0], { iri: `${DCAT}distribution`, name: 'distribution', definition: '', kind: 'link', usedOn: [`${DCAT}Dataset`], range: `${DCAT}Distribution` });
});

test('PROV: atLocation is used on the four types of its union, and the union itself is never a type', () => {
  const m = collectionModel({
    props: [{ p: `${PROV}atLocation`, k: `${OWL}ObjectProperty` }],
    domains: [{ p: `${PROV}atLocation`, d: 'cccaa7226d8999e3688a8002e9eeee9e' }],
    unionDomains: ['Entity', 'Activity', 'Agent', 'InstantaneousEvent'].map((t) => ({ p: `${PROV}atLocation`, m: `${PROV}${t}` })),
    ranges: [{ p: `${PROV}atLocation`, r: `${PROV}Location` }],
  });
  assert.deepEqual(m.fields[0].usedOn, ['Entity', 'Activity', 'Agent', 'InstantaneousEvent'].map((t) => `${PROV}${t}`));
  assert.equal(m.fields[0].name, 'at location');
});

test('a field\'s kind: a value field, a link, or by its range when it is only of the plain kind', () => {
  const m = collectionModel({
    props: [
      { p: 'urn:x:age', k: `${OWL}DatatypeProperty` },
      { p: 'urn:x:knows', k: `${RDF}Property` },
      { p: 'urn:x:note', k: `${RDF}Property` },
      { p: 'urn:x:any', k: `${RDF}Property` },
    ],
    types: [{ c: 'urn:x:Person' }],
    ranges: [{ p: 'urn:x:age', r: `${XSD}integer` }, { p: 'urn:x:knows', r: 'urn:x:Person' }, { p: 'urn:x:note', r: `${RDFS}Literal` }],
  });
  const kind = Object.fromEntries(m.fields.map((f: any) => [f.name, f.kind]));
  assert.deepEqual(kind, { age: 'field', any: 'field', knows: 'link', note: 'field' });
});

test('names: English or untagged first, then the end of the identifier, CamelCase as words', () => {
  const m = collectionModel({
    types: [{ c: `${PROV}InstantaneousEvent` }, { c: 'urn:x:Café' }, { c: 'urn:x:Kind' }],
    words: [
      { s: 'urn:x:Café', p: `${RDFS}label`, t: 'Cafetería', lang: 'es' },
      { s: 'urn:x:Café', p: `${RDFS}label`, t: 'Coffee shop', lang: 'en' },
      { s: 'urn:x:Kind', p: `${RDFS}label`, t: 'Sorte', lang: 'de' },
    ],
  });
  assert.deepEqual(m.types.map((t: any) => t.name), ['Coffee shop', 'Instantaneous event', 'Sorte']);
});

test('a definition is its English one, first sentence, at most 160 characters', () => {
  const m = collectionModel({
    types: [{ c: 'urn:x:T' }],
    words: [
      { s: 'urn:x:T', p: `${RDFS}comment`, t: 'Una cosa. Otra.', lang: 'es' },
      { s: 'urn:x:T', p: `${RDFS}comment`, t: 'A thing that happens. More words after it.', lang: 'en' },
    ],
  });
  assert.equal(m.types[0].definition, 'A thing that happens.');
  assert.equal(firstSentence('x'.repeat(300)).length, 160);
  assert.equal(firstSentence('e.g. this is one sentence, i.e. not two. Second.'), 'e.g. this is one sentence, i.e. not two.');
});

test('skos:definition is preferred to rdfs:comment', () => {
  const m = collectionModel({
    types: [{ c: 'urn:x:T' }],
    words: [
      { s: 'urn:x:T', p: `${RDFS}comment`, t: 'A comment.', lang: '' },
      { s: 'urn:x:T', p: 'http://www.w3.org/2004/02/skos/core#definition', t: 'The definition.', lang: '' },
    ],
  });
  assert.equal(m.types[0].definition, 'The definition.');
});

test('types are A–Z, and the vocabulary\'s own bookkeeping (owl:Thing) is no type it defines', () => {
  const m = collectionModel({ types: [{ c: `${PROV}Entity` }, { c: `${OWL}Thing` }, { c: `${PROV}Activity` }, { c: 'b0' }] });
  assert.deepEqual(m.types.map((t: any) => t.name), ['Activity', 'Entity']);
});

test('the types its rules are for, aimed or carried, once each', () => {
  const m = collectionModel({ ruleTypes: [{ c: 'http://xmlns.com/foaf/0.1/Person' }], ruleTypesImplicit: [{ c: 'http://xmlns.com/foaf/0.1/Person' }, { c: 'urn:x:Org' }] });
  assert.deepEqual(m.ruleTypes, ['http://xmlns.com/foaf/0.1/Person', 'urn:x:Org']);
});

test('nothing read is an empty model, not an error', () => {
  assert.deepEqual(collectionModel({}), { types: [], fields: [], ruleTypes: [] });
});

test('CamelCase names read as words, acronyms kept', () => {
  assert.equal(nameWords('InstantaneousEvent'), 'Instantaneous event');
  assert.equal(nameWords('wasGeneratedBy'), 'was generated by');
  assert.equal(nameWords('accessURL'), 'access URL');
  assert.equal(nameWords('Coffee shop'), 'Coffee shop');
  assert.equal(nameWords('mbox_sha1sum'), 'mbox_sha1sum');
  assert.equal(nameWords('DCAT'), 'DCAT');
});

test('the collection\'s reads name its graph, and none is asked of a name SPARQL cannot hold', () => {
  assert.deepEqual(collectionReads('a b'), []);
  const r = collectionReads('urn:g');
  assert.deepEqual(r.map((x: any) => x.key), ['types', 'props', 'domains', 'unionDomains', 'ranges', 'ruleTypes', 'ruleTypesImplicit']);
  for (const x of r) { assert.match(x.query, /GRAPH <urn:g>/); assert.match(x.query, /LIMIT 5000/); assert.ok(x.what); }
});

test('a field on owl:Thing may be used on any record, and a link to owl:Thing leads to any record', () => {
  const m = collectionModel({
    props: [{ p: 'urn:x:depiction', k: `${OWL}ObjectProperty` }, { p: 'urn:x:depicts', k: `${OWL}ObjectProperty` }],
    domains: [{ p: 'urn:x:depiction', d: `${OWL}Thing` }, { p: 'urn:x:depicts', d: 'urn:x:Image' }],
    ranges: [{ p: 'urn:x:depiction', r: 'urn:x:Image' }, { p: 'urn:x:depicts', r: `${RDFS}Resource` }],
  });
  const by = Object.fromEntries(m.fields.map((f: any) => [f.name, f]));
  assert.deepEqual([by.depiction.usedOn, by.depiction.range], [[], 'urn:x:Image']);
  assert.deepEqual([by.depicts.usedOn, by.depicts.range, by.depicts.kind], [['urn:x:Image'], null, 'link']);
});

test('a sentence ends at a stop before a capital, not before a quoted example', () => {
  assert.equal(firstSentence("The birthday, in mm-dd string form, eg. '12-31'. More words."), "The birthday, in mm-dd string form, eg. '12-31'.");
});

test('the home and the collection page count types by one rule: named, and not the vocabulary scaffolding', async () => {
  const { HOME_READS } = await import('../src/records/sparql.js');
  const home = HOME_READS.find((r: any) => r.key === 'types').query;
  const page = collectionReads('urn:g').find((r: any) => r.key === 'types').query;
  for (const q of [home, page]) {
    assert.match(q, /isIRI\(\?c\)/);
    assert.match(q, /\?c NOT IN \(<http:\/\/www\.w3\.org\/2002\/07\/owl#Thing>/);
  }
  const m = collectionModel({ types: [{ c: `${RDFS}Class` }, { c: 'http://www.w3.org/2003/01/geo/wgs84_pos#SpatialThing' }] });
  assert.deepEqual(m.types.map((t: any) => t.name), ['Spatial thing'], 'a W3C type of another vocabulary is still a type');
});

import { notReadOf, definesNothing } from '../src/records/collection.js';

test('a read that failed says it was not read; it never stands for "none"', () => {
  const timings = [
    { key: 'types', what: 'the types it defines', error: 'statement timeout' },
    { key: 'props', what: 'its fields and links', rows: [] },
  ];
  assert.equal(notReadOf(timings, ['types']), 'Not read: the types it defines (statement timeout).');
  assert.equal(notReadOf(timings, ['props']), null);
  assert.equal(notReadOf([], ['types']), null);
});

test('a collection whose type or field read failed is not said to define nothing', () => {
  const empty = collectionModel({});
  assert.equal(definesNothing({ landed: true, model: empty, timings: [] }), true);
  assert.equal(definesNothing({ landed: false, model: empty, timings: [] }), false);
  assert.equal(definesNothing({ landed: true, model: empty, timings: [{ key: 'types', what: 'x', error: 'boom' }] }), false);
  assert.equal(definesNothing({ landed: true, model: empty, timings: [{ key: 'props', what: 'x', error: 'boom' }] }), false);
});
