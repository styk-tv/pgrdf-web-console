import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { abbreviate, compactCount, fullCount, lifecycleRail, matches, shortenMiddle, untilSelectionRests } from '../src/lib/lib.js';

test('a count is shown short in the list and in full in the pane', () => {
  assert.deepEqual([0, 30, 999, 1200, 1204880, 11944476].map(compactCount), ['0', '30', '999', '1.2K', '1.2M', '12M']);
  assert.equal(fullCount(1204880), '1,204,880');
});

test('a long name is cut in the middle, keeping its start and its end', () => {
  assert.equal(shortenMiddle('urn:short', 20), 'urn:short');
  const cut = shortenMiddle('urn:example:catalog:with:a:very:long:name:2026', 24);
  assert.equal(cut.length, 24);
  assert.ok(cut.startsWith('urn:example:') && cut.endsWith(':2026') && cut.includes('…'));
});

test('a term in a well-known namespace is shown with its usual prefix', () => {
  assert.equal(abbreviate('http://www.w3.org/1999/02/22-rdf-syntax-ns#type'), 'rdf:type');
  assert.equal(abbreviate('http://xmlns.com/foaf/0.1/Person'), 'foaf:Person');
  assert.equal(abbreviate('http://www.w3.org/ns/shacl#NodeShape'), 'sh:NodeShape');
  assert.equal(abbreviate('http://example.org/alice'), 'http://example.org/alice');
  assert.equal(abbreviate('Alice'), 'Alice');
});

test('the filter matches any part of a name, whatever the case, and every word must match', () => {
  assert.equal(matches('urn:example:Catalog:2026', 'catalog'), true);
  assert.equal(matches('urn:example:Catalog:2026', 'cat 2026'), true);
  assert.equal(matches('urn:example:Catalog:2026', 'cat 2025'), false);
  assert.equal(matches('urn:example:Catalog:2026', '  '), true);
});

const row = (over: object) => ({ asserted: 10, inferred: 0, state: 'ingested', materialization: 'never', locked: false, ...over });

test('the lifecycle rail has the four steps in order', () => {
  assert.deepEqual(lifecycleRail(row({})).map((s: { step: string }) => s.step), ['import', 'materialize', 'validate', 'lock']);
});

test('a freshly imported graph has only its first step done', () => {
  assert.deepEqual(lifecycleRail(row({})).map((s: { mark: string }) => s.mark), ['done', 'open', 'open', 'open']);
  assert.equal(lifecycleRail(row({}))[1].note, 'never');
});

test('materialization shows the engine\'s own word: current is done, stale is half done', () => {
  assert.deepEqual(lifecycleRail(row({ materialization: 'current' }))[1], { step: 'materialize', mark: 'done', note: 'current' });
  assert.deepEqual(lifecycleRail(row({ materialization: 'stale' }))[1], { step: 'materialize', mark: 'half', note: 'stale' });
});

test('validated and locked graphs show those steps done', () => {
  assert.equal(lifecycleRail(row({ state: 'validated' }))[2].mark, 'done');
  const locked = lifecycleRail(row({ state: 'locked', locked: true }));
  assert.deepEqual([locked[2].mark, locked[3].mark], ['done', 'done']);
});

test('a graph the ledger does not know says so, and an engine lock still shows', () => {
  const rail = lifecycleRail(row({ state: 'untracked', locked: true }));
  assert.equal(rail[2].note, 'not recorded by this door');
  assert.equal(rail[3].mark, 'done');
  assert.equal(lifecycleRail(row({ state: 'untracked', asserted: 0 }))[0].mark, 'open');
});

test('on a read-only door the rail shows engine facts and says the rest is not tracked', () => {
  const rail = lifecycleRail(row({ state: 'read-only', materialization: 'current' }));
  assert.equal(rail[1].mark, 'done');
  assert.equal(rail[2].note, 'not tracked on a read-only door');
});

test('work that waits for the selection to rest starts once, after the last move', async () => {
  const ran: string[] = [];
  const rest = untilSelectionRests(15);
  rest(() => ran.push('a'));
  rest(() => ran.push('b'));
  await new Promise((r) => setTimeout(r, 5));
  rest(() => ran.push('c'));
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(ran, ['c']);
});

test('resting work can be called off', async () => {
  const ran: string[] = [];
  const rest = untilSelectionRests(10);
  rest(() => ran.push('a'));
  rest.cancel();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(ran, []);
});

// ── helpers for the workbench ───────────────────────────────────────────────
// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { groupGraphs, outcomeLine, queryForm, quickQueries, resultTable, sparqlSafe } from '../src/lib/lib.js';

test('the form of a query is read from its first keyword, past prefixes and comments', () => {
  assert.equal(queryForm('SELECT ?s WHERE { ?s ?p ?o }'), 'select');
  assert.equal(queryForm('ask { ?s ?p ?o }'), 'select');
  assert.equal(queryForm('PREFIX ex: <http://example.org/>\nCONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }'), 'construct');
  assert.equal(queryForm('# what is it\n  describe <urn:a>'), 'describe');
  assert.equal(queryForm('BASE <http://x/>\nPREFIX a: <b>\nDESCRIBE <c>'), 'describe');
});

test('bindings become a table, columns in the order the query named them', () => {
  const t = resultTable([{ o: 'Alice', p: 'http://xmlns.com/foaf/0.1/name', s: 'http://example.org/alice' }], ['s', 'p', 'o']);
  assert.deepEqual(t.cols, [{ v: 's', label: 's', type: 'iri' }, { v: 'p', label: 'p', type: 'iri' }, { v: 'o', label: 'o', type: 'literal' }]);
  assert.deepEqual(t.rows, [['http://example.org/alice', 'http://xmlns.com/foaf/0.1/name', 'Alice']]);
});

test('without the query\'s own order the columns are those of the rows; a missing value is empty', () => {
  const t = resultTable([{ b: 'urn:x', a: '1' }, { a: '2' }]);
  assert.deepEqual(t.cols.map((c: { v: string }) => c.v), ['a', 'b']);
  assert.deepEqual(t.rows, [['1', 'urn:x'], ['2', '']]);
});

test('a column is an IRI column only when every value in it is one', () => {
  const t = resultTable([{ x: 'urn:a' }, { x: 'plain' }]);
  assert.equal(t.cols[0].type, 'literal');
});

test('a CONSTRUCT answer, whose terms say their own kind, becomes the same table', () => {
  const t = resultTable([{ subject: { type: 'iri', value: 'urn:s' }, predicate: { type: 'iri', value: 'urn:p' }, object: { type: 'literal', value: 'v' } }]);
  assert.deepEqual(t.cols.map((c: { v: string; type: string }) => [c.v, c.type]), [['subject', 'iri'], ['predicate', 'iri'], ['object', 'literal']]);
  assert.deepEqual(t.rows, [['urn:s', 'urn:p', 'v']]);
});

test('an empty answer keeps the columns the query named', () => {
  assert.deepEqual(resultTable([], ['s']), { cols: [{ v: 's', label: 's', type: 'literal' }], rows: [] });
});

test('a graph name is safe for a query only if SPARQL can hold it between < and >', () => {
  assert.equal(sparqlSafe('urn:example:a'), true);
  for (const bad of ['', 'urn:a b', 'urn:a>', 'urn:"a"', 'a\nb']) assert.equal(sparqlSafe(bad), false, bad);
});

test('every graph gets the same quick queries, scoped to it', () => {
  const q = quickQueries('urn:example:a');
  assert.deepEqual(q.map((x: { key: string }) => x.key), ['browse', 'classes', 'predicates', 'count']);
  for (const x of q) assert.ok(x.sparql.includes('GRAPH <urn:example:a>'), x.key);
  assert.deepEqual(quickQueries('urn:bad name'), []);
});

test('the sidebar groups graphs by where they stand in the lifecycle, furthest first', () => {
  const g = (iri: string, state: string, locked = false) => ({ iri, state, locked, asserted: 1 });
  const groups = groupGraphs([g('urn:a', 'untracked'), g('urn:b', 'ingested'), g('urn:c', 'locked', true), g('urn:d', 'untracked', true), g('urn:e', 'validated')]);
  assert.deepEqual(groups.map((x: { key: string; title: string; graphs: Array<{ iri: string }> }) => [x.key, x.title, x.graphs.map((y) => y.iri)]),
    [['locked', 'Locked', ['urn:c', 'urn:d']], ['validated', 'Validated', ['urn:e']], ['ingested', 'Ingested', ['urn:b']], ['untracked', 'Untracked', ['urn:a']]]);
});

test('a refusal and a fault read differently in one line', () => {
  assert.equal(outcomeLine({ outcome: 'refusal', policy: 'unknown graph', message: 'no such graph', cure: 'check the IRI' }),
    'REFUSED · unknown graph: no such graph (cure: check the IRI)');
  assert.equal(outcomeLine({ outcome: 'refusal', class: 'insufficient_privilege', sqlstate: '42501', message: 'not yours' }),
    'REFUSED · insufficient_privilege · SQLSTATE 42501: not yours');
  assert.equal(outcomeLine({ outcome: 'fault', message: 'connect ECONNREFUSED' }), 'FAULT · no verdict was reached: connect ECONNREFUSED');
});

test('a variable the query used but did not return is not a column', () => {
  const t = resultTable([{ s: 'urn:a' }], ['s', 'c']);
  assert.deepEqual(t.cols.map((c: { v: string }) => c.v), ['s']);
});
