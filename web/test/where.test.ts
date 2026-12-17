import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classModel, diffModel, iriModel, schemaModel, withInstances } from '../src/graph/drill.js';
import { inferredNote, whereLine, whereParts } from '../src/graph/where.js';

const P = 'http://example.org/p';
const Q = 'http://example.org/q';

test('the catalog and a level being read say nothing', () => {
  assert.equal(whereLine(null, { nodes: [{ id: 'c' }], edges: [] }), '');
  const reading = classModel('urn:g', 'urn:C', 5, null, 'reading…');
  assert.equal(whereLine({ kind: 'class', graph: 'urn:g', cls: 'urn:C', count: 5 }, reading), '');
});

test('a term says its links out and in from the true counts, and what is hidden', () => {
  const out = [{ p: P, o: 'urn:a' }, { p: P, o: 'urn:b' }, { p: Q, o: 'urn:c' }];
  const inn = [{ p: P, s: 'urn:d' }];
  const degrees = { out: new Map([[P, 14], [Q, 1]]), in: new Map([[P, 9]]) };
  const m = iriModel('urn:g', 'urn:t', out, inn, '', degrees);
  assert.equal(whereLine({ kind: 'iri', graph: 'urn:g', iri: 'urn:t' }, m), 'term · 15 links out, 9 in · 3 predicates', 'true counts win over the rows read');
  const flag = Object.assign((p: string) => (p === Q ? 'hide' : 'show'), { sig: 'q' });
  const hid = iriModel('urn:g', 'urn:t', out, inn, '', degrees, flag);
  assert.equal(whereLine({ kind: 'iri', graph: 'urn:g', iri: 'urn:t' }, hid), 'term · 14 links out, 9 in · 2 predicates · 1 predicate hidden (1 link)');
  const last = whereParts({ kind: 'iri', graph: 'urn:g', iri: 'urn:t' }, hid).at(-1);
  assert.deepEqual(last, { text: '1 predicate hidden (1 link)', flags: true }, 'the hidden part leads to the predicates panel');
});

test('the class map says the links its flags fold, as a way to the predicates panel', async () => {
  const { classMapModel } = await import('../src/graph/drill.js');
  const { flagger, DEFAULT_FLAGS } = await import('../src/graph/flags.js');
  const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
  const part = { links: [['urn:slot', `${RDFS}domain`, 'urn:type', 2], ['urn:slot', 'urn:uses', 'urn:type', 3]], declared: [], subclass: [], truncated: [] };
  const m = classMapModel({ iri: 'urn:g' }, part, [['urn:slot', 2], ['urn:type', 2]], flagger(DEFAULT_FLAGS));
  assert.deepEqual(m.folded, { preds: [`${RDFS}domain`], links: 2, folded: 1, hidden: 0 });
  const level = { kind: 'schema', graph: 'urn:g' };
  assert.equal(whereLine(level, m), 'class map · 2 classes · 1 link · 1 predicate folded (rdfs:domain)');
  assert.deepEqual(whereParts(level, m).at(-1), { text: '1 predicate folded (rdfs:domain)', flags: true });
  // The user's own choices are said in their words: folded and hidden apart.
  const mixed = classMapModel({ iri: 'urn:g' }, part, [['urn:slot', 2], ['urn:type', 2]], flagger({ preset: 'data', overrides: { 'urn:uses': 'hide' } }));
  assert.equal(whereParts(level, mixed).at(-1).text, '1 predicate folded, 1 hidden');
  const hid = classMapModel({ iri: 'urn:g' }, part, [['urn:slot', 2], ['urn:type', 2]], flagger({ preset: 'everything', overrides: { 'urn:uses': 'hide' } }));
  assert.equal(whereParts(level, hid).at(-1).text, '1 predicate hidden (urn:uses)');
  const all = classMapModel({ iri: 'urn:g' }, part, null, flagger({ preset: 'everything', overrides: {} }));
  assert.equal(all.folded, null);
  assert.equal(whereLine(level, all), 'class map · 2 classes · 1 link', 'both predicates join the one pair');
});

test('a class says how many of its instances are drawn', () => {
  const m = classModel('urn:g', 'urn:C', 60, [{ s: 'urn:a' }, { s: 'urn:b' }]);
  assert.equal(whereLine({ kind: 'class', graph: 'urn:g', cls: 'urn:C', count: 60 }, m), 'class · 2 of 60 instances');
  const counted = classModel('urn:g', 'urn:C', 7, [{ s: 'urn:a' }]);
  assert.equal(whereLine({ kind: 'class', graph: 'urn:g', cls: 'urn:C' }, counted), 'class · 1 of 7 instances', 'a count read later (not in the trail) is the model\'s');
  const one = classModel('urn:g', 'urn:C', null, [{ s: 'urn:a' }]);
  assert.equal(whereLine({ kind: 'class', graph: 'urn:g', cls: 'urn:C' }, one), 'class · 1 instance');
});

test('a list cut at its top says it holds the biggest, on its hub and on the line', () => {
  const m = schemaModel({ iri: 'urn:g' }, [['urn:A', 3], ['urn:B', 1]], [[P, 4]], '', { classes: false, predicates: true });
  assert.equal(whereLine({ kind: 'schema', graph: 'urn:g' }, m, 'lists'), 'two lists · the 2 biggest classes in use · 1 predicate');
  assert.equal(m.nodes.find((n: { id: string }) => n.id === 'h:classes').sub, 'the 2 biggest');
  assert.equal(m.nodes.find((n: { id: string }) => n.id === 'h:predicates').sub, '1 predicate');
});

test('the two lists count classes and predicates, and instances drawn beside a class', () => {
  const m = schemaModel({ iri: 'urn:g' }, [['urn:A', 3], ['urn:B', 1]], [[P, 4]]);
  assert.equal(whereLine({ kind: 'schema', graph: 'urn:g' }, m, 'lists'), 'two lists · 2 classes in use · 1 predicate');
  const beside = withInstances(m, new Map([['urn:A', [{ s: 'urn:x' }, { s: 'urn:y' }]]]));
  assert.equal(whereLine({ kind: 'schema', graph: 'urn:g' }, beside, 'map'), 'two lists · 2 classes in use · 1 predicate · 2 instances beside', 'no class map drawn: still the lists');
});

test('a comparison says what differs, and says so when nothing does', () => {
  const lvl = { kind: 'diff', a: 'urn:a', b: 'urn:b' };
  assert.equal(whereLine(lvl, diffModel({ ground: { common: 9 } }, 'urn:a', 'urn:b')), 'A ↔ B · the same triples');
  const d = { ground: { common: 3, added: 2, removed: 1 }, by_predicate: [{ p: 'urn:p', added: 2, removed: 1 }], by_type: [], components: { added: 1, removed: 0, common: 0 } };
  assert.equal(whereLine(lvl, diffModel(d, 'urn:a', 'urn:b')), 'A ↔ B · 1 predicate differs · blank-node structures differ');
});

test('an empty level says so', () => {
  assert.equal(whereLine({ kind: 'class', graph: 'urn:g', cls: 'urn:C', count: 0 }, classModel('urn:g', 'urn:C', 0, [])), 'class · no instances');
  assert.equal(whereLine({ kind: 'class', graph: 'urn:g', cls: 'urn:C' }, classModel('urn:g', 'urn:C', null, [])), 'class · no instances');
  assert.equal(whereLine({ kind: 'iri', graph: 'urn:g', iri: 'urn:t' }, iriModel('urn:g', 'urn:t', [], [], '')), 'term · no links');
});

test('rdf:type drawn as tags counts among the links out', () => {
  const T = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
  const flag = Object.assign((p: string) => (p === T ? 'tag' : 'show'), { sig: 't' });
  const m = iriModel('urn:g', 'urn:t', [{ p: T, o: 'urn:K' }, { p: P, o: 'urn:a' }], [], '', null, flag);
  assert.equal(whereLine({ kind: 'iri', graph: 'urn:g', iri: 'urn:t' }, m), 'term · 2 links out, 0 in · 2 predicates');
});

test('a level inside a graph with inferred triples says its links include them (SPARQL cannot mark which)', () => {
  const row = { iri: 'urn:g', asserted: 300, inferred: 100, materialization: 'current' };
  const n = inferredNote({ kind: 'iri', graph: 'urn:g', iri: 'urn:x' }, row);
  assert.equal(n?.text, 'incl. 100 inferred');
  assert.match(n!.title, /25% of it/);
  assert.match(n!.title, /cannot mark which links were inferred/);
  assert.equal(inferredNote({ kind: 'class', graph: 'urn:g', cls: 'urn:C' }, { ...row, materialization: 'stale' })?.text, 'incl. 100 inferred (stale)');
  assert.equal(inferredNote({ kind: 'iri', graph: 'urn:g' }, { ...row, inferred: 0 }), null, 'nothing inferred: nothing said');
  assert.equal(inferredNote({ kind: 'rows' }, row), null, 'query rows are not one graph');
  assert.equal(inferredNote({ kind: 'schema', graph: 'urn:g' }, null), null);
});
