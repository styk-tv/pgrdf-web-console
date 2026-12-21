import { test } from 'node:test';
import assert from 'node:assert/strict';
import { typeFields, ancestorsOf } from '../src/records/fields.js';
import { typeReads } from '../src/records/sparql.js';

const OWL = 'http://www.w3.org/2002/07/owl#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const FOAF = 'http://xmlns.com/foaf/0.1/';
const PROV = 'http://www.w3.org/ns/prov#';
const DCAT = 'http://www.w3.org/ns/dcat#';
const EX = 'http://example.org/';

const kinds = (pairs: [string, string][]) => {
  const m = new Map<string, Set<string>>();
  for (const [p, k] of pairs) { if (!m.has(p)) m.set(p, new Set()); m.get(p)!.add(k); }
  return m;
};
const vocabOf = (o: any) => ({ edges: [], domains: [], kinds: new Map(), ranges: new Map(), noDomain: [], ...o });
const row = (r: any, iri: string) => r.rows.find((x: any) => x.iri === iri);

const personRules = [
  { collection: 'shapes', property: { predicate: `${FOAF}name`, name: null, message: null, constraints: [{ component: 'datatype', value: `${XSD}string`, text: 'xsd:string' }, { component: 'minCount', value: 1, text: '1' }] } },
  { collection: 'shapes', property: { predicate: `${EX}age`, name: null, message: null, constraints: [{ component: 'datatype', value: `${XSD}integer`, text: 'xsd:integer' }] } },
  { collection: 'shapes', property: { predicate: `${FOAF}knows`, name: null, message: null, constraints: [{ component: 'class', value: `${FOAF}Person`, text: 'foaf:Person' }] } },
];
const personProfile = { records: 3, complete: true, fields: [
  { property: `${FOAF}name`, records: 3, values: 3 }, { property: `${EX}age`, records: 3, values: 3 },
  { property: `${FOAF}knows`, records: 2, values: 2 }, { property: `${FOAF}workplaceHomepage`, records: 1, values: 1 },
] };

test('demo Person: what a rule asks and what the records hold, each named', () => {
  const r = typeFields({ type: `${FOAF}Person`, rules: personRules, vocab: [], profile: personProfile });
  const name = row(r, `${FOAF}name`);
  assert.equal(name.valueType.name, 'Text');
  assert.equal(name.rule, 'required');
  assert.equal(name.howMany, 'at least one');
  assert.deepEqual(name.from, ['a rule', 'the records']);
  assert.equal(name.filled, 'in 3 of 3 records');
  const age = row(r, `${EX}age`);
  assert.equal(age.valueType.name, 'Whole number');
  assert.deepEqual(age.from, ['a rule', 'the records']);
  const knows = row(r, `${FOAF}knows`);
  assert.equal(knows.valueType.name, 'Link to a Person record');
  assert.equal(knows.valueType.link, `${FOAF}Person`);
  assert.equal(knows.filled, 'in 2 of 3 records');
  assert.deepEqual(row(r, `${FOAF}workplaceHomepage`).from, ['the records']);
  assert.deepEqual(r.rows.map((x: any) => x.name).slice(0, 3), ['name', 'age', 'knows'], 'the rules\' fields first, in their order');
});

test('PROV Activity: the vocabulary gives its fields, a union of types included', () => {
  const prov = vocabOf({
    collection: 'https://www.w3.org/ns/prov.ttl', name: 'PROV',
    domains: [{ p: `${PROV}startedAtTime`, d: `${PROV}Activity` }, { p: `${PROV}used`, d: `${PROV}Activity` }, { p: `${PROV}atLocation`, d: `${PROV}Activity` }],
    kinds: kinds([[`${PROV}startedAtTime`, `${OWL}DatatypeProperty`], [`${PROV}used`, `${OWL}ObjectProperty`], [`${PROV}atLocation`, `${OWL}ObjectProperty`]]),
    ranges: new Map([[`${PROV}startedAtTime`, `${XSD}dateTime`], [`${PROV}used`, `${PROV}Entity`], [`${PROV}atLocation`, `${PROV}Location`]]),
  });
  const r = typeFields({ type: `${PROV}Activity`, rules: [], vocab: [prov], profile: { records: 0, complete: true, fields: [] } });
  assert.equal(row(r, `${PROV}startedAtTime`).valueType.name, 'Date and time');
  assert.equal(row(r, `${PROV}used`).valueType.name, 'Link to an Entity record');
  assert.deepEqual(row(r, `${PROV}used`).from, ['the vocabulary']);
  assert.ok(row(r, `${PROV}atLocation`));
  assert.equal(row(r, `${PROV}used`).filled, '', 'no records to count');
  assert.equal(row(r, `${PROV}used`).unused, false, 'with no records at all, nothing is marked unused');
});

test('DCAT Dataset: its own fields and its parent\'s, each saying where it comes from; any record may use the rest', () => {
  const dcat = vocabOf({
    collection: 'https://www.w3.org/ns/dcat', name: 'DCAT',
    edges: [{ c: `${DCAT}Dataset`, d: `${DCAT}Resource` }],
    domains: [{ p: `${DCAT}distribution`, d: `${DCAT}Dataset` }, { p: `${DCAT}qualifiedRelation`, d: `${DCAT}Resource` }],
    kinds: kinds([[`${DCAT}distribution`, `${OWL}ObjectProperty`], [`${DCAT}qualifiedRelation`, `${OWL}ObjectProperty`], [`${DCAT}keyword`, `${OWL}DatatypeProperty`]]),
    ranges: new Map([[`${DCAT}distribution`, `${DCAT}Distribution`]]),
    noDomain: [`${DCAT}keyword`],
  });
  const r = typeFields({ type: `${DCAT}Dataset`, rules: [], vocab: [dcat], profile: null });
  assert.deepEqual(row(r, `${DCAT}distribution`).from, ['the vocabulary']);
  assert.match(row(r, `${DCAT}distribution`).sources[0].says, /this type/);
  const qr = row(r, `${DCAT}qualifiedRelation`);
  assert.deepEqual(qr.from, ['the vocabulary']);
  assert.equal(qr.sources[0].collection, 'DCAT');
  assert.match(qr.sources[0].says, /from Resource/);
  assert.equal(qr.filled, null, 'not read yet');
  assert.deepEqual(r.anyMay.map((x: any) => x.iri), [`${DCAT}keyword`]);
  assert.equal(r.anyMay[0].name, 'keyword');
});

test('where the sources disagree, the row says so', () => {
  const rules = [{ collection: 'shapes', property: { predicate: `${FOAF}name`, constraints: [{ component: 'minCount', value: 1, text: '1' }] } }];
  const profile = { records: 3, complete: true, fields: [{ property: `${FOAF}name`, records: 2, values: 2 }] };
  assert.deepEqual(row(typeFields({ type: `${FOAF}Person`, rules, vocab: [], profile }), `${FOAF}name`).disagree, ['the rules require it; 2 of 3 records have it']);

  const p = `${PROV}generatedAtTime`;
  const withRange = vocabOf({ collection: 'g1', name: 'PROV-O', domains: [{ p, d: `${PROV}Entity` }], kinds: kinds([[p, `${OWL}DatatypeProperty`]]), ranges: new Map([[p, `${XSD}dateTime`]]) });
  const without = vocabOf({ collection: 'g2', name: 'PROV', domains: [{ p, d: `${PROV}Entity` }], kinds: kinds([[p, `${OWL}DatatypeProperty`]]) });
  assert.deepEqual(row(typeFields({ type: `${PROV}Entity`, rules: [], vocab: [withRange, without], profile: null }), p).disagree, ['PROV-O gives it a range; PROV does not']);
});

test('an unnamed parent is skipped and a loop of parents ends', () => {
  assert.deepEqual([...ancestorsOf('urn:A', [{ c: 'urn:A', d: 'daff52e7c2b1' }, { c: 'urn:A', d: 'urn:B' }, { c: 'urn:B', d: 'urn:A' }])].sort(), ['urn:A', 'urn:B']);
  const v = vocabOf({ collection: 'g', name: 'G', edges: [{ c: 'urn:A', d: 'urn:B' }, { c: 'urn:B', d: 'urn:A' }, { c: 'urn:A', d: 'daff52e7c2b1' }],
    domains: [{ p: 'urn:p', d: 'urn:B' }, { p: 'urn:q', d: 'daff52e7c2b1' }], kinds: kinds([['urn:p', `${RDF}Property`], ['urn:q', `${RDF}Property`]]) });
  const r = typeFields({ type: 'urn:A', rules: [], vocab: [v], profile: null });
  assert.deepEqual(r.rows.map((x: any) => x.iri), ['urn:p']);
});

test('a refused count says why on every row and keeps the vocabulary\'s rows', () => {
  const v = vocabOf({ collection: 'g', name: 'G', domains: [{ p: 'urn:p', d: 'urn:T' }], kinds: kinds([['urn:p', `${OWL}DatatypeProperty`]]) });
  const r = typeFields({ type: 'urn:T', rules: personRules, vocab: [v], profile: { error: 'timed out' } });
  assert.ok(r.rows.length >= 4);
  for (const x of r.rows) assert.equal(x.filled, 'not counted: timed out');
});

test('rdf:type and rdfs:subClassOf are never fields', () => {
  const profile = { records: 2, complete: true, fields: [{ property: `${RDF}type`, records: 2, values: 2 }, { property: `${RDFS}subClassOf`, records: 1, values: 1 }, { property: 'urn:p', records: 2, values: 5 }] };
  const r = typeFields({ type: 'urn:T', rules: [], vocab: [], profile });
  assert.deepEqual(r.rows.map((x: any) => x.iri), ['urn:p']);
  assert.equal(r.rows[0].filled, 'in 2 of 2 records · 5 values');
});

test('how many: from the rules, else at most one for a functional field, else any number', () => {
  const cons = (...c: any[]) => [{ collection: 's', property: { predicate: 'urn:p', constraints: c } }];
  const hm = (rules: any[], v: any[] = []) => row(typeFields({ type: 'urn:T', rules, vocab: v, profile: null }), 'urn:p').howMany;
  assert.equal(hm(cons({ component: 'minCount', value: 1 }, { component: 'maxCount', value: 1 })), 'exactly one');
  assert.equal(hm(cons({ component: 'maxCount', value: 3 })), 'at most 3');
  assert.equal(hm(cons({ component: 'minCount', value: 2 })), 'at least 2');
  const fv = vocabOf({ collection: 'g', name: 'G', domains: [{ p: 'urn:p', d: 'urn:T' }], kinds: kinds([['urn:p', `${OWL}DatatypeProperty`], ['urn:p', `${OWL}FunctionalProperty`]]) });
  assert.equal(hm([], [fv]), 'at most one');
  assert.equal(hm(cons({ component: 'datatype', value: `${XSD}string` })), 'any number');
  assert.equal(row(typeFields({ type: 'urn:T', rules: cons({ component: 'in', value: ['a', 'b', 'c'] }), vocab: [], profile: null }), 'urn:p').rule, 'pick list (3)');
});

test('a field past the most-used ones counted is not said to be missing', () => {
  const v = vocabOf({ collection: 'g', name: 'G', domains: [{ p: 'urn:rare', d: 'urn:T' }], kinds: kinds([['urn:rare', `${OWL}DatatypeProperty`]]) });
  const cut = typeFields({ type: 'urn:T', rules: [], vocab: [v], profile: { records: 9, complete: false, fields: [] } });
  assert.equal(row(cut, 'urn:rare').filled, 'not among the most used');
  const whole = typeFields({ type: 'urn:T', rules: [], vocab: [v], profile: { records: 9, complete: true, fields: [] } });
  assert.equal(row(whole, 'urn:rare').filled, 'in 0 of 9 records');
});

test('a type a read cannot hold asks nothing', () => {
  assert.equal(typeReads('urn:a', 'x>y'), null);
  assert.equal(typeReads('a b', 'urn:T'), null);
  const r = typeReads('urn:a', 'urn:T');
  for (const x of [r.declaredIn, r.rulesIn, r.rulesImplicit, r.elsewhere, ...r.perDeclarer('urn:g')]) assert.match(x.query, /LIMIT/);
  assert.deepEqual(r.perDeclarer('urn:g').map((x: any) => x.key), ['edges', 'domains', 'unionDomains', 'kinds', 'ranges', 'noDomain', 'children']);
  assert.deepEqual(r.perDeclarer('a b'), []);
});

test('the rules aimed at a type, from a shapes collection\'s answers; a switched-off rule is left out', async () => {
  const { ruleReads, rulesFor } = await import('../src/records/reads.js');
  const SH = 'http://www.w3.org/ns/shacl#';
  const asked = ruleReads(['urn:shapes']);
  assert.deepEqual(asked.map((r: any) => r.g), ['urn:shapes', 'urn:shapes', 'urn:shapes']);
  const answers: any = {
    [asked[0].key]: [
      { s: 'urn:S', p: `${SH}targetClass`, o: `${FOAF}Person` },
      { s: 'urn:S', p: `${SH}property`, o: 'b1' },
      { s: 'b1', p: `${SH}path`, o: `${FOAF}name` },
      { s: 'b1', p: `${SH}minCount`, o: '1', dt: `${XSD}integer` },
      { s: 'urn:Off', p: `${SH}targetClass`, o: `${FOAF}Person` },
      { s: 'urn:Off', p: `${SH}deactivated`, o: 'true', dt: `${XSD}boolean` },
      { s: 'urn:Off', p: `${SH}property`, o: 'b2' },
      { s: 'b2', p: `${SH}path`, o: `${FOAF}age` },
      { s: 'urn:Other', p: `${SH}targetClass`, o: `${FOAF}Agent` },
      { s: 'urn:Other', p: `${SH}property`, o: 'b3' },
      { s: 'b3', p: `${SH}path`, o: `${FOAF}mbox` },
    ],
    [asked[1].key]: [{ shape: 'urn:S', type: `${SH}NodeShape` }, { shape: 'urn:Off', type: `${SH}NodeShape` }, { shape: 'urn:Other', type: `${SH}NodeShape` }],
    [asked[2].key]: [],
  };
  const got = rulesFor(`${FOAF}Person`, asked, answers);
  assert.deepEqual(got.map((r: any) => [r.collection, r.property.predicate]), [['urn:shapes', `${FOAF}name`]]);
  assert.deepEqual(got[0].property.constraints.map((c: any) => [c.component, c.value]), [['minCount', 1]]);
});

test('names from words: English first, the first sentence for a line, the whole text kept', async () => {
  const { namedFrom } = await import('../src/records/collection.js');
  const m = namedFrom([
    { s: 'urn:T', p: `${RDFS}label`, t: 'Aktivität', lang: 'de' },
    { s: 'urn:T', p: `${RDFS}label`, t: 'Activity', lang: 'en' },
    { s: 'urn:T', p: `${RDFS}comment`, t: 'Something that occurs.  Over a period of time.', lang: '' },
  ]);
  assert.deepEqual(m.get('urn:T'), { iri: 'urn:T', name: 'Activity', definition: 'Something that occurs.', full: 'Something that occurs. Over a period of time.' });
});

test('the vocabulary\'s top and bottom fields are scaffolding, never a field any record may use', () => {
  const v = vocabOf({ collection: 'g', name: 'G', noDomain: [`${OWL}topObjectProperty`, `${OWL}bottomDataProperty`, 'urn:free'] });
  assert.deepEqual(typeFields({ type: 'urn:T', rules: [], vocab: [v], profile: null }).anyMay.map((x: any) => x.iri), ['urn:free']);
});

test('after the rules, the fields the records use come first, most used first; then the rest of the vocabulary', () => {
  const v = vocabOf({ collection: 'g', name: 'G', domains: [{ p: 'urn:a', d: 'urn:T' }, { p: 'urn:b', d: 'urn:T' }, { p: 'urn:c', d: 'urn:T' }], kinds: kinds([['urn:a', `${RDF}Property`], ['urn:b', `${RDF}Property`], ['urn:c', `${RDF}Property`]]) });
  const profile = { records: 4, complete: true, fields: [{ property: 'urn:x', records: 4, values: 4 }, { property: 'urn:c', records: 2, values: 2 }] };
  const r = typeFields({ type: 'urn:T', rules: [{ collection: 's', property: { predicate: 'urn:r', constraints: [] } }], vocab: [v], profile });
  assert.deepEqual(r.rows.map((x: any) => x.iri), ['urn:r', 'urn:x', 'urn:c', 'urn:a', 'urn:b']);
  assert.deepEqual(r.rows.map((x: any) => x.unused), [true, false, false, true, true]);
});

test('a definition PROV gives in its own words, or a description, counts when nothing standard is said', async () => {
  const { namedFrom } = await import('../src/records/collection.js');
  const { wordsRead } = await import('../src/records/sparql.js');
  const m = namedFrom([
    { s: 'urn:A', p: `${PROV}definition`, t: 'An activity is something that occurs.', lang: '' },
    { s: 'urn:B', p: 'http://purl.org/dc/terms/description', t: 'A described thing.', lang: '' },
    { s: 'urn:C', p: 'http://purl.org/dc/terms/description', t: 'Second.', lang: '' },
    { s: 'urn:C', p: `${RDFS}comment`, t: 'First.', lang: '' },
  ]);
  assert.deepEqual(['urn:A', 'urn:B', 'urn:C'].map((i) => m.get(i).definition), ['An activity is something that occurs.', 'A described thing.', 'First.']);
  assert.match(wordsRead('urn:g', ['urn:A']).query, /prov#definition/);
});

test('collections that share a name are told apart by the end of their identifier', async () => {
  const { distinctNames } = await import('../src/records/fields.js');
  const names = new Map([['https://www.w3.org/ns/dcat', 'DCAT'], ['urn:x:d1624d3bbf364f6fc1d43b9a188bbb9e67639b1a', 'DCAT'], ['urn:p', 'PROV']]);
  const m = distinctNames(['https://www.w3.org/ns/dcat', 'urn:x:d1624d3bbf364f6fc1d43b9a188bbb9e67639b1a', 'urn:p', 'urn:q:only'], names);
  assert.deepEqual([...m.values()], ['DCAT (dcat)', 'DCAT (d1624d3bbf36…)', 'PROV', 'only']);
});

import { holdsNote } from '../src/records/fields.js';

test('an empty table never says "no record using one" when the records were not counted', () => {
  const said = holdsNote({ anyMay: [], profile: { error: 'statement timeout' }, unread: null });
  assert.ok(!/no record using one/.test(said), said);
  assert.match(said, /not counted \(statement timeout\)/);
});

test('an empty table after a failed read of its definitions or rules says what was not read', () => {
  const said = holdsNote({ anyMay: [], profile: { records: 0, fields: [] }, unread: 'Not read: where it is defined (boom).' });
  assert.match(said, /^Not read: where it is defined \(boom\)\./);
  assert.ok(!/Nothing says/.test(said));
});

test('an empty table with every read answered keeps its two plain sentences', () => {
  assert.match(holdsNote({ anyMay: [], profile: { records: 0, fields: [] }, unread: null }), /^Nothing says what it holds/);
  assert.match(holdsNote({ anyMay: [{ iri: 'x' }], profile: { records: 0, fields: [] }, unread: null }), /^No field is declared on it/);
});

test('rules are read from at most 6 collections at once; the rest are counted, not read', async () => {
  const { ruleCollections, RULES_MAX } = await import('../src/records/reads.js');
  assert.equal(RULES_MAX, 6);
  const rows = Array.from({ length: 40 }, (_, i) => ({ g: `urn:shapes:${i}` }));
  const got = ruleCollections([...rows, { g: 'urn:shapes:0' }, { g: '_:b1' }], []);
  assert.equal(got.read.length, 6);
  assert.deepEqual(got.read.slice(0, 2), ['urn:shapes:0', 'urn:shapes:1']);
  assert.equal(got.more, 34, 'distinct named collections past the cap');
  assert.deepEqual(ruleCollections([{ g: 'urn:a' }], [{ g: 'urn:a' }]), { read: ['urn:a'], more: 0 });
});

test('a type that is a node shape is its own rule only when it is also an RDFS class (what the engine applies)', async () => {
  const { ruleReads, rulesFor } = await import('../src/records/reads.js');
  const SH = 'http://www.w3.org/ns/shacl#';
  const T = 'urn:ex:Order';
  const statements = [
    { s: T, p: `${SH}property`, o: 'b1' },
    { s: 'b1', p: `${SH}path`, o: 'urn:ex:total' },
    { s: 'b1', p: `${SH}minCount`, o: '1', dt: `${XSD}integer` },
  ];
  const asked = ruleReads(['urn:shapes']);
  const shapeOnly: any = { [asked[0].key]: statements, [asked[1].key]: [{ shape: T, type: `${SH}NodeShape` }], [asked[2].key]: [] };
  assert.deepEqual(rulesFor(T, asked, shapeOnly), [], 'a node shape alone aims at nothing');
  const withClass: any = { ...shapeOnly, [asked[1].key]: [{ shape: T, type: `${SH}NodeShape`, class: `${RDFS}Class` }] };
  assert.deepEqual(rulesFor(T, asked, withClass).map((r: any) => r.property.predicate), ['urn:ex:total']);
  const r = typeReads('urn:a', T);
  assert.match(r.rulesImplicit.query, /rdf-schema#Class/);
});

test('a range given as one of several types (an unnamed list) is a range: no "does not give it a range"', async () => {
  const { vocabFrom } = await import('../src/records/fields.js');
  const p = `${PROV}atLocation`;
  const dom = { domains: [{ p, d: `${PROV}Entity` }], kinds: [{ p, k: `${OWL}ObjectProperty` }] };
  const named = vocabFrom('g1', 'PROV-O', { ...dom, ranges: [{ p, r: `${PROV}Location` }] });
  const union = vocabFrom('g2', 'PROV', { ...dom, ranges: [{ p, r: '9f3a2b77c1' }] });
  const got = row(typeFields({ type: `${PROV}Entity`, rules: [], vocab: [named, union], profile: null }), p).disagree;
  assert.ok(!got.some((d: string) => /does not|do not/.test(d)), JSON.stringify(got));
  const none = vocabFrom('g3', 'Bare', { ...dom, ranges: [] });
  const still = row(typeFields({ type: `${PROV}Entity`, rules: [], vocab: [named, none], profile: null }), p).disagree;
  assert.ok(still.some((d: string) => /Bare does not/.test(d)), 'a vocabulary with no range at all is still said');
});
