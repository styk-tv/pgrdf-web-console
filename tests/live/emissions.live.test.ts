// The SQL layer against a real database. Runs only when asked:
//   PGRDF_LIVE=1 PGRDF_LIVE_GRAPH=<a graph IRI> plus the usual PGRDF_* variables.
// It only reads. The reads that need pgRDF 0.6.42 are skipped on an older engine, and say so.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { readConfig } from '../../core/config.ts';
import { createDoor } from '../../core/door.ts';
import { createEmissions } from '../../core/emissions.ts';
import type { Engine } from '../../core/engine.ts';

const live = process.env.PGRDF_LIVE === '1';
const graph = process.env.PGRDF_LIVE_GRAPH ?? '';
const o = { budgetMs: 30_000 };
let engine: Engine;
let atFloor = false;

const timed = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
  const t0 = performance.now();
  const value = await fn();
  console.log(`    ${label}: ${(performance.now() - t0).toFixed(1)} ms`);
  return value;
};

before(async () => {
  if (!live) return;
  const config = readConfig(process.env);
  const pool = new pg.Pool({ ...config.pg, max: 2 });
  engine = createEmissions(createDoor(pool), { posture: config.posture });
  const [major, minor, patch] = (await engine.identity(o)).version.split('.').map(Number);
  atFloor = major > 0 || minor > 6 || (minor === 6 && patch >= 42);
});
after(async () => { if (live) await engine.close(); });

test('identity answers with the role and the three version facts', { skip: !live && 'PGRDF_LIVE is not set' }, async () => {
  const id = await timed('identity', () => engine.identity(o));
  assert.match(id.version, /^\d+\.\d+\.\d+/);
  assert.ok(id.role && id.build_id && id.server_version);
  await timed('identity again', () => engine.identity(o));
});

test('a sample of a real graph is triples of three strings', { skip: (!live || !graph) && 'PGRDF_LIVE and PGRDF_LIVE_GRAPH are not set' }, async () => {
  const triples = await timed('sample', () => engine.sample(graph, 10, { budgetMs: 100 }));
  assert.ok(triples.length > 0 && triples.length <= 10);
  for (const t of triples) assert.deepEqual(t.map((x) => typeof x), ['string', 'string', 'string']);
});

test('top classes and top predicates of a real graph are terms with whole-number counts', { skip: (!live || !graph) && 'PGRDF_LIVE and PGRDF_LIVE_GRAPH are not set' }, async () => {
  for (const part of ['classes', 'predicates'] as const) {
    const rows = await timed(`shape ${part}`, () => engine.shape(graph, part, 5, o));
    assert.ok(rows.length <= 5);
    for (const [name, n] of rows) assert.ok(typeof name === 'string' && Number.isInteger(n) && n > 0, `${name} ${n}`);
    assert.deepEqual(rows.map(([, n]) => n), rows.map(([, n]) => n).sort((a, b) => b - a), 'largest first');
  }
});

const needsFloor = () => (!live ? 'PGRDF_LIVE is not set' : !atFloor ? 'this engine is older than pgRDF 0.6.42' : false);

test('the list gives totals and inventory rows with the 0.6.42 columns', async (t) => {
  if (needsFloor()) return t.skip(needsFloor() as string);
  const list = await timed('list', () => engine.list(o));
  assert.equal(typeof list.totals.graphs_total, 'number');
  for (const g of list.graphs.slice(0, 5)) assert.equal(typeof g.change_seq, 'number');
  await timed('list again', () => engine.list(o));
});

test('one graph by name gives its row; a name nothing has gives none', async (t) => {
  if (needsFloor()) return t.skip(needsFloor() as string);
  if (!graph) return t.skip('PGRDF_LIVE_GRAPH is not set');
  const one = await timed('row', () => engine.row(graph, o));
  assert.equal(one.row?.iri, graph);
  assert.equal((await engine.row('urn:console:live-test:no-such-graph', o)).row, null);
});

test('the feed gives a cursor on its first read, and reads on from it', async (t) => {
  if (needsFloor()) return t.skip(needsFloor() as string);
  const first = await timed('feed, cursor only', () => engine.feed(null, null, 1, o));
  assert.match(first[0].complete_below, /^\d+$/);
  const next = await timed('feed from the cursor', () => engine.feed(first[0].complete_below, null, 1000, o));
  assert.ok(next.length >= 1);
});
