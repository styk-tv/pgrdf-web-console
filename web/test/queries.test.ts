import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { HEAVY_ABOVE, byKey, forSelection, templates } from '../src/lib/queries.js';
// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { queryForm } from '../src/lib/lib.js';

type Template = {
  key: string; label: string; why: string; scope: string; slots: string[]; heavy: boolean; limit: number; vars: string[];
  sparql: (args: object) => string | null;
};
type Item = Omit<Template, 'sparql'> & { sparql: string; description: string; warning?: string };

const G = 'http://example.org/demo/data';
const NODE = 'http://xmlns.com/foaf/0.1/Person';
const all = templates as Template[];
const args = { graph: G, node: NODE, class: NODE };

test('the catalogue has at least ten templates, each fully described, with unique keys', () => {
  assert.ok(all.length >= 10);
  assert.equal(new Set(all.map((t) => t.key)).size, all.length);
  for (const t of all) {
    assert.ok(t.label && t.why && !t.why.includes('\n'), t.key);
    assert.ok(['graph', 'node', 'class'].includes(t.scope), t.key);
    assert.deepEqual(t.slots, t.scope === 'graph' ? ['graph'] : ['graph', t.scope], t.key);
    assert.equal(typeof t.heavy, 'boolean', t.key);
    assert.ok(Number.isInteger(t.limit) && t.limit > 0 && t.limit <= 500, t.key);
    assert.ok(t.vars.length > 0, t.key);
  }
});

test('every template is one SELECT, scoped to the graph, with the LIMIT it declares', () => {
  for (const t of all) {
    const q = t.sparql(args);
    assert.equal(typeof q, 'string', t.key);
    assert.equal(queryForm(q), 'select', t.key);
    assert.ok(q!.includes(`GRAPH <${G}> {`), `${t.key} is scoped to the graph`);
    assert.equal(q!.split('GRAPH').length - 1, 1, `${t.key} reads one graph only`);
    assert.ok(q!.trimEnd().endsWith(`LIMIT ${t.limit}`), `${t.key} ends with its LIMIT`);
    assert.equal(q!.split('{').length, q!.split('}').length, `${t.key} has balanced braces`);
    for (const v of t.vars) assert.ok(q!.includes(`?${v}`), `${t.key} names ?${v}`);
    for (const line of q!.split('\n').slice(0, -1)) assert.match(line, /^PREFIX \w+: <[^>]+>$/, t.key);
  }
});

test('node and class templates put the selected IRI in the query; graph templates do not need one', () => {
  for (const t of all) {
    const q = t.sparql(args)!;
    if (t.scope === 'graph') assert.ok(!q.includes(`<${NODE}>`), t.key);
    else assert.ok(q.includes(`<${NODE}>`), t.key);
    if (t.scope === 'graph') assert.equal(typeof t.sparql({ graph: G }), 'string', t.key);
  }
});

test('a slot that is missing or cannot be written in SPARQL refuses the whole template', () => {
  const bad = ['http://example.org/a b', 'urn:x>', 'urn:x{y}', '', 'urn:"q"', 'urn:x\\y'];
  for (const t of all) {
    for (const b of bad) assert.equal(t.sparql({ ...args, graph: b }), null, `${t.key} graph ${b}`);
    if (t.scope !== 'graph') {
      assert.equal(t.sparql({ graph: G }), null, `${t.key} without its ${t.scope}`);
      for (const b of bad) assert.equal(t.sparql({ ...args, [t.scope]: b }), null, `${t.key} ${t.scope} ${b}`);
    }
  }
  assert.equal(byKey('browse').sparql(null), null);
  assert.equal(byKey('browse').sparql(undefined), null);
});

test('the whole-graph reads are the ones marked heavy', () => {
  assert.deepEqual(all.filter((t) => t.heavy).map((t) => t.key).sort(),
    ['class-predicates', 'classes', 'count', 'datatypes', 'languages', 'predicates', 'untyped']);
  assert.equal(HEAVY_ABOVE, 2_000_000);
});

test('with only a graph selected, its reads come in order and the first four are the key bindings', () => {
  const items = forSelection({ graphIri: G }) as Item[];
  assert.deepEqual(items.slice(0, 4).map((i) => i.key), ['browse', 'classes', 'predicates', 'declared-classes']);
  assert.ok(items.every((i) => i.scope === 'graph'));
  assert.equal(items.length, all.filter((t) => t.scope === 'graph').length);
});

test('a selected class brings its reads to the front, a selected node brings its reads before those', () => {
  const cls = (forSelection({ graphIri: G, classIri: NODE }) as Item[]).map((i) => i.key);
  assert.deepEqual(cls.slice(0, 4), ['instances', 'class-predicates', 'browse', 'classes']);
  const node = (forSelection({ graphIri: G, nodeIri: NODE }) as Item[]).map((i) => i.key);
  assert.deepEqual(node.slice(0, 4), ['outbound', 'inbound', 'labels', 'browse']);
  const both = (forSelection({ graphIri: G, nodeIri: NODE, classIri: NODE }) as Item[]).map((i) => i.key);
  assert.deepEqual(both.slice(0, 5), ['outbound', 'inbound', 'labels', 'instances', 'class-predicates']);
});

test('the items are ready to run, shaped like the workbench quick queries', () => {
  for (const i of forSelection({ graphIri: G, nodeIri: NODE, classIri: NODE }) as Item[]) {
    assert.equal(typeof i.sparql, 'string');
    assert.equal(i.description, i.why);
    assert.equal(i.sparql, byKey(i.key).sparql(args));
  }
});

test('an unsafe selection drops only what it would fill, and an unsafe graph drops everything', () => {
  const keys = (forSelection({ graphIri: G, nodeIri: 'urn:a b', classIri: 'urn:<c>' }) as Item[]).map((i) => i.key);
  assert.ok(keys.every((k) => byKey(k).scope === 'graph'));
  assert.deepEqual(forSelection({ graphIri: 'urn:a b', nodeIri: NODE }), []);
  assert.deepEqual(forSelection({}), []);
  assert.deepEqual(forSelection(), []);
});

test('on a graph above the threshold the heavy reads carry a warning and the light ones do not', () => {
  const big = forSelection({ graphIri: G, nodeIri: NODE, classIri: NODE, triples: 11_944_476 }) as Item[];
  for (const i of big) {
    if (i.heavy) assert.equal(i.warning, 'reads all 11,944,476 triples of the graph', i.key);
    else assert.equal(i.warning, undefined, i.key);
  }
  for (const i of forSelection({ graphIri: G, triples: 631 }) as Item[]) assert.equal(i.warning, undefined);
});
