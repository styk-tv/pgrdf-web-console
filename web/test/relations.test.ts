import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relationsIndex, relationPairs, verdictOf, verdictWords, ago, judgedBy } from '../src/graph/relations.js';
import { lifecycle, catalogModel } from '../src/graph/model.js';
import { actLine, whoDid } from '../src/graph/history.jsx';

const data = {
  key: 9,
  graphs: [
    { iri: 'urn:d', verdict: { state: 'bad', conforms: false, results: 3, other_iri: 'urn:s', at: '2026-12-17T00:00:00Z' },
      relations: [{ kind: 'validated', other_iri: 'urn:s', state: 'bad', results: 3, at: '2026-12-17T00:00:00Z' }] },
    { iri: 'urn:e', verdict: { state: 'ok', conforms: true, results: 0, other_iri: 'urn:s' },
      relations: [{ kind: 'validated', other_iri: 'urn:s', state: 'ok' }, { kind: 'carved', other_iri: 'urn:d' }, { kind: 'copied', other_iri: 'urn:gone' }] },
    { iri: 'urn:s', verdict: null, relations: [] },
  ],
};

test('the engine verdict decides the light; the ledger only when the engine has none', () => {
  const idx = relationsIndex(data);
  assert.equal(lifecycle({ asserted: 5 }, verdictOf(idx, 'urn:d')), 'failing');
  assert.equal(lifecycle({ asserted: 5, state: 'validated' }, verdictOf(idx, 'urn:d')), 'failing');
  assert.equal(lifecycle({ asserted: 5 }, verdictOf(idx, 'urn:e')), 'validated');
  assert.equal(lifecycle({ asserted: 5 }, { state: 'unknown' }), 'judged');
  assert.equal(lifecycle({ asserted: 5, state: 'validated' }, verdictOf(idx, 'urn:s')), 'validated');
  assert.equal(lifecycle({ asserted: 5, locked: true }, verdictOf(idx, 'urn:d')), 'locked');
  assert.equal(verdictWords(verdictOf(idx, 'urn:d')), 'fails · 3 results');
  assert.equal(verdictWords(verdictOf(idx, 'urn:e')), 'conforms');
});

test('relation pairs: data → shapes, source → copy; graphs not held are left out', () => {
  const pairs = relationPairs(relationsIndex(data), ['urn:d', 'urn:e', 'urn:s']);
  assert.deepEqual(pairs.map((p) => `${p.kind}:${p.from}>${p.to}`).sort(), ['carved:urn:d>urn:e', 'validated:urn:d>urn:s', 'validated:urn:e>urn:s']);
  assert.equal(pairs.find((p) => p.from === 'urn:d' && p.kind === 'validated').state, 'bad');
});

test('the catalog draws verdict lines without pulling the layout, and the failing light', () => {
  const graphs = ['urn:d', 'urn:e', 'urn:s'].map((iri) => ({ iri, asserted: 10 }));
  const idx = relationsIndex(data);
  const verdicts = new Map([...idx].filter(([, g]) => g.verdict).map(([i, g]) => [i, g.verdict]));
  const m = catalogModel(graphs, null, new Set(), new Set(), null, [], { verdicts, relations: relationPairs(idx, graphs.map((g) => g.iri)) });
  const judged = m.edges.filter((e) => e.kind?.startsWith('judged'));
  assert.equal(judged.length, 2);
  assert.ok(judged.every((e) => e.soft && e.title));
  assert.ok(judged.some((e) => e.kind === 'judged bad'));
  assert.equal(m.nodes.find((n) => n.iri === 'urn:d').state, 'failing');
  const plain = catalogModel(graphs, null);
  assert.notEqual(plain.key, m.key);
});

test('history lines say what an act did and who did it', () => {
  assert.equal(actLine({ act: 'validate', detail: { conforms: false, results: 43, mode: 'pgrdf' } }), 'fails · 43 results · pgrdf');
  assert.equal(actLine({ act: 'validate', detail: { conforms: true } }), 'conforms');
  assert.match(actLine({ act: 'materialize', detail: { profile: 'owl-rl', inferred_written: 1200 } }), /owl-rl · 1\.2k inferred/i);
  assert.equal(whoDid({ declared: { agent: 'bot', application_name: 'app' } }), 'bot');
  assert.equal(whoDid({ declared: {}, verified: { acting_role: 'r' } }), 'r');
  assert.equal(ago('2026-12-17T00:00:00Z', Date.parse('2026-12-17T03:00:00Z')), '3 h ago');
  assert.equal(ago('nonsense'), '');
});

test('a busy graph marks its box, or the closed namespace that holds it, keeping the lens marks', async () => {
  const { busyMarks } = await import('../src/graph/relations.js');
  const nodes = [
    { id: 'g:urn:a:1', kind: 'graph', iri: 'urn:a:1' },
    { id: 'ns:urn:b:', kind: 'ns', ns: 'urn:b:', open: false },
    { id: 'ns:urn:c:', kind: 'ns', ns: 'urn:c:', open: true },
    { id: 'class:urn:a:1', kind: 'graph', role: 'class', iri: 'urn:a:1' },
  ];
  const busy = new Map([['urn:a:1', [{ act: 'validate' }]], ['urn:b:2', [{ act: 'load' }]], ['urn:c:3', [{ act: 'load' }]]]);
  const m = busyMarks(nodes, busy, new Map([['g:urn:a:1', 'lens-target']]));
  assert.equal(m.get('g:urn:a:1'), 'lens-target busy');
  assert.equal(m.get('ns:urn:b:'), 'busy');
  assert.equal(m.has('ns:urn:c:'), false);
  assert.equal(m.has('class:urn:a:1'), false);
  assert.equal(busyMarks(nodes, new Map(), null), null);
});

test('a catalog box knows its inferred share and whether its inferences are stale', () => {
  const m = catalogModel([
    { iri: 'urn:x:a', asserted: 900, inferred: 100, materialization: 'current' },
    { iri: 'urn:x:b', asserted: 50, inferred: 5, materialization: 'stale' },
    { iri: 'urn:y', asserted: 10, inferred: 0, materialization: 'never' },
  ], null);
  const a = m.nodes.find((n: { iri?: string }) => n.iri === 'urn:x:a');
  const b = m.nodes.find((n: { iri?: string }) => n.iri === 'urn:x:b');
  const y = m.nodes.find((n: { iri?: string }) => n.iri === 'urn:y');
  assert.equal(a.inf, 0.1);
  assert.equal(a.stale, false);
  assert.match(a.sub, /materialized · 100 inferred/);
  assert.equal(b.stale, true);
  assert.match(b.sub, /stale/);
  assert.equal(y.inf, 0);
  assert.equal(y.sub, 'ingested');
});

test('semantic zoom: near, the closed namespace in the middle opens; far, the opened ones close', async () => {
  const { zoomPick } = await import('../src/graph/model.js');
  const nodes = [
    { id: 'ns:urn:a:', kind: 'ns', ns: 'urn:a:', open: false },
    { id: 'ns:urn:b:', kind: 'ns', ns: 'urn:b:', open: false },
    { id: 'ns:urn:c:', kind: 'ns', ns: 'urn:c:', open: true },
  ];
  const pos = new Map([['ns:urn:a:', { x: 0, y: 0 }], ['ns:urn:b:', { x: 50, y: 0 }], ['ns:urn:c:', { x: 1, y: 0 }]]);
  assert.deepEqual(zoomPick(nodes, pos, { x: 45, y: 0 }, 1.2), { open: 'urn:b:' });
  // One the user closed is left closed.
  assert.deepEqual(zoomPick(nodes, pos, { x: 45, y: 0 }, 1.2, new Set(['urn:b:'])), { open: 'urn:a:' });
  // Too far from the middle of the view: nothing opens.
  assert.deepEqual(zoomPick(nodes, pos, { x: 900, y: 0 }, 1.2), {});
  assert.deepEqual(zoomPick(nodes, pos, { x: 0, y: 0 }, 0.6), {});
  assert.deepEqual(zoomPick(nodes, pos, { x: 0, y: 0 }, 0.3), { closeAll: true });
});

test('the data graphs judged against one shapes graph: newest verdict each, failing first, then newest', () => {
  const index = relationsIndex({ graphs: [
    { iri: 'urn:d1', relations: [
      { kind: 'validated', other_iri: 'urn:s', state: 'bad', results: 3, at: '2026-11-01T00:00:00Z', mode: 'native' },
      { kind: 'validated', other_iri: 'urn:s', state: 'ok', results: 0, at: '2026-11-03T00:00:00Z', mode: 'pgrdf' },
    ] },
    { iri: 'urn:d2', relations: [{ kind: 'validated', other_iri: 'urn:s', state: 'bad', results: 7, at: '2026-11-05T00:00:00Z' }] },
    { iri: 'urn:d4', relations: [{ kind: 'validated', other_iri: 'urn:s', state: 'ok', results: 0, at: '2026-11-09T00:00:00Z' }] },
    { iri: 'urn:d3', relations: [{ kind: 'validated', other_iri: 'urn:other', state: 'ok', at: '2026-11-06T00:00:00Z' }, { kind: 'carved', other_iri: 'urn:s', at: '2026-11-07T00:00:00Z' }] },
    { iri: 'urn:s', relations: [] },
  ] });
  const got = judgedBy(index, 'urn:s');
  assert.deepEqual(got.map((v) => [v.data, v.state, v.results]), [['urn:d2', 'bad', 7], ['urn:d4', 'ok', 0], ['urn:d1', 'ok', 0]], 'failing first, then newest');
  assert.equal(got[2].mode, 'pgrdf', 'the newest verdict of d1');
  assert.deepEqual(judgedBy(index, null), []);
  assert.deepEqual(judgedBy(index, 'urn:none'), []);
});
