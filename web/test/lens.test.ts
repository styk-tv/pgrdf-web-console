import assert from 'node:assert/strict';
import { test } from 'node:test';
import { constrainedLinks } from '../src/lib/shacl.js';
import { lensEdges, lensHubs, lensRules } from '../src/graph/lens.js';
import { iriModel } from '../src/graph/drill.js';

const FOAF = 'http://xmlns.com/foaf/0.1/';
const T = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const read = {
  shapes: [
    { iri: 'urn:PersonShape', targets: [{ kind: 'class', value: `${FOAF}Person` }], properties: [
      { iri: 'urn:p1', predicate: `${FOAF}name`, constraints: [{ component: 'minCount', text: '1' }, { component: 'datatype', text: 'xsd:string' }] },
      { iri: 'urn:p2', predicate: `${FOAF}knows`, inverse: true, constraints: [{ component: 'class', text: 'foaf:Person' }] },
    ] },
    { iri: 'urn:Off', deactivated: true, targets: [{ kind: 'class', value: `${FOAF}Person` }], properties: [{ iri: 'urn:p3', predicate: `${FOAF}age`, constraints: [] }] },
  ],
};

test('the links a lens constrains: forward predicates of the classes its shapes target', () => {
  const links = constrainedLinks(read);
  assert.deepEqual([...links.keys()], [`${FOAF}Person ${FOAF}name`], 'an inverse path and a deactivated shape are left out');
  assert.deepEqual(links.get(`${FOAF}Person ${FOAF}name`), ['minCount 1', 'datatype xsd:string']);
});

test('on a class map the constrained link is marked; a subclass line is not', () => {
  const links = new Map([[`${FOAF}Person ${FOAF}knows`, ['class foaf:Person']]]);
  const model = { nodes: [], edges: [
    { id: 'e1', from: `class:${FOAF}Person`, to: `class:${FOAF}Person`, kind: 'rel', p: `${FOAF}knows`, ps: [`${FOAF}knows`] },
    { id: 'e2', from: `class:${FOAF}Person`, to: `class:${FOAF}Agent`, kind: 'sub', p: 'x' },
    { id: 'e3', from: `class:${FOAF}Organization`, to: `class:${FOAF}Person`, kind: 'rel', p: `${FOAF}knows` },
  ] };
  const marked = lensEdges(model, links);
  assert.deepEqual([...marked.keys()], ['e1']);
  assert.equal(marked.get('e1')[0], 'foaf:knows: class foaf:Person');
});

test('at a term of a targeted class, its constrained predicate boxes are marked', () => {
  const links = constrainedLinks(read);
  const out = [{ p: T, o: `${FOAF}Person` }, { p: `${FOAF}name`, o: 'Ada', dt: 'http://www.w3.org/2001/XMLSchema#string', lang: '' }, { p: `${FOAF}age`, o: '36', dt: 'http://www.w3.org/2001/XMLSchema#integer', lang: '' }];
  const m = iriModel('urn:g', 'urn:ada', out, [], '');
  assert.deepEqual([...lensHubs(m, links).keys()], [`h:out:${FOAF}name`], 'through its rdf:type group');
  const tagged = Object.assign((p: string) => (p === T ? 'tag' : 'show'), { sig: 't' });
  const mt = iriModel('urn:g', 'urn:ada', out, [], '', null, tagged);
  assert.deepEqual([...lensHubs(mt, links).keys()], [`h:out:${FOAF}name`], 'through the tags on its box');
  assert.equal(lensHubs(m, new Map()).size, 0);
});

test('the card of a box says what the shapes ask of it', () => {
  const links = new Map([
    [`${FOAF}Person ${FOAF}name`, ['minCount 1', 'datatype xsd:string']],
    [`${FOAF}Person ${FOAF}age`, ['maxCount 1']],
    [`${FOAF}Agent ${FOAF}name`, ['minCount 1']],
  ]);
  assert.deepEqual(lensRules({ id: 'class:x', role: 'class', iri: `${FOAF}Person` }, { nodes: [], edges: [] }, links),
    ['foaf:name: minCount 1', 'foaf:name: datatype xsd:string', 'foaf:age: maxCount 1']);
  const out = [{ p: T, o: `${FOAF}Person` }, { p: T, o: `${FOAF}Agent` }, { p: `${FOAF}name`, o: 'Ada', dt: 'http://www.w3.org/2001/XMLSchema#string', lang: '' }];
  const m = iriModel('urn:g', 'urn:ada', out, [], '');
  const centre = m.nodes.find((n: any) => n.id === 'c');
  assert.deepEqual(lensRules(centre, m, links).sort(), ['foaf:age: maxCount 1', 'foaf:name: datatype xsd:string', 'foaf:name: minCount 1'],
    'its classes together, the same line once');
  const hub = m.nodes.find((n: any) => n.id === `h:out:${FOAF}name`);
  assert.deepEqual(lensRules(hub, m, links), ['minCount 1', 'datatype xsd:string'], 'a predicate box: its own lines, without the name');
  assert.deepEqual(lensRules({ id: 'l1', role: 'lit', value: 'Ada' }, m, links), []);
  assert.deepEqual(lensRules(centre, m, new Map()), []);
});

test('walking the lens marks goes round, either way', async () => {
  const { nextMark } = await import('../src/graph/lens.js');
  const ids = ['a', 'b', 'c'];
  assert.equal(nextMark(ids, null), 'a');
  assert.equal(nextMark(ids, null, true), 'c');
  assert.equal(nextMark(ids, 'c'), 'a');
  assert.equal(nextMark(ids, 'a', true), 'c');
  assert.equal(nextMark(ids, 'x'), 'a', 'a selection that is not marked starts at the first');
  assert.equal(nextMark([], 'a'), null);
});

test('a predicate in the lists: what each targeted class is asked of it', () => {
  const links = new Map([
    [`${FOAF}Person ${FOAF}name`, ['minCount 1']],
    [`${FOAF}Agent ${FOAF}name`, ['datatype xsd:string']],
    [`${FOAF}Person ${FOAF}age`, ['maxCount 1']],
  ]);
  assert.deepEqual(lensRules({ id: `pred:${FOAF}name`, role: 'pred', iri: `${FOAF}name` }, { nodes: [], edges: [] }, links),
    ['foaf:Person: minCount 1', 'foaf:Agent: datatype xsd:string']);
  assert.deepEqual(lensRules({ id: `h:in:${FOAF}name`, role: 'pred', iri: `${FOAF}name` }, { nodes: [], edges: [] }, links), [],
    'a link coming in is not what a shape on the term asks');
});

test('in the lists, a constrained predicate box is marked too', () => {
  const links = new Map([[`${FOAF}Person ${FOAF}name`, ['minCount 1']]]);
  const model = { nodes: [
    { id: 'c', role: 'graph' },
    { id: `pred:${FOAF}name`, role: 'pred', iri: `${FOAF}name` },
    { id: `pred:${FOAF}age`, role: 'pred', iri: `${FOAF}age` },
  ], edges: [] };
  assert.deepEqual([...lensHubs(model, links).keys()], [`pred:${FOAF}name`]);
});

test('a shape that targets a node by name: the term itself is marked and asked of', () => {
  const read2 = { shapes: [{ iri: 'urn:S', targets: [{ kind: 'node', value: 'urn:ada' }], properties: [
    { iri: 'urn:p', predicate: `${FOAF}name`, constraints: [{ component: 'minCount', text: '1' }] }] }] };
  const links = constrainedLinks(read2);
  assert.deepEqual([...links.keys()], [`urn:ada ${FOAF}name`]);
  const out = [{ p: `${FOAF}name`, o: 'Ada', dt: 'http://www.w3.org/2001/XMLSchema#string', lang: '' }];
  const m = iriModel('urn:g', 'urn:ada', out, [], '');
  assert.deepEqual([...lensHubs(m, links).keys()], [`h:out:${FOAF}name`], 'its own predicate box, though it has no class');
  assert.deepEqual(lensRules(m.nodes.find((n: any) => n.id === 'c'), m, links), ['foaf:name: minCount 1']);
  assert.deepEqual(lensRules({ id: 'x', role: 'iri', iri: 'urn:ada' }, { nodes: [], edges: [] }, links), ['foaf:name: minCount 1'], 'a term box elsewhere');
});

test('the lens is kept for the tab and comes back the same', async () => {
  const { lensToJson, lensFromJson, readLens, writeLens } = await import('../src/graph/lens.js');
  const lens = { shapes: 'urn:shapes', at: 1000, targets: new Set([`${FOAF}Person`]), badges: new Map([[`${FOAF}Person`, { cardinality: 2 }]]),
    links: new Map([[`${FOAF}Person ${FOAF}name`, ['minCount 1']]]), failing: null, applies: new Set(['urn:g:data']), appliesCapped: true };
  const back = lensFromJson(JSON.parse(JSON.stringify(lensToJson(lens))));
  assert.deepEqual(back, lens);
  const box = new Map<string, string>();
  const store = { getItem: (k: string) => box.get(k) ?? null, setItem: (k: string, v: string) => { box.set(k, v); }, removeItem: (k: string) => { box.delete(k); } };
  writeLens(lens, store);
  assert.deepEqual(readLens(store), lens);
  writeLens(null, store);
  assert.equal(readLens(store), null, 'taking the lens off forgets it');
  assert.equal(lensFromJson({ shapes: 3 }), null);
  store.setItem('pgrdf.lens', '{not json');
  assert.equal(readLens(store), null);
});

test('the line says when the lens judges the level', async () => {
  const { lensJudges } = await import('../src/graph/lens.js');
  const targets = new Set([`${FOAF}Person`]);
  assert.equal(lensJudges({ kind: 'class', cls: `${FOAF}Person` }, { nodes: [], edges: [] }, targets), "the lens's shapes judge each");
  assert.equal(lensJudges({ kind: 'class', cls: `${FOAF}Agent` }, { nodes: [], edges: [] }, targets), null);
  const m = iriModel('urn:g', 'urn:ada', [{ p: T, o: `${FOAF}Person` }], [], '');
  assert.equal(lensJudges({ kind: 'iri', iri: 'urn:ada' }, m, targets), "the lens's shapes judge it");
  assert.equal(lensJudges({ kind: 'iri', iri: 'urn:ada' }, m, new Set(['urn:ada'])), "the lens's shapes judge it", 'a node target by name');
  assert.equal(lensJudges({ kind: 'schema' }, m, targets), null);
  assert.equal(lensJudges({ kind: 'class', cls: `${FOAF}Person` }, m, new Set()), null);
});

test('drawn rows: a link is dashed when the shapes ask its predicate of its subject', async () => {
  const { rowsModel } = await import('../src/graph/drill.js');
  const links = new Map([[`${FOAF}Person ${FOAF}name`, ['minCount 1']], [`urn:bob ${FOAF}age`, ['maxCount 1']]]);
  const cols = [{ v: 's' }, { v: 'p' }, { v: 'o' }];
  const rows = [
    ['urn:alice', T, `${FOAF}Person`],
    ['urn:alice', `${FOAF}name`, 'Alice'],
    ['urn:carol', `${FOAF}name`, 'Carol'],
    ['urn:bob', `${FOAF}age`, '40'],
  ];
  const m = rowsModel(cols, rows, 'test');
  const marked = lensEdges(m, links);
  const by = (from: string, p: string) => m.edges.find((e: any) => e.from === `t:${from}` && e.p === p)?.id;
  assert.deepEqual(marked.get(by('urn:alice', `${FOAF}name`)), ['foaf:name: minCount 1'], 'alice is a Person by her own rdf:type row');
  assert.equal(marked.has(by('urn:carol', `${FOAF}name`)), false, 'carol has no type in these rows: not claimed');
  assert.deepEqual(marked.get(by('urn:bob', `${FOAF}age`)), ['foaf:age: maxCount 1'], 'bob is a node target by name');
  assert.equal(marked.size, 2);
});

test("an expanded term's classes kept as tags on its box count for the lens's links, as rdf:type lines do", async () => {
  const { lensEdges } = await import('../src/graph/lens.js');
  const links = new Map([[`${FOAF}Person ${FOAF}knows`, ['nodeKind sh:IRI']]]);
  const model = {
    nodes: [{ id: 't:urn:bob', tags: [`${FOAF}Person`] }, { id: 't:urn:carol' }],
    edges: [{ id: 'e1', from: 't:urn:bob', to: 't:urn:carol', p: `${FOAF}knows` }, { id: 'e2', from: 't:urn:carol', to: 't:urn:bob', p: `${FOAF}knows` }],
  };
  const out = lensEdges(model, links);
  assert.deepEqual([...out.keys()], ['e1'], 'bob is typed by his tags; carol is not typed at all');
});
