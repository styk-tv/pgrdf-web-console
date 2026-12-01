import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDoor } from './door.ts';
import { createEmissions } from './emissions.ts';
import { FakePool, pgError } from './testing/fake-pool.ts';

const o = { budgetMs: 1000 };
const make = (handler: (sql: string) => unknown, posture: 'full' | 'read-only' = 'full') => {
  const pool = new FakePool((sql) => handler(sql));
  return { pool, engine: createEmissions(createDoor(pool), { posture }) };
};
const body = (sql: string) => sql.replace(/^set local statement_timeout = \d+;\n/, '');

test('identity asks who is connected and which engine and server answer', async () => {
  const reply = { role: 'r', version: '0.6.42', build_id: 'v0.6.42', extversion: '0.6.42', server_version: '18.1' };
  const { pool, engine } = make(() => reply);
  assert.deepEqual(await engine.identity(o), reply);
  for (const part of ['current_user', 'pgrdf.version()', 'pgrdf.build_id()', 'pg_extension', 'server_version'])
    assert.ok(pool.log[0].includes(part), part);
});

test('the list is one statement over graph_totals() and graph_inventory()', async () => {
  const totals = { scope: 'all', graphs_listed: 1, graphs_total: 1, asserted: 3, inferred: 0, unverified_graphs: 0 };
  const { pool, engine } = make(() => ({ totals, graphs: [{ iri: 'urn:a' }], ledger_exists: false, states: null }));
  const r = await engine.list(o);
  assert.deepEqual(r, { totals, graphs: [{ iri: 'urn:a' }], states: null } as never);
  assert.equal(pool.log.length, 1);
  assert.ok(pool.log[0].includes('pgrdf.graph_totals()') && pool.log[0].includes('pgrdf.graph_inventory()'));
});

test('where there is no ledger, the ledger table is never named', async () => {
  const { pool, engine } = make(() => ({ totals: {}, graphs: [], ledger_exists: false, states: null }));
  await engine.list(o);
  await engine.row('urn:a', o);
  assert.ok(pool.log.every((sql) => !/from pgrdf_mcp\.ledger/.test(sql)));
});

test('once a ledger is seen, the list reads it, in the same single statement from then on', async () => {
  const { pool, engine } = make((sql) => /from pgrdf_mcp\.ledger/.test(sql)
    ? { totals: {}, graphs: [], ledger_exists: true, states: { 'urn:a': 'validated' } }
    : { totals: {}, graphs: [], ledger_exists: true, states: null });
  assert.deepEqual((await engine.list(o)).states, { 'urn:a': 'validated' });
  assert.equal(pool.log.length, 2, 'the first list asks again, once, to pick the ledger up');
  assert.deepEqual((await engine.list(o)).states, { 'urn:a': 'validated' });
  assert.equal(pool.log.length, 3);
});

test('on a read-only door the ledger is never read, even where one exists', async () => {
  const { pool, engine } = make(() => ({ totals: {}, graphs: [], ledger_exists: true, states: null, row: null, state: null }), 'read-only');
  assert.equal((await engine.list(o)).states, null);
  await engine.row('urn:a', o);
  assert.ok(pool.log.every((sql) => !/from pgrdf_mcp\.ledger/.test(sql)));
  assert.equal(pool.log.length, 2);
});

test('a ledger that has gone is forgotten, and the list is asked again without it', async () => {
  let gone = false;
  const { engine } = make((sql) => {
    if (/from pgrdf_mcp\.ledger/.test(sql)) {
      if (gone) throw pgError('42P01', 'relation "pgrdf_mcp.ledger" does not exist');
      return { totals: {}, graphs: [], ledger_exists: true, states: {} };
    }
    return { totals: {}, graphs: [], ledger_exists: !gone, states: null };
  });
  await engine.list(o);
  gone = true;
  assert.equal((await engine.list(o)).states, null);
});

test("one graph's row is asked for by name, with the name typed as text", async () => {
  const { pool, engine } = make(() => ({ row: { iri: 'urn:a', asserted: 3 }, ledger_exists: false, state: null }));
  assert.deepEqual(await engine.row('urn:a', o), { row: { iri: 'urn:a', asserted: 3 }, state: null } as never);
  assert.ok(pool.log[0].includes("pgrdf.graph_inventory('urn:a'::text)"));
});

test('a graph that does not exist gives a null row', async () => {
  const { engine } = make(() => ({ row: null, ledger_exists: false, state: null }));
  assert.equal((await engine.row('42', o)).row, null);
});

test('the sample is a SPARQL read scoped to the graph, capped, and comes back as triples', async () => {
  const { pool, engine } = make(() => [{ s: 'urn:s', p: 'urn:p', o: 'lit' }]);
  assert.deepEqual(await engine.sample('urn:a', 10, o), [['urn:s', 'urn:p', 'lit']]);
  const sql = body(pool.log[0]);
  assert.ok(sql.includes('GRAPH <urn:a>'));
  assert.ok(/LIMIT 10/.test(sql));
  assert.ok(sql.includes('pgrdf.sparql('));
});

test('top classes counts instances per class, scoped to the graph, and counts come back as numbers', async () => {
  const { pool, engine } = make(() => [{ c: 'urn:C', n: '41208' }, { c: 'urn:D', n: '7' }]);
  assert.deepEqual(await engine.shape('urn:a', 'classes', 5, o), [['urn:C', 41208], ['urn:D', 7]]);
  const sql = body(pool.log[0]);
  assert.ok(sql.includes('GRAPH <urn:a>') && /\?s a \?c/.test(sql) && /GROUP BY \?c/.test(sql) && /LIMIT 5/.test(sql));
});

test('top predicates counts triples per predicate', async () => {
  const { pool, engine } = make(() => [{ p: 'urn:p', n: '99' }]);
  assert.deepEqual(await engine.shape('urn:a', 'predicates', 5, o), [['urn:p', 99]]);
  assert.ok(/GROUP BY \?p/.test(body(pool.log[0])));
});

test('the first feed read passes no cursor', async () => {
  const row = { complete_below: '700', next_page: null, act_id: null, graph_id: null, graph_iri: null, act: null };
  const { pool, engine } = make(() => [row]);
  assert.deepEqual(await engine.feed(null, null, 1, o), [row]);
  const sql = body(pool.log[0]);
  assert.ok(/pgrdf\.graph_act_feed\(max_acts => 1\)/.test(sql), sql);
});

test('a later feed read passes the cursor as a transaction id, and a page token as it was given', async () => {
  const { pool, engine } = make(() => []);
  await engine.feed('700', null, 1000, o);
  assert.ok(body(pool.log[0]).includes("pgrdf.graph_act_feed(after => '700'::xid8, max_acts => 1000)"));
  await engine.feed('700', 'tok-1', 1000, o);
  assert.ok(body(pool.log[1]).includes("pgrdf.graph_act_feed(after => '700'::xid8, page => 'tok-1', max_acts => 1000)"));
});

test('the cursor leaves the database as text, so no digit of a 64-bit id is lost', async () => {
  const { pool, engine } = make(() => []);
  await engine.feed('1', null, 10, o);
  assert.ok(body(pool.log[0]).includes('complete_below::text'));
});
