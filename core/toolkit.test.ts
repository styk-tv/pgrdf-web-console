import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConfig } from './config.ts';
import { FakePool, pgError } from './testing/fake-pool.ts';
import { createToolkit, type Instantiate } from './toolkit.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A tiny stand-in for the copied tool code, with the same shape it has. */
class StubRefusal extends Error { constructor(m: string, readonly policy: string, readonly pgrdfHint?: string) { super(m); } }
const events: string[] = [];
const stub: Instantiate = (C, _S, ENV) => {
  const q = async (sql: string) => { const c = (C.client ??= await C.connect()); return c.query(sql); };
  const tool = (desc: string, args: Record<string, string>, run: (a: Record<string, string>) => Promise<unknown>, more: object = {}) =>
    ({ desc, args: { ...args, timeout_s: 'budget' }, run, ...more });
  const TOOLS = {
    pgrdf_status: tool('Engine identity.', {}, async () => { await q('select 1'); return { ok: true, door: ENV.PGRDF_DOOR }; }),
    pgrdf_query: tool('Read-only SPARQL.', { query: 'SPARQL text (required)' }, async (a) => {
      events.push(`query:start:${a.query}`);
      C.call = { verb: 'pgrdf_query', done: 0, writes: false, cancelled: C.cancelled };
      await q(`run ${a.query}`);
      C.call.done++;
      events.push(`query:end:${a.query}`);
      return { rows: [a.query] };
    }, { req: ['query'] }),
    pgrdf_import: tool('Load a file.', { iri: 'graph', file: 'path', url: 'https url' }, async (a) => {
      events.push(`import:start:${a.iri}`);
      await q(`load ${a.iri}`);
      events.push(`import:end:${a.iri}`);
      return { loaded: a.iri };
    }, { req: ['iri'], writes: true }),
    pgrdf_modules: tool('Ontology modules.', { version: 'release name', load: 'true to load' }, async (a) => ({ version: a.version ?? null })),
    pgrdf_export: tool('Canonical N-Triples.', { iri: 'graph' }, async () => { throw pgError('42501', 'not yours', { hint: 'ask the owner' }); }),
    pgrdf_boom: tool('Faults.', {}, async () => { await q('select 1'); throw new Error('socket hang up'); }),
    pgrdf_policy: tool('Refuses by rule.', {}, async () => { throw new StubRefusal('unknown graph <x>', 'unknown graph', 'check the IRI'); }),
  };
  return {
    TOOLS,
    WRITE_VERBS: { pgrdf_import: true, pgrdf_modules: (a: Record<string, string>) => a.load === 'true' },
    BUDGET_S: { read: 90, long: 600 },
    render: (name: string) => (name === 'pgrdf_status' ? 'STATUS ok' : null),
    nextFor: (name: string) => (name === 'pgrdf_status' ? 'pgrdf_graphs' : null),
    renderError: (env: { outcome: string }) => `${env.outcome === 'refusal' ? 'REFUSED' : 'FAULT'} rendered`,
    classify: (e: unknown) => {
      if (e instanceof StubRefusal) return { outcome: 'refusal', policy: e.policy, error: e.message, hint: e.pgrdfHint };
      const code = (e as { code?: string }).code;
      return code ? { outcome: 'refusal', sqlstate: code, class: 'insufficient_privilege', error: (e as Error).message, hint: (e as { hint?: string }).hint }
        : { outcome: 'fault', error: (e as Error).message };
    },
  };
};

const make = (over: { env?: Record<string, string>; fileRoots?: string[]; handler?: (sql: string) => unknown } = {}) => {
  events.length = 0;
  const pool = new FakePool(over.handler ?? (() => 1));
  const config = readConfig({ PGRDF_INSTANCE: 'demo', PGRDF_DOOR: 'demo.local', ...over.env });
  const kit = createToolkit({ config, pool, instantiate: stub, fileRoots: over.fileRoots ?? [], pkg: { name: 'pgrdf-web-console', version: '0.3.0-dev' } });
  return { pool, kit };
};
const ctx = (signal?: AbortSignal) => ({ signal: signal ?? new AbortController().signal });

// ── the registry ────────────────────────────────────────────────────────────

test('the registry lists every tool by the name it has without its prefix', () => {
  const { kit } = make();
  assert.deepEqual(kit.capabilities().map((c) => c.name), ['status', 'query', 'import', 'modules', 'export', 'boom', 'policy']);
  assert.equal(kit.capabilities()[0].tool, 'pgrdf_status');
});

test('a capability carries its description, its arguments and which of them are required', () => {
  const q = make().kit.capabilities().find((c) => c.name === 'query')!;
  assert.equal(q.description, 'Read-only SPARQL.');
  assert.deepEqual(q.args.map((a) => [a.name, a.required]), [['query', true], ['timeout_s', false]]);
});

test('a capability says whether it reads or writes, and its budget', () => {
  const caps = Object.fromEntries(make().kit.capabilities().map((c) => [c.name, c]));
  assert.deepEqual([caps.query.class, caps.query.budget_s], ['read', 90]);
  assert.deepEqual([caps.import.class, caps.import.budget_s], ['write', 600]);
  assert.deepEqual([caps.modules.class, caps.modules.budget_s], ['read or write', 600]);
  assert.deepEqual([caps.export.class, caps.export.budget_s], ['read', 600]);
});

test('on a read-only door a write is listed as unavailable, with the reason', () => {
  const caps = Object.fromEntries(make({ env: { PGRDF_POSTURE: 'read-only' } }).kit.capabilities().map((c) => [c.name, c]));
  assert.deepEqual([caps.import.available, caps.import.reason], [false, 'read-only posture']);
  assert.equal(caps.query.available, true);
});

// ── a call ──────────────────────────────────────────────────────────────────

test('a call answers with the reply document, and with the plain text where the tool has one', async () => {
  const { kit } = make();
  const o = await kit.call('status', {}, ctx());
  assert.deepEqual(o, { outcome: 'result', door: 'demo.local', data: { ok: true, door: 'demo.local' }, text: 'STATUS ok\n\nnext          pgrdf_graphs\n\n' } as never);
  const q = await kit.call('query', { query: 'ASK {}' }, ctx());
  assert.equal(q.outcome, 'result');
  assert.equal((q as { text?: string }).text, undefined);
});

test('a tool is reached by its short name or its full one', async () => {
  const { kit } = make();
  assert.equal((await kit.call('pgrdf_status', {}, ctx())).outcome, 'result');
});

test('a name the registry does not hold is refused', async () => {
  const o = await make().kit.call('nope', {}, ctx());
  assert.deepEqual([o.outcome, (o as { policy?: string }).policy], ['refusal', 'unknown capability']);
});

test('an engine refusal keeps its SQLSTATE, its class, and its hint as the cure', async () => {
  const o = await make().kit.call('export', { iri: 'urn:a' }, ctx());
  assert.equal(o.outcome, 'refusal');
  assert.deepEqual({ sqlstate: (o as never as { sqlstate: string }).sqlstate, class: (o as never as { class: string }).class, cure: (o as never as { cure: string }).cure, text: (o as { text: string }).text },
    { sqlstate: '42501', class: 'insufficient_privilege', cure: 'ask the owner', text: 'REFUSED rendered' });
});

test('a refusal by one of the tool\'s own rules keeps the rule\'s name', async () => {
  const o = await make().kit.call('policy', {}, ctx());
  assert.deepEqual([(o as { policy?: string }).policy, (o as { cure?: string }).cure, (o as { message: string }).message], ['unknown graph', 'check the IRI', 'unknown graph <x>']);
});

test('an error that is no verdict is a fault', async () => {
  const o = await make().kit.call('boom', {}, ctx());
  assert.deepEqual([o.outcome, (o as { message: string }).message], ['fault', 'socket hang up']);
});

test('arguments are strings; a number or a boolean is taken as its text, anything else is refused', async () => {
  const { kit } = make();
  assert.deepEqual(((await kit.call('query', { query: 42 as never }, ctx())) as { data: { rows: string[] } }).data.rows, ['42']);
  const o = await kit.call('query', { query: { nested: true } as never }, ctx());
  assert.equal((o as { policy?: string }).policy, 'invalid argument');
});

test('an argument the tool does not have is refused by name', async () => {
  const o = await make().kit.call('query', { query: 'ASK {}', colour: 'red' }, ctx());
  assert.equal((o as { policy?: string }).policy, 'invalid argument');
  assert.match((o as { message: string }).message, /colour/);
});

test('a required argument that is missing is refused before the database is touched', async () => {
  const { kit, pool } = make();
  const o = await kit.call('query', {}, ctx());
  assert.equal((o as { policy?: string }).policy, 'invalid argument');
  assert.equal(pool.clients.length, 0);
});

// ── connections ─────────────────────────────────────────────────────────────

test('each call has its own connection and gives it back', async () => {
  const { kit, pool } = make();
  await kit.call('status', {}, ctx());
  await kit.call('status', {}, ctx());
  assert.equal(pool.clients.length, 2);
  assert.deepEqual(pool.clients.map((c) => c.released.length), [1, 1]);
});

test('a call that failed rolls back before its connection goes back', async () => {
  const { kit, pool } = make();
  await kit.call('boom', {}, ctx());
  assert.ok(pool.log.includes('rollback'));
  assert.equal(pool.clients[0].released.length, 1);
});

test('a call that never needed the database takes no connection', async () => {
  const { kit, pool } = make();
  await kit.call('modules', {}, ctx());
  assert.equal(pool.clients.length, 0);
});

// ── side by side, and one at a time ─────────────────────────────────────────

test('reads run side by side', async () => {
  const { kit } = make({ handler: async () => { await sleep(30); return 1; } });
  await Promise.all([kit.call('query', { query: 'A' }, ctx()), kit.call('query', { query: 'B' }, ctx())]);
  assert.deepEqual(events.slice(0, 2).sort(), ['query:start:A', 'query:start:B']);
});

test('long-budget calls run one at a time, in the order they came', async () => {
  const { kit } = make({ handler: async () => { await sleep(20); return 1; } });
  await Promise.all([kit.call('import', { iri: 'one' }, ctx()), kit.call('import', { iri: 'two' }, ctx())]);
  assert.deepEqual(events, ['import:start:one', 'import:end:one', 'import:start:two', 'import:end:two']);
});

test('a read does not wait behind a long-budget call', async () => {
  const { kit } = make({ handler: async (sql) => { await sleep(sql.startsWith('load') ? 60 : 5); return 1; } });
  await Promise.all([kit.call('import', { iri: 'big' }, ctx()), kit.call('query', { query: 'A' }, ctx())]);
  assert.ok(events.indexOf('query:end:A') < events.indexOf('import:end:big'));
});

test('a long-budget call that fails does not block the next one', async () => {
  const { kit } = make({ handler: (sql) => { if (sql === 'load bad') throw pgError('22023', 'bad'); return 1; } });
  const [a, b] = await Promise.all([kit.call('import', { iri: 'bad' }, ctx()), kit.call('import', { iri: 'good' }, ctx())]);
  assert.deepEqual([a.outcome, b.outcome], ['refusal', 'result']);
});

// ── cancel ──────────────────────────────────────────────────────────────────

test('cancelling a running call signals its backend and ends it as cancelled, saying what had committed', async () => {
  const { kit, pool } = make({ handler: (sql) => (sql.startsWith('run') ? new Promise(() => {}) : 1) });
  const ac = new AbortController();
  const pending = kit.call('query', { query: 'slow' }, ctx(ac.signal));
  await sleep(10);
  ac.abort();
  const o = await pending;
  assert.deepEqual([o.outcome, (o as { policy?: string }).policy], ['refusal', 'cancelled']);
  assert.match((o as { message: string }).message, /Nothing this call ran had committed/);
  assert.ok(pool.log.some((s) => s.includes(`pg_cancel_backend(${pool.clients[0].processID})`)));
});

test('a call cancelled while it waits its turn never starts', async () => {
  const { kit } = make({ handler: async () => { await sleep(40); return 1; } });
  const ac = new AbortController();
  const first = kit.call('import', { iri: 'one' }, ctx());
  const second = kit.call('import', { iri: 'two' }, ctx(ac.signal));
  await sleep(5);
  ac.abort();
  const o = await second;
  await first;
  assert.equal((o as { policy?: string }).policy, 'cancelled');
  assert.ok(!events.includes('import:start:two'));
});

test('a call that finished before the cancel landed keeps its real outcome', async () => {
  const { kit } = make();
  const ac = new AbortController();
  const o = await kit.call('status', {}, ctx(ac.signal));
  ac.abort();
  assert.equal(o.outcome, 'result');
});

// ── fences ──────────────────────────────────────────────────────────────────

test('a url source must be https', async () => {
  const { kit, pool } = make();
  for (const url of ['http://example.org/a.ttl', 'file:///etc/passwd', 'ftp://x/y', 'not a url']) {
    const o = await kit.call('import', { iri: 'urn:a', url }, ctx());
    assert.equal((o as { policy?: string }).policy, 'invalid argument', url);
  }
  assert.equal(pool.clients.length, 0);
  assert.equal((await kit.call('import', { iri: 'urn:a', url: 'https://example.org/a.ttl' }, ctx())).outcome, 'result');
});

test('a file source must be inside a folder the server was told it may read', async () => {
  const { kit } = make({ fileRoots: ['/srv/rdf'] });
  assert.equal((await kit.call('import', { iri: 'urn:a', file: '/srv/rdf/sub/a.ttl' }, ctx())).outcome, 'result');
  for (const file of ['/etc/passwd', '/srv/rdf/../secret.ttl', '/srv/rdfx/a.ttl', 'relative.ttl'])
    assert.equal(((await kit.call('import', { iri: 'urn:a', file }, ctx())) as { policy?: string }).policy, 'invalid argument', file);
});

test('with no such folder named, every file source is refused', async () => {
  const o = await make().kit.call('import', { iri: 'urn:a', file: '/srv/rdf/a.ttl' }, ctx());
  assert.equal((o as { policy?: string }).policy, 'invalid argument');
  assert.match((o as { cure?: string }).cure ?? '', /CONSOLE_FILE_ROOTS/);
});

test('a module version must be a plain name, never a path', async () => {
  const { kit } = make();
  assert.equal((await kit.call('modules', { version: 'v3.11' }, ctx())).outcome, 'result');
  for (const version of ['../../etc', 'a/b', '..', 'v3 11'])
    assert.equal(((await kit.call('modules', { version }, ctx())) as { policy?: string }).policy, 'invalid argument', version);
});

test('sync roots are a colon-separated list, and each must be an allowed folder', async () => {
  events.length = 0;
  const pool = new FakePool(() => 1);
  const withRoots: Instantiate = (C, S, ENV) => {
    const inst = stub(C, S, ENV);
    return { ...inst, TOOLS: { ...inst.TOOLS, pgrdf_sync: { desc: 'Sync.', args: { roots: 'dirs' }, req: ['roots'], run: async (a) => ({ roots: a.roots }) } } };
  };
  const kit = createToolkit({ config: readConfig({ PGRDF_INSTANCE: 'demo' }), pool, instantiate: withRoots, fileRoots: ['/srv/a', '/srv/b'], pkg: { name: 'x', version: '0' } });
  assert.equal((await kit.call('sync', { roots: '/srv/a:/srv/b/sub' }, ctx())).outcome, 'result');
  assert.equal(((await kit.call('sync', { roots: '/srv/a:/etc' }, ctx())) as { policy?: string }).policy, 'invalid argument');
});

// ── the tools that came from pgrdf-mcp ──────────────────────────────────────

test('the copied registry holds pgrdf-mcp\'s tools, and reload is not among them', async () => {
  const { instantiate } = await import('./tools.js');
  const kit = createToolkit({ config: readConfig({ PGRDF_INSTANCE: 'demo' }), pool: new FakePool(() => 1), instantiate, fileRoots: [], pkg: { name: 'pgrdf-web-console', version: '0.3.0-dev' } });
  const names = kit.capabilities().map((c) => c.name);
  assert.deepEqual(names, ['status', 'graphs', 'profile', 'shapes', 'graph_create', 'import', 'export', 'carve', 'graph_op', 'query', 'update',
    'explain', 'derive', 'materialize', 'validate', 'checkpoint', 'admit', 'modules', 'backup', 'fingerprint', 'sync']);
  for (const c of kit.capabilities()) {
    assert.ok(c.description.length > 20, c.name);
    assert.ok(c.args.some((a) => a.name === 'timeout_s'), `${c.name} takes a budget`);
  }
});

test('the copied registry knows which tools write and which take the long budget', async () => {
  const { instantiate } = await import('./tools.js');
  const kit = createToolkit({ config: readConfig({ PGRDF_INSTANCE: 'demo' }), pool: new FakePool(() => 1), instantiate, fileRoots: [], pkg: { name: 'x', version: '0' } });
  const by = Object.fromEntries(kit.capabilities().map((c) => [c.name, [c.class, c.budget_s]]));
  assert.deepEqual(by.query, ['read', 90]);
  assert.deepEqual(by.graphs, ['read', 90]);
  assert.deepEqual(by.export, ['read', 600]);
  assert.deepEqual(by.import, ['write', 600]);
  assert.deepEqual(by.checkpoint, ['write', 600]);
  assert.deepEqual(by.backup, ['read or write', 600]);
  assert.deepEqual(by.modules, ['read or write', 600]);
});

test('a copied tool refuses a bad budget by its own rule, before any statement', async () => {
  const { instantiate } = await import('./tools.js');
  const pool = new FakePool(() => 1);
  const kit = createToolkit({ config: readConfig({ PGRDF_INSTANCE: 'demo' }), pool, instantiate, fileRoots: [], pkg: { name: 'x', version: '0' } });
  const o = await kit.call('query', { query: 'ASK {}', timeout_s: 'soon' }, ctx());
  assert.deepEqual([o.outcome, (o as { policy?: string }).policy], ['refusal', 'invalid argument']);
  assert.equal(pool.log.length, 0);
});
