import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectionName, holdsWords, stateWords, lastCheckWords, recordTypes, homeRows, homeGroups, narrowGroups } from '../src/records/collections.js';
import { HOME_READS } from '../src/records/sparql.js';
import { NEVER_SAY } from '../src/lib/meaning.js';

test('a collection is named by its main ontology, in English or untagged, else by its identifier', () => {
  const dcat = ['da', 'ja', 'en', 'fr'].map((lang) => ({ o: 'http://www.w3.org/ns/dcat', t: lang === 'en' ? 'The data catalog vocabulary' : `t-${lang}`, lang, via: 'title' as const }));
  assert.deepEqual(collectionName('https://www.w3.org/ns/dcat', dcat), { name: 'The data catalog vocabulary', from: 'title' });
  const prov = [{ o: 'http://www.w3.org/ns/prov-aq#', t: 'PROV Access and Query Ontology', lang: 'en', via: 'label' as const }, { o: 'http://www.w3.org/ns/prov#' }];
  assert.deepEqual(collectionName('https://www.w3.org/ns/prov.ttl', prov), { name: 'prov.ttl', from: 'identifier' });
  assert.deepEqual(collectionName('http://example.org/demo/data', []), { name: 'data', from: 'identifier' });
  assert.equal(collectionName('urn:x:core.ttl', [{ o: 'urn:o', t: 'Core', lang: '', via: 'dc' }]).name, 'Core');
});

test('what a collection holds, in words; nothing claimed that was not read', () => {
  assert.deepEqual(holdsWords({ asserted: 900, types: 59, fields: 64, rules: 0, ruleTypes: 0 }, null), ['a vocabulary: 59 types, 64 fields']);
  assert.deepEqual(holdsWords({ asserted: 9, types: 0, fields: 0, rules: 2, ruleTypes: 1 }, null), ['rules for 1 type']);
  assert.deepEqual(holdsWords({ asserted: 9, types: 0, fields: 0, rules: 3, ruleTypes: 0 }, null), ['rules (3), aimed at named records']);
  assert.deepEqual(holdsWords({ asserted: 12e6, types: 0, fields: 0, rules: 0, ruleTypes: 0 }, null), ['records: not counted yet']);
  assert.deepEqual(holdsWords({ asserted: 0, types: 0, fields: 0, rules: 0, ruleTypes: 0 }, null), ['holds nothing yet']);
  const summary = { state: 'stale', rows: [{ iri: 'http://www.w3.org/2002/07/owl#Class', n: 59 }, { iri: 'urn:t#Route', n: 102800 }, { iri: 'urn:t#Stop', n: 9 }] };
  assert.deepEqual(holdsWords({ asserted: 6e6, types: 0, fields: 0, rules: 0, ruleTypes: 0 }, summary), ['records: 102,800 Route and 1 more type (counted before the last change)']);
});

test('record types leave out the vocabulary\'s own bookkeeping', () => {
  const rows = [{ iri: 'http://www.w3.org/2002/07/owl#Class', n: 59 }, { iri: 'http://www.w3.org/2004/02/skos/core#Concept', n: 4 }, { iri: 'http://www.w3.org/ns/shacl#NodeShape', n: 2 }];
  assert.deepEqual(recordTypes(rows).map((r) => r.n), [4]);
});

test('state and last check say their scope', () => {
  assert.equal(stateWords({ asserted: 5, inferred: 0, materialization: 'never', locked: false }), 'loaded');
  assert.equal(stateWords({ asserted: 5, inferred: 6, materialization: 'current', locked: false }), 'loaded · 6 derived facts, still current');
  assert.equal(stateWords({ asserted: 5, inferred: 6, materialization: 'stale', locked: false }), 'loaded · 6 derived facts, out of date: the data changed since');
  assert.equal(stateWords({ asserted: 5, inferred: 0, materialization: 'never', locked: true }), 'sealed');
  assert.equal(lastCheckWords(null, String), 'not checked yet');
  const now = Date.parse('2026-12-21T12:00:00Z');
  assert.match(lastCheckWords({ conforms: false, results: 3, at: '2026-12-19T12:00:00Z', other_iri: 'urn:s', materialization: 'never' }, () => 'demo rules', now), /^last check: against demo rules · .+ · 3 results to look at · derived facts not worked out then · records checked: not recorded$/);
});

test('a refused read leaves its part out and says so once', () => {
  const rows = homeRows([{ iri: 'urn:a', asserted: 3, inferred: 0, materialization: 'never', locked: false }], { types: { error: 'timed out' }, ontologies: [] }, new Map());
  assert.equal(rows[0].missing.length, 1);
  assert.match(rows[0].missing[0], /not read \(timed out\)$/);
});

test('groups follow the catalog\'s namespaces; small groups start open', () => {
  const gs = ['urn:p:a', 'urn:p:b', 'https://x.org/one'].map((iri) => ({ iri, asserted: 1, inferred: 0, materialization: 'never', locked: false }));
  const groups = homeGroups(homeRows(gs, {}, new Map()));
  assert.deepEqual(groups.map((g) => [g.label, g.rows.length, g.open]), [['urn:p:', 2, true], ['others', 1, true]]);
});

test('every home read names its graph and uses no OPTIONAL or VALUES', () => {
  assert.equal(HOME_READS.length, 12);
  for (const r of HOME_READS) {
    assert.match(r.query, /GRAPH \?g \{/, r.key);
    assert.doesNotMatch(r.query, /OPTIONAL|VALUES/, r.key);
    for (const w of NEVER_SAY) assert.doesNotMatch(r.what.toLowerCase(), new RegExp(`\\b${w}\\b`), `${r.key}: ${w}`);
  }
});

test('a short or numeric identifier end keeps the part before it, so it reads as a name', () => {
  assert.equal(collectionName('urn:x:predict:390', []).name, 'predict 390');
  assert.equal(collectionName('urn:x:world:c1', []).name, 'world c1');
  assert.equal(collectionName('urn:x:atlas:0.8', []).name, 'atlas 0.8');
  assert.equal(collectionName('http://example.org/demo/data', []).name, 'data');
  assert.equal(collectionName('urn:x:choices', []).name, 'choices');
});

test('narrowing keeps each collection in the group it has in the whole list', () => {
  const row = (iri: string, name: string) => ({ iri, name });
  const groups = homeGroups([row('http://e.org/demo/data', 'data'), row('http://e.org/demo/shapes', 'shapes'), row('urn:z', 'zed')] as any);
  const narrowed = narrowGroups(groups, 'demo/data');
  assert.equal(narrowed.length, 1);
  assert.equal(narrowed[0].label, 'http://e.org/demo/');
  assert.deepEqual(narrowed[0].rows.map((r: any) => r.name), ['data']);
  assert.deepEqual(narrowGroups(groups, '  ').map((g) => g.rows.length), groups.map((g) => g.rows.length));
  assert.equal(narrowGroups(groups, 'ZED')[0].rows[0].name, 'zed');
});

test('a summary cut at its biggest types never claims what lies past the cut', () => {
  const owl = (n: number) => ({ iri: 'http://www.w3.org/2002/07/owl#Class', n });
  const c = { asserted: 900, types: 0, fields: 0, rules: 0, ruleTypes: 0 };
  assert.deepEqual(holdsWords(c, { state: 'cached', cut: true, rows: [{ iri: 'urn:x#Person', n: 3 }, owl(2)] }), ['records: 3 Person and more types']);
  assert.deepEqual(holdsWords(c, { state: 'cached', cut: true, rows: [owl(9), owl(8)] }), ['records: not counted yet']);
  assert.deepEqual(holdsWords(c, { state: 'cached', rows: [owl(9)] }), ['no records counted']);
});

test('a field typed twice counts once', () => {
  const g = 'https://www.w3.org/ns/dcat';
  const reads = {
    datatypeFields: [{ g, n: '10' }], linkFields: [{ g, n: '29' }], plainFields: [{ g, n: '37' }], fieldsTypedTwice: [{ g, n: '37' }],
    types: [{ g, n: '10' }],
  };
  assert.deepEqual(homeRows([{ iri: g, asserted: 1695 }], reads)[0].holds, ['a vocabulary: 10 types, 39 fields']);
});

test('a type aimed at by a rule and carrying its own rules counts once', () => {
  const g = 'urn:s';
  const reads = {
    rules: [{ g, n: '3' }],
    ruleTypes: [{ g, c: 'urn:A' }, { g, c: 'urn:B' }, { g: 'urn:other', c: 'urn:C' }],
    ruleTypesImplicit: [{ g, c: 'urn:A' }],
  };
  assert.deepEqual(homeRows([{ iri: g, asserted: 30 }], reads)[0].holds, ['rules for 2 types']);
});

test('collectionNames names every collection from the home reads, the same as its home row', async () => {
  const { collectionNames } = await import('../src/records/collections.js');
  const graphs = [{ iri: 'https://www.w3.org/ns/dcat', asserted: 1 }, { iri: 'urn:x:core.ttl', asserted: 1 }];
  const reads = {
    ontologies: [{ g: 'https://www.w3.org/ns/dcat', o: 'https://www.w3.org/ns/dcat', t: 'The data catalog vocabulary', lang: 'en' }],
    dcTitles: [{ g: 'urn:x:core.ttl', o: 'urn:o', t: 'Core', lang: '' }],
  };
  const names = collectionNames(graphs, reads);
  assert.equal(names.get('https://www.w3.org/ns/dcat').name, 'The data catalog vocabulary');
  assert.equal(names.get('urn:x:core.ttl').name, 'Core');
  assert.deepEqual(homeRows(graphs, reads).map((r) => r.name), [...names.values()].map((n) => n.name));
  assert.equal(collectionNames(null).size, 0);
});
