import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConfig } from './config.ts';
import { createCore } from './core.ts';
import type { Outcome } from './outcome.ts';
import { FakeEngine, graphRow } from './testing/fake-engine.ts';

const setup = (env: Record<string, string> = {}) => {
  const engine = new FakeEngine();
  const core = createCore(readConfig({ PGRDF_INSTANCE: 'demo', ...env }), engine);
  return { engine, core };
};
function data<T>(o: Outcome<T>): T {
  assert.equal(o.outcome, 'result', JSON.stringify(o));
  return (o as { data: T }).data;
}
function refusal(o: Outcome): { policy?: string; sqlstate?: string; class?: string; cure?: string } {
  assert.equal(o.outcome, 'refusal', JSON.stringify(o));
  return o as never;
}

// ── identity ────────────────────────────────────────────────────────────────

test('identity names the door, the posture, the core and the engine', async () => {
  const { core } = setup({ PGRDF_DOOR: 'demo.local' });
  const o = await core.identity();
  assert.equal(o.door, 'demo.local');
  const d = data(o);
  assert.deepEqual({ door: d.door, posture: d.posture, core: d.core.name, pg: d.postgres },
    { door: 'demo.local', posture: 'full', core: 'pgrdf-web-console', pg: '18.1' });
  assert.deepEqual(d.engine, { version: '0.6.42', build_id: 'v0.6.42', extversion: '0.6.42', citable: true });
});

test('an identity triple that is not equal is not citable, and says why', async () => {
  const { core, engine } = setup();
  engine.id.build_id = 'v0.6.41-dirty';
  const e = data(await core.identity()).engine;
  assert.equal(e.citable, false);
  assert.match(e.not_citable ?? '', /workstation build/);
  engine.id.build_id = 'v0.6.42';
  engine.id.extversion = '0.6.41';
  assert.match(data(await core.identity()).engine.not_citable ?? '', /mismatch/);
});

test('identity reports whether the connection is the door\'s own role', async () => {
  const { core, engine } = setup();
  assert.deepEqual(data(await core.identity()).role,
    { connected_as: 'pgrdf_mcp__demo', expected: 'pgrdf_mcp__demo', verdict: 'confirmed' });
  engine.id.role = 'postgres';
  assert.equal(data(await core.identity()).role.verdict, 'MISMATCH');
});

test('identity reports whether the engine meets the floor', async () => {
  const { core, engine } = setup();
  assert.deepEqual(data(await core.identity()).floor, { required: '0.6.42', met: true });
  engine.id.version = '0.6.41';
  assert.equal(data(await core.identity()).floor.met, false);
  engine.id.version = '0.7.0';
  assert.equal(data(await core.identity()).floor.met, true);
  engine.id.version = '0.6.100';
  assert.equal(data(await core.identity()).floor.met, true);
});

test('identity is read from the engine every time it is asked', async () => {
  const { core, engine } = setup();
  await core.identity();
  await core.identity();
  assert.equal(engine.count('identity'), 2);
});

// ── the gate every read passes ──────────────────────────────────────────────

test('on the wrong role every read is refused, and nothing is read', async () => {
  const { core, engine } = setup();
  engine.id.role = 'postgres';
  const r = refusal(await core.list());
  assert.equal(r.policy, 'bench assertion (current_user)');
  assert.equal(engine.count('list'), 0);
  assert.equal(refusal(await core.row('urn:x')).policy, 'bench assertion (current_user)');
});

test('below the engine floor every read is refused, naming both versions', async () => {
  const { core, engine } = setup();
  engine.id.version = '0.6.41';
  const o = await core.list();
  assert.equal(refusal(o).policy, 'engine floor');
  assert.match((o as { message: string }).message, /0\.6\.41/);
  assert.match((o as { message: string }).message, /0\.6\.42/);
  assert.equal(engine.count('list'), 0);
});

test('the gate is read once and reused, until the database connection is new', async () => {
  const { core, engine } = setup();
  await core.list();
  await core.list();
  assert.equal(engine.count('identity'), 1);
  engine.newConnection();
  await core.list();
  assert.equal(engine.count('identity'), 2);
});

test('a gate that could not be read is not remembered', async () => {
  const { core, engine } = setup();
  engine.failNext('identity', new Error('connect ECONNREFUSED'));
  assert.equal((await core.list()).outcome, 'fault');
  assert.equal((await core.list()).outcome, 'result');
});

// ── the list ────────────────────────────────────────────────────────────────

test('the list gives the totals and one slim row per graph, largest first', async () => {
  const { core, engine } = setup();
  engine.graphs = [
    graphRow({ graph_id: 1, iri: 'urn:b', asserted: 5, change_seq: 3 }),
    graphRow({ graph_id: 2, iri: 'urn:a', asserted: 5, inferred: 2, materialization: 'current' }),
    graphRow({ graph_id: 3, iri: 'urn:big', asserted: 900, locked: true, counts_verified: false }),
  ];
  const d = data(await core.list());
  assert.deepEqual(d.totals, { scope: 'all', graphs_listed: 3, graphs_total: 3, asserted: 910, inferred: 2, unverified_graphs: 1 });
  assert.deepEqual(d.graphs.map((g) => g.iri), ['urn:big', 'urn:a', 'urn:b']);
  assert.deepEqual(d.graphs[0], {
    iri: 'urn:big', asserted: 900, inferred: 0, state: 'untracked', materialization: 'never',
    locked: true, change_seq: 1, verified: false,
  });
});

test("a row's lifecycle state comes from the ledger; a graph it does not know is 'untracked'", async () => {
  const { core, engine } = setup();
  engine.graphs = [graphRow({ iri: 'urn:a' }), graphRow({ graph_id: 2, iri: 'urn:b' })];
  engine.states = { 'urn:a': 'validated' };
  assert.deepEqual(data(await core.list()).graphs.map((g) => [g.iri, g.state]), [['urn:a', 'validated'], ['urn:b', 'untracked']]);
  engine.states = null;
  assert.deepEqual(data(await core.list()).graphs.map((g) => g.state), ['untracked', 'untracked']);
});

test("on a read-only door every graph's state is 'read-only'", async () => {
  const { core, engine } = setup({ PGRDF_POSTURE: 'read-only' });
  engine.graphs = [graphRow({ iri: 'urn:a' })];
  engine.states = { 'urn:a': 'validated' };
  assert.equal(data(await core.list()).graphs[0].state, 'read-only');
});

test('an engine refusal comes back as a refusal with its SQLSTATE, a lost database as a fault', async () => {
  const { core, engine } = setup();
  engine.failNext('list', Object.assign(new Error('permission denied'), { code: '42501' }));
  assert.deepEqual({ ...refusal(await core.list()), message: 0, text: 0, door: 0, outcome: 0 },
    { sqlstate: '42501', class: 'insufficient_privilege', message: 0, text: 0, door: 0, outcome: 0 });
  engine.failNext('list', new Error('Connection terminated'));
  assert.equal((await core.list()).outcome, 'fault');
});

// ── one graph ───────────────────────────────────────────────────────────────

test("one graph's row carries every inventory fact, its state, and the key a cache can stand on", async () => {
  const { core, engine } = setup();
  engine.graphs = [graphRow({ graph_id: 7, iri: 'urn:a', asserted: 12, source_sha256: 'abc', source_loads: 1, change_seq: 41,
    counts_scanned_at: '2026-02-02T00:00:00+00:00' })];
  engine.states = { 'urn:a': 'ingested' };
  const d = data(await core.row('urn:a'));
  assert.equal(d.iri, 'urn:a');
  assert.equal(d.state, 'ingested');
  assert.equal(d.source_sha256, 'abc');
  assert.equal(d.source_sha256_covers, undefined);
  assert.deepEqual(d.key, { graph_id: 7, counts_scanned_at: '2026-02-02T00:00:00+00:00', change_seq: 41, verified: true });
});

test('a source digest that covers only the last of several loads says so', async () => {
  const { core, engine } = setup();
  engine.graphs = [graphRow({ iri: 'urn:a', source_sha256: 'abc', source_loads: 6 })];
  assert.match(data(await core.row('urn:a')).source_sha256_covers ?? '', /last of 6 loads/);
});

test('a graph that does not exist is refused by name, not answered with nothing', async () => {
  const { core } = setup();
  const r = refusal(await core.row('urn:nope'));
  assert.equal(r.policy, 'unknown graph');
  assert.ok(r.cure);
});

test('a graph that exists but is not listed to this role is the engine\'s own refusal', async () => {
  const { core, engine } = setup();
  engine.graphs = [graphRow({ iri: 'urn:theirs' })];
  engine.unlisted.add('urn:theirs');
  const r = refusal(await core.row('urn:theirs'));
  assert.equal(r.sqlstate, '42501');
  assert.match(r.cure ?? '', /set_graph_owner/);
});

test('an empty graph name is refused before the database is asked', async () => {
  const { core, engine } = setup();
  assert.equal(refusal(await core.row('')).policy, 'invalid argument');
  assert.equal(engine.count('row'), 0);
});

// ── sample and shape ────────────────────────────────────────────────────────

test('the sample is at most 10 triples, on a budget of 100 ms', async () => {
  const { core, engine } = setup();
  engine.triples['urn:a'] = Array.from({ length: 30 }, (_, i) => [`s${i}`, 'p', 'o'] as [string, string, string]);
  const d = data(await core.sample('urn:a'));
  assert.equal(d.length, 10);
  assert.deepEqual(d[0], ['s0', 'p', 'o']);
  assert.equal(engine.calls.find((c) => c.method === 'sample')?.budgetMs, 100);
});

test('a sample that does not answer inside its budget is a call-budget refusal', async () => {
  const { core, engine } = setup();
  engine.delayMs.sample = 500;
  assert.equal(refusal(await core.sample('urn:a')).policy, 'call budget');
});

test('a graph name that cannot be written in a SPARQL query is refused for sample and shape', async () => {
  const { core, engine } = setup();
  for (const iri of ['urn:a> } INSERT', 'urn:a b', 'urn:"a"', 'urn:a\n']) {
    assert.equal(refusal(await core.sample(iri)).policy, 'invalid argument', iri);
    assert.equal(refusal(await core.shapePart(iri, 'classes')).policy, 'invalid argument', iri);
  }
  assert.equal(engine.count('sample') + engine.count('shape'), 0);
});

test('a shape part is the top 5 terms with their counts', async () => {
  const { core, engine } = setup();
  engine.shapes['urn:a'] = { classes: [['C1', 9], ['C2', 8], ['C3', 7], ['C4', 6], ['C5', 5], ['C6', 4]], predicates: [['p', 40]] };
  assert.deepEqual(data(await core.shapePart('urn:a', 'classes')), [['C1', 9], ['C2', 8], ['C3', 7], ['C4', 6], ['C5', 5]]);
  assert.deepEqual(data(await core.shapePart('urn:a', 'predicates')), [['p', 40]]);
});

test('a shape part other than classes or predicates is refused', async () => {
  const { core } = setup();
  assert.equal(refusal(await core.shapePart('urn:a', 'everything' as never)).policy, 'invalid argument');
});

test('aborting a shape computation ends it as cancelled', async () => {
  const { core, engine } = setup();
  engine.delayMs.shape = 1000;
  const ac = new AbortController();
  const pending = core.shapePart('urn:a', 'predicates', { signal: ac.signal });
  setTimeout(() => ac.abort(), 5);
  assert.equal(refusal(await pending).policy, 'cancelled');
});

// ── the change feed ─────────────────────────────────────────────────────────

test('the first feed read asks for one act and returns the cursor with no acts', async () => {
  const { core, engine } = setup();
  engine.acts = [{ xact: 10, act_id: 1, graph_id: 1, graph_iri: 'urn:a', act: 'create' }, { xact: 11, act_id: 2, graph_id: 1, graph_iri: 'urn:a', act: 'load' }];
  engine.completeBelow = 12;
  assert.deepEqual(data(await core.feed(null)), { cursor: '12', acts: [] });
  assert.deepEqual(engine.calls.find((c) => c.method === 'feed')?.args, [null, null, 1]);
});

test('a later feed read starts at the cursor and returns the acts at or above it', async () => {
  const { core, engine } = setup();
  engine.acts = [{ xact: 10, act_id: 1, graph_id: 1, graph_iri: 'urn:a', act: 'create' }, { xact: 12, act_id: 2, graph_id: 2, graph_iri: 'urn:b', act: 'load' }];
  engine.completeBelow = 13;
  assert.deepEqual(data(await core.feed('12')), { cursor: '13', acts: [{ act_id: 2, graph_id: 2, graph_iri: 'urn:b', act: 'load' }] });
});

test('a feed read with nothing new returns the cursor and no acts', async () => {
  const { core, engine } = setup();
  engine.completeBelow = 50;
  assert.deepEqual(data(await core.feed('50')), { cursor: '50', acts: [] });
});

test('a feed read follows every page before it gives the cursor back', async () => {
  const { core, engine } = setup();
  engine.acts = Array.from({ length: 2500 }, (_, i) => ({ xact: 200 + i, act_id: i + 1, graph_id: 1, graph_iri: 'urn:a', act: 'load' }));
  engine.completeBelow = 5000;
  const d = data(await core.feed('200'));
  assert.equal(d.acts.length, 2500);
  assert.equal(d.cursor, '5000');
  assert.equal(engine.count('feed'), 3);
});

test('close closes the engine', async () => {
  const { core, engine } = setup();
  await core.close();
  assert.equal(engine.closed, true);
});

test('a long term in the sample is cut, so a sample stays small whatever the graph holds', async () => {
  const { core, engine } = setup();
  engine.triples['urn:a'] = [['urn:s', 'urn:p', 'x'.repeat(5000)]];
  const [, , o] = data(await core.sample('urn:a'))[0];
  assert.equal(o.length, 120);
  assert.ok(o.endsWith('…'));
});

// ── capabilities ────────────────────────────────────────────────────────────

const stubKit = () => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  return {
    calls,
    kit: {
      capabilities: () => [{ name: 'query', tool: 'pgrdf_query', description: 'Read-only SPARQL.', class: 'read' as const, long: false, budget_s: 90, args: [], available: true }],
      call: async (name: string, args: Record<string, unknown>) => { calls.push([name, args]); return { outcome: 'result' as const, door: 'demo', data: { rows: [] } }; },
      oversized() {}, forget() {},
    },
  };
};
const withKit = () => {
  const engine = new FakeEngine();
  const { kit, calls } = stubKit();
  return { engine, calls, core: createCore(readConfig({ PGRDF_INSTANCE: 'demo' }), engine, kit) };
};
const live = () => ({ signal: new AbortController().signal });

test('the core lists the capabilities of its toolkit', () => {
  assert.deepEqual(withKit().core.capabilities().map((c) => c.name), ['query']);
});

test('a call goes to the toolkit with its name and arguments', async () => {
  const { core, calls } = withKit();
  const o = await core.call('query', { query: 'ASK {}' }, live());
  assert.equal(o.outcome, 'result');
  assert.deepEqual(calls, [['query', { query: 'ASK {}' }]]);
});

test('a call passes the same gate as every read: the wrong role never reaches a tool', async () => {
  const { core, engine, calls } = withKit();
  engine.id.role = 'postgres';
  assert.equal(refusal(await core.call('query', { query: 'ASK {}' }, live())).policy, 'bench assertion (current_user)');
  assert.deepEqual(calls, []);
});

test('the engine floor is for the graph list and the glance: tools keep the baseline they had in pgrdf-mcp', async () => {
  const { core, engine, calls } = withKit();
  engine.id.version = '0.6.41';
  assert.equal((await core.call('query', { query: 'ASK {}' }, live())).outcome, 'result');
  assert.equal(calls.length, 1);
  assert.equal(refusal(await core.list()).policy, 'engine floor');
});

test('a new database connection makes the toolkit forget what it knew about the old one', () => {
  const engine = new FakeEngine();
  let forgotten = 0;
  const { kit } = stubKit();
  createCore(readConfig({ PGRDF_INSTANCE: 'demo' }), engine, { ...kit, forget: () => { forgotten++; } });
  engine.newConnection();
  assert.equal(forgotten, 1);
});

test('a core with no toolkit lists nothing and refuses every call', async () => {
  const { core } = setup();
  assert.deepEqual(core.capabilities(), []);
  assert.equal(refusal(await core.call('query', {}, live())).policy, 'unknown capability');
});
