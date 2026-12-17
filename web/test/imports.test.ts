import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { importsFrom, importsQueries, sameName } from '../src/graph/imports.js';

const graphs = [
  'https://example.org/onto/core.ttl',
  'https://example.org/onto/edges.ttl',
  'https://www.w3.org/ns/prov.ttl',
  'urn:data:one',
];

test('the queries read every graph and name the graph each row came from', () => {
  for (const q of Object.values(importsQueries) as string[]) {
    assert.match(q, /GRAPH \?g/);
    assert.match(q, /LIMIT \d+/);
  }
});

test('names compare without scheme, extension or trailing separator', () => {
  assert.equal(sameName('https://www.w3.org/ns/prov.ttl'), sameName('http://www.w3.org/ns/prov'));
  assert.equal(sameName('https://example.org/onto/'), sameName('http://example.org/onto#'));
  assert.notEqual(sameName('https://example.org/onto/core'), sameName('https://example.org/onto/edges'));
});

test('an import resolves through the ontology a graph declares, then through graph names', () => {
  const ontologies = [{ g: 'https://example.org/onto/core.ttl', ont: 'https://example.org/onto/' }];
  const imports = [
    { g: 'https://example.org/onto/edges.ttl', o: 'https://example.org/onto/' },
    { g: 'https://example.org/onto/core.ttl', o: 'http://www.w3.org/ns/prov' },
    { g: 'https://example.org/onto/core.ttl', o: 'http://purl.obolibrary.org/obo/bfo.owl' },
  ];
  const { pairs, outside } = importsFrom(imports, ontologies, graphs);
  assert.deepEqual(pairs, [
    { from: 'https://example.org/onto/edges.ttl', to: 'https://example.org/onto/core.ttl' },
    { from: 'https://example.org/onto/core.ttl', to: 'https://www.w3.org/ns/prov.ttl' },
  ]);
  assert.equal(outside, 1);
});

test('self-imports, repeats and graphs not held here are dropped', () => {
  const ontologies = [{ g: 'https://example.org/onto/core.ttl', ont: 'https://example.org/onto/' }, { g: 'urn:gone', ont: 'urn:gone-ont' }];
  const imports = [
    { g: 'https://example.org/onto/core.ttl', o: 'https://example.org/onto#' },
    { g: 'https://example.org/onto/edges.ttl', o: 'https://example.org/onto/' },
    { g: 'https://example.org/onto/edges.ttl', o: 'http://example.org/onto' },
    { g: 'urn:not-held', o: 'https://example.org/onto/' },
    { g: 'urn:data:one', o: 'urn:gone-ont' },
  ];
  const { pairs, outside } = importsFrom(imports, ontologies, graphs);
  assert.deepEqual(pairs, [{ from: 'https://example.org/onto/edges.ttl', to: 'https://example.org/onto/core.ttl' }]);
  assert.equal(outside, 1, 'an ontology declared only in a graph not held here is outside');
  assert.deepEqual(importsFrom(null, null, graphs), { pairs: [], outside: 0 });
});

// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { catalogModel } from '../src/graph/model.js';

const G = (iri: string) => ({ iri, asserted: 10, inferred: 0, state: 'ingested', materialization: 'never', locked: false });
// Two namespaces of two graphs each (both start open), and a big one that starts closed.
const catalog = [
  G('urn:a:one'), G('urn:a:two'), G('urn:b:one'), G('urn:b:two'),
  ...Array.from({ length: 14 }, (_, i) => G(`urn:big:g${i}`)),
];
const impEdges = (m: { edges: { kind?: string; from: string; to: string; soft?: boolean }[] }) =>
  m.edges.filter((e) => e.kind === 'imports').map((e) => `${e.from} > ${e.to}${e.soft ? '' : ' (pulls)'}`);

test('the catalog draws an import between two graphs on show as a soft edge', () => {
  const m = catalogModel(catalog, null, new Set(), new Set(), null, [{ from: 'urn:a:one', to: 'urn:b:two' }]);
  assert.deepEqual(impEdges(m), ['g:urn:a:one > g:urn:b:two']);
});

test('a graph inside a closed namespace is stood in for by the namespace, once', () => {
  const imports = [{ from: 'urn:a:one', to: 'urn:big:g1' }, { from: 'urn:a:one', to: 'urn:big:g2' }, { from: 'urn:big:g3', to: 'urn:big:g4' }];
  const m = catalogModel(catalog, null, new Set(), new Set(), null, imports);
  assert.deepEqual(impEdges(m), ['g:urn:a:one > ns:urn:big:'], 'two imports into the closed namespace draw once; one inside it draws nothing');
  const open = catalogModel(catalog, null, new Set(['urn:big:']), new Set(), null, imports);
  assert.deepEqual(impEdges(open).sort(), ['g:urn:a:one > g:urn:big:g1', 'g:urn:a:one > g:urn:big:g2', 'g:urn:big:g3 > g:urn:big:g4']);
});

test('imports arriving change the model key, so the stage draws them', () => {
  const before = catalogModel(catalog, null);
  const after = catalogModel(catalog, null, new Set(), new Set(), null, [{ from: 'urn:a:one', to: 'urn:b:two' }]);
  assert.notEqual(before.key, after.key);
  assert.deepEqual(impEdges(before), []);
});
