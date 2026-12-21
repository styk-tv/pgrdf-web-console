import { test } from 'node:test';
import assert from 'node:assert/strict';
import { searchText, searchGroups, searchFooter } from '../src/records/search.js';
import { searchReads } from '../src/records/sparql.js';

const OWL = 'http://www.w3.org/2002/07/owl#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const PROV = 'http://www.w3.org/ns/prov#';
const P = 'https://www.w3.org/ns/prov.ttl';
const PO = 'https://www.w3.org/ns/prov-o.ttl';

test('what is searched: lower case, only letters, digits, spaces and - _ . \', at least 3 of them', () => {
  assert.equal(searchText('Ac"ti}v\\ity\n'), 'activity');
  assert.equal(searchText("o'brien"), "o\\'brien");
  assert.equal(searchText('ab'), null);
  assert.equal(searchText('  a"b  '), null);
  assert.equal(searchText('Data   Set'), 'data set');
  assert.equal(searchText('Größe'), 'größe');
});

test('the search reads every collection: names equal to it, names and definitions holding it; then what kind each term is', () => {
  const reads = searchReads('activity');
  assert.deepEqual(reads.map((r: any) => r.key), ['exact', 'names', 'definitions']);
  for (const r of reads) { assert.match(r.query, /GRAPH \?g/); assert.match(r.query, /LIMIT 50/); }
  assert.match(reads[0].query, /LCASE\(STR\(\?t\)\) = "activity"/);
  assert.match(reads[1].query, /CONTAINS\(LCASE\(STR\(\?t\)\), "activity"\)/);
  assert.match(reads[1].query, /rdf-schema#label/);
  assert.doesNotMatch(reads[1].query, /rdf-schema#comment/);
  assert.match(reads[2].query, /rdf-schema#comment/);
  const four = searchReads('activity', [`${PROV}Activity`, 'b0a1', 'x>y']);
  assert.deepEqual(four.map((r: any) => r.key), ['exact', 'names', 'definitions', 'kinds']);
  assert.match(four[3].query, new RegExp(`\\?s IN \\(<${PROV.replace(/[.#/]/g, '\\$&')}Activity>\\)`));
  assert.equal(searchReads(null as any).length, 0);
});

test('a name equal to what was searched comes first', () => {
  const words = [
    { g: P, s: 'urn:a', p: `${RDFS}label`, t: 'Account activity', lang: '' },
    { g: P, s: 'urn:b', p: `${RDFS}label`, t: 'Activity', lang: '' },
  ];
  assert.deepEqual(searchGroups(words, [], new Map(), 'activity')[0].hits.map((h: any) => h.name), ['Activity', 'Account activity']);
});

test('hits grouped as types, fields and links, other words; each term once per collection', () => {
  const words = [
    { g: P, s: `${PROV}Activity`, p: `${RDFS}label`, t: 'Activity', lang: '' },
    { g: P, s: `${PROV}Activity`, p: `${RDFS}comment`, t: 'An activity is something that occurs over a period of time.', lang: '' },
    { g: PO, s: `${PROV}Activity`, p: `${RDFS}label`, t: 'Activity', lang: 'en' },
    { g: P, s: `${PROV}wasInformedBy`, p: `${PROV}definition`, t: 'Communication is the exchange of an entity by two activities.', lang: '' },
    { g: P, s: `${PROV}activity`, p: `${SKOS}prefLabel`, t: 'activity', lang: '' },
    { g: P, s: 'urn:other', p: `${RDFS}label`, t: 'Activity log', lang: '' },
    { g: P, s: 'b0a1c2', p: `${RDFS}label`, t: 'activity of a nested detail', lang: '' },
  ];
  const kinds = [
    { g: P, s: `${PROV}Activity`, k: `${OWL}Class` },
    { g: PO, s: `${PROV}Activity`, k: `${OWL}Class` },
    { g: P, s: `${PROV}wasInformedBy`, k: `${OWL}ObjectProperty` },
    { g: P, s: `${PROV}activity`, k: `${OWL}ObjectProperty` },
  ];
  const names = new Map([[P, 'PROV'], [PO, 'PROV-O']]);
  const groups = searchGroups(words, kinds, names);
  assert.deepEqual(groups.map((g: any) => g.label), ['types', 'fields and links', 'other words']);
  assert.deepEqual(groups[0].hits.map((h: any) => [h.collectionName, h.name, h.where]), [['PROV', 'Activity', 'name'], ['PROV-O', 'Activity', 'name']]);
  assert.deepEqual(groups[1].hits.map((h: any) => [h.name, h.where]), [['activity', 'name'], ['was informed by', 'definition']]);
  assert.equal(groups[1].hits[1].text, 'Communication is the exchange of an entity by two activities.');
  assert.deepEqual(groups[2].hits.map((h: any) => h.name), ['Activity log']);
  assert.equal(groups[0].hits[0].kind, 'type');
  assert.equal(groups[1].hits[0].kind, 'field');
});

test('a group with no hits is left out', () => {
  assert.deepEqual(searchGroups([], [], new Map()), []);
});

test('the line under the search says what was searched, how long it took, and whether more may exist', () => {
  assert.equal(searchFooter({ collections: 151, ms: 870, shown: 12, rows: 50 }), 'searched all 151 collections · 0.87 s · 12 shown (more may exist)');
  assert.equal(searchFooter({ collections: 151, ms: 40, shown: 3, rows: 4 }), 'searched all 151 collections · 0.04 s · 3 shown');
  assert.equal(searchFooter({ collections: 151, ms: 560, shown: 0, rows: 0 }), 'nothing found in all 151 collections · 0.56 s');
});

test('a definition hit shows the sentence that holds the word searched', () => {
  const words = [{ g: P, s: 'urn:x', p: `${RDFS}comment`, t: 'A thing in the world. It records activities as they happen.', lang: '' }];
  assert.equal(searchGroups(words, [], new Map(), 'activities')[0].hits[0].text, 'It records activities as they happen.');
  assert.equal(searchGroups(words, [], new Map())[0].hits[0].text, 'A thing in the world.');
});

import { currentAnswer, firstHit } from '../src/records/search.js';

test('an answer is shown and acted on only for the text it was read for', () => {
  const hit = { iri: 'urn:Activity', collection: 'urn:g', kind: 'type' };
  const answer = { for: 'activity', groups: [{ label: 'types', hits: [hit] }], footer: '' };
  assert.equal(currentAnswer(answer, 'distribution'), null, 'the earlier search is not this one');
  assert.equal(currentAnswer(answer, 'activity'), answer);
  assert.equal(currentAnswer(null, 'activity'), null);
  assert.equal(firstHit(currentAnswer(answer, 'distribution')), null, '↵ waits for this search');
  assert.equal(firstHit(currentAnswer(answer, 'activity')), hit);
  assert.equal(firstHit({ for: 'x', error: 'boom' }), null);
  assert.equal(firstHit({ for: 'x', groups: [] }), null);
});

test('words in scripts with combining marks keep their marks', () => {
  assert.equal(searchText('नमस्ते'), 'नमस्ते');
  assert.equal(searchText('café'), 'café');
});
