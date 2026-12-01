// The copied tools against a real database, reads only. Runs only when asked:
//   PGRDF_LIVE=1 PGRDF_LIVE_GRAPH=<a small graph IRI> plus the usual PGRDF_* variables.
// It goes through the toolkit directly, below the core's engine floor, so the tools can be
// checked on an engine older than the one the selection path needs.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { readConfig } from '../../core/config.ts';
import { instantiate } from '../../core/tools.js';
import { createToolkit, type Toolkit } from '../../core/toolkit.ts';

const live = process.env.PGRDF_LIVE === '1';
const graph = process.env.PGRDF_LIVE_GRAPH ?? '';
const skip = !live && 'PGRDF_LIVE is not set';
const skipGraph = (!live || !graph) && 'PGRDF_LIVE and PGRDF_LIVE_GRAPH are not set';
let kit: Toolkit;
let pool: pg.Pool;
const ctx = () => ({ signal: new AbortController().signal });
type R = { outcome: string; data?: Record<string, unknown>; text?: string; policy?: string; message?: string };

const timed = async (label: string, fn: () => Promise<unknown>): Promise<R> => {
  const t0 = performance.now();
  const value = (await fn()) as R;
  console.log(`    ${label}: ${(performance.now() - t0).toFixed(0)} ms · ${value.outcome}${value.policy ? ` (${value.policy})` : ''}`);
  return value;
};

before(() => {
  if (!live) return;
  const config = readConfig(process.env);
  pool = new pg.Pool({ ...config.pg, max: 4 });
  pool.on('error', () => {});
  kit = createToolkit({ config, pool, instantiate, fileRoots: [], pkg: { name: 'pgrdf-web-console', version: 'live-test' }, env: process.env });
});
after(async () => { if (live) await pool.end(); });

test('status gives the identity triple, the door and the role assertion', { skip }, async () => {
  const o = await timed('status', () => kit.call('status', {}, ctx()));
  assert.equal(o.outcome, 'result', o.message);
  assert.match(String(o.data?.version), /^\d+\.\d+\.\d+/);
  assert.equal((o.data?.bench as { verdict: string }).verdict, 'confirmed');
  assert.match(o.text ?? '', /door/);
});

test('graphs lists every graph with its counts and lifecycle state', { skip }, async () => {
  const o = await timed('graphs', () => kit.call('graphs', {}, ctx()));
  assert.equal(o.outcome, 'result', o.message);
  const rows = o.data?.graphs as Array<{ iri: string; asserted: number; state: string }>;
  assert.ok(rows.length > 0);
  assert.equal(typeof rows[0].asserted, 'number');
});

test('query runs a SELECT scoped to one graph and reports that the answer is whole', { skip: skipGraph }, async () => {
  const o = await timed('query', () => kit.call('query', { query: `SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } } LIMIT 5`, limit_rows: 5 }, ctx()));
  assert.equal(o.outcome, 'result', o.message);
  assert.ok((o.data?.rows as unknown[]).length <= 5);
  assert.ok('last_call_stats' in (o.data ?? {}));
});

test('two queries at once each get their own answer', { skip: skipGraph }, async () => {
  const ask = (n: number) => kit.call('query', { query: `SELECT ?s WHERE { GRAPH <${graph}> { ?s ?p ?o } } LIMIT ${n}`, limit_rows: 50 }, ctx()) as Promise<R>;
  const [a, b] = await Promise.all([ask(1), ask(3)]);
  assert.deepEqual([(a.data?.rows as unknown[]).length, (b.data?.rows as unknown[]).length], [1, 3]);
});

test('explain, profile and fingerprint answer for a small graph', { skip: skipGraph }, async () => {
  for (const [name, args] of [
    ['explain', { query: `SELECT ?s WHERE { GRAPH <${graph}> { ?s ?p ?o } } LIMIT 1` }],
    ['profile', { iri: graph, top: 3 }],
    ['fingerprint', { iri: graph }],
  ] as const) {
    const o = await timed(name, () => kit.call(name, args, ctx()));
    assert.equal(o.outcome, 'result', `${name}: ${o.message}`);
  }
});

test('a graph that does not exist is refused by the tool\'s own rule', { skip }, async () => {
  const o = await timed('profile of nothing', () => kit.call('profile', { iri: 'urn:console:live-test:no-such-graph' }, ctx()));
  assert.deepEqual([o.outcome, o.policy], ['refusal', 'unknown graph']);
});

test('a malformed query is the engine\'s refusal, with a SQLSTATE', { skip }, async () => {
  const o = (await timed('bad query', () => kit.call('query', { query: 'SELEKT nonsense' }, ctx()))) as R & { sqlstate?: string };
  assert.equal(o.outcome, 'refusal');
  assert.ok(o.sqlstate || o.policy);
});

test('a query stopped by its caller ends as cancelled, and the connection is usable again', { skip: skipGraph }, async () => {
  const ac = new AbortController();
  const slow = kit.call('query', { query: 'SELECT ?a ?b ?c WHERE { ?a ?p ?x . ?b ?q ?y . ?c ?r ?z }', limit_rows: 1 }, { signal: ac.signal }) as Promise<R>;
  setTimeout(() => ac.abort(), 300);
  const o = await timed('cancelled query', () => slow);
  assert.deepEqual([o.outcome, o.policy], ['refusal', 'cancelled']);
  assert.equal(((await kit.call('status', {}, ctx())) as R).outcome, 'result');
});

test('no connection is left inside a transaction', { skip }, async () => {
  const r = await pool.query(`select count(*)::int as n from pg_stat_activity where application_name = current_setting('application_name') and usename = current_user and state like 'idle in transaction%'`);
  assert.equal(r.rows[0].n, 0);
});
