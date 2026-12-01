import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { readConfig } from '../core/config.ts';
import { createCore } from '../core/core.ts';
import { FakeEngine, graphRow } from '../core/testing/fake-engine.ts';
import { createConsoleServer } from './http.ts';

const uiDir = mkdtempSync(join(tmpdir(), 'console-ui-'));
writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>console</title>');
writeFileSync(join(uiDir, 'app.js'), 'export {};');

const open: Array<() => Promise<void>> = [];
after(async () => { for (const close of open) await close(); });

async function start(over: { env?: Record<string, string>; allowedHosts?: string[]; feedIntervalMs?: number } = {}) {
  const engine = new FakeEngine();
  engine.graphs = [
    graphRow({ graph_id: 1, iri: 'urn:example:a', asserted: 1200, source_sha256: 'abc', source_loads: 2, change_seq: 41 }),
    graphRow({ graph_id: 2, iri: 'urn:example:b', asserted: 30 }),
  ];
  engine.triples['urn:example:a'] = [['urn:s', 'urn:p', 'o1'], ['urn:s', 'urn:p', 'o2']];
  engine.shapes['urn:example:a'] = { classes: [['urn:C', 9]], predicates: [['urn:p', 40]] };
  const core = createCore(readConfig({ PGRDF_INSTANCE: 'demo', ...over.env }), engine);
  const app = createConsoleServer({ core, uiDir, allowedHosts: over.allowedHosts ?? [], feedIntervalMs: over.feedIntervalMs ?? 10 });
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  open.push(() => app.close());
  const port = (app.server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const get = (path: string, headers: Record<string, string> = {}) => fetch(base + path, { headers });
  const post = (path: string, headers: Record<string, string> = { 'content-type': 'application/json' }, body = '{}') =>
    fetch(base + path, { method: 'POST', headers, body });
  return { engine, base, port, get, post };
}
const glance = (iri: string) => `/api/graphs/glance?iri=${encodeURIComponent(iri)}`;
const shape = (iri: string, part: string, extra = '') => `/api/graphs/shape?iri=${encodeURIComponent(iri)}&part=${part}${extra}`;

/** A request with a Host header of our choosing, which fetch does not allow. */
function rawGet(port: number, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/health', headers: { host } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    }).on('error', reject);
  });
}

// ── serving rules ───────────────────────────────────────────────────────────

test('health says the process is up and asks the database nothing', async () => {
  const { engine, get } = await start();
  const res = await get('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(engine.calls.length, 0);
});

test('a request whose Host is not a loopback name is refused with 403', async () => {
  const { port } = await start();
  const res = await rawGet(port, 'evil.example');
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.body).policy, 'host not allowed');
});

test('a host named in the allowed list is served', async () => {
  const { port } = await start({ allowedHosts: ['console.internal'] });
  assert.equal((await rawGet(port, 'console.internal:8443')).status, 200);
});

test('a request that can change something must be JSON', async () => {
  const { post } = await start();
  const res = await post(shape('urn:example:a', 'classes'), { 'content-type': 'text/plain' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).policy, 'content type');
});

test('a request that can change something is refused from another origin', async () => {
  const { post, base } = await start();
  const foreign = await post(shape('urn:example:a', 'classes'), { 'content-type': 'application/json', origin: 'https://evil.example' });
  assert.equal(foreign.status, 403);
  assert.equal((await foreign.json()).policy, 'origin not allowed');
  const own = await post(shape('urn:example:a', 'classes'), { 'content-type': 'application/json', origin: base });
  assert.equal(own.status, 200);
});

test('no response carries a CORS header', async () => {
  const { get } = await start();
  const res = await get('/api/graphs', { origin: 'https://evil.example' });
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('an unknown API route is a 404 refusal, in JSON', async () => {
  const { get } = await start();
  const res = await get('/api/nope');
  assert.equal(res.status, 404);
  assert.deepEqual([(await res.json()).outcome, res.headers.get('content-type')], ['refusal', 'application/json; charset=utf-8']);
});

// ── the UI's files ──────────────────────────────────────────────────────────

test('the root serves the UI page, with a policy that allows only its own origin', async () => {
  const { get } = await start();
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
  assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  assert.match(await res.text(), /<title>console<\/title>/);
});

test('a UI file is served with its own content type', async () => {
  const { get } = await start();
  const res = await get('/app.js');
  assert.match(res.headers.get('content-type') ?? '', /javascript/);
});

test('a path that climbs out of the UI folder is not served', async () => {
  const { get } = await start();
  for (const path of ['/..%2f..%2fpackage.json', '/%2e%2e/%2e%2e/package.json', '/nope.js'])
    assert.equal((await get(path)).status, 404, path);
});

// ── the door ────────────────────────────────────────────────────────────────

test('the door route gives the identity and what the server is set to', async () => {
  const { get } = await start({ env: { PGRDF_DOOR: 'demo.local' } });
  const body = await (await get('/api/door')).json();
  assert.equal(body.outcome, 'result');
  assert.equal(body.door, 'demo.local');
  assert.equal(body.data.engine.version, '0.6.42');
  assert.equal(typeof body.data.server.shape_auto_max_triples, 'number');
});

test('below the engine floor the door still answers, and every read is a refusal that says why', async () => {
  const { engine, get } = await start();
  engine.id.version = '0.6.41';
  const door = await (await get('/api/door')).json();
  assert.deepEqual([door.outcome, door.data.floor.met], ['result', false]);
  const list = await get('/api/graphs');
  assert.equal(list.status, 200, 'the core answered; the status is about the request');
  assert.equal((await list.json()).policy, 'engine floor');
});

// ── the list ────────────────────────────────────────────────────────────────

test('the list gives totals and slim rows', async () => {
  const { get } = await start();
  const body = await (await get('/api/graphs')).json();
  assert.equal(body.outcome, 'result');
  assert.equal(body.data.totals.graphs_listed, 2);
  assert.deepEqual(body.data.graphs.map((g: { iri: string }) => g.iri), ['urn:example:a', 'urn:example:b']);
  assert.equal(body.data.graphs[0].source_sha256, undefined, 'the rest of a row arrives with its glance');
});

test('asking for the list again when nothing changed costs a 304', async () => {
  const { get } = await start();
  const first = await get('/api/graphs');
  const tag = first.headers.get('etag');
  assert.ok(tag);
  const again = await get('/api/graphs', { 'if-none-match': tag });
  assert.equal(again.status, 304);
  assert.equal(await again.text(), '');
});

test('a lock changes the list even though the change sequence did not move', async () => {
  const { engine, get } = await start();
  const tag = (await get('/api/graphs')).headers.get('etag') ?? '';
  engine.graphs[0].locked = true;
  assert.equal((await get('/api/graphs', { 'if-none-match': tag })).status, 200);
});

test('a database that cannot be reached is a 503 fault', async () => {
  const { engine, get } = await start();
  engine.failNext('identity', new Error('connect ECONNREFUSED 127.0.0.1:5432'));
  const res = await get('/api/graphs');
  assert.equal(res.status, 503);
  assert.equal((await res.json()).outcome, 'fault');
});

test('a list too large for one response is refused, not sent', async () => {
  const { engine, get } = await start();
  engine.graphs = Array.from({ length: 2500 }, (_, i) => graphRow({ graph_id: i + 1, iri: `urn:example:${'x'.repeat(60)}:${i}` }));
  const res = await get('/api/graphs');
  const text = await res.text();
  assert.ok(text.length < 4096);
  assert.equal(JSON.parse(text).policy, 'response size');
});

// ── the glance ──────────────────────────────────────────────────────────────

test('the glance is the full row, a sample, and the shape the server already has', async () => {
  const { get } = await start();
  const res = await get(glance('urn:example:a'));
  const text = await res.text();
  const body = JSON.parse(text);
  assert.equal(body.outcome, 'result');
  assert.equal(body.data.iri, 'urn:example:a');
  assert.equal(body.data.row.source_sha256, 'abc');
  assert.match(body.data.row.source_sha256_covers, /last of 2 loads/);
  assert.deepEqual(body.data.sample, { state: 'ok', triples: [['urn:s', 'urn:p', 'o1'], ['urn:s', 'urn:p', 'o2']] });
  assert.deepEqual(body.data.shape, { state: 'absent' });
  assert.ok(text.length <= 8192, `glance is ${text.length} bytes`);
});

test('the glance never computes a shape', async () => {
  const { engine, get } = await start();
  await get(glance('urn:example:a'));
  assert.equal(engine.count('shape'), 0);
});

test('a glance at a graph that does not exist is a refusal that names it', async () => {
  const { get } = await start();
  const res = await get(glance('urn:example:nope'));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).policy, 'unknown graph');
});

test('a glance without a graph name is the server\'s own 400', async () => {
  const { get } = await start();
  const res = await get('/api/graphs/glance');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).policy, 'missing argument');
});

test('a sample that is too slow does not hold the glance: the row comes back and the sample says why not', async () => {
  const { engine, get } = await start();
  engine.delayMs.sample = 2000;
  const t0 = Date.now();
  const body = await (await get(glance('urn:example:a'))).json();
  assert.ok(Date.now() - t0 < 600, 'bounded by the sample budget, not by the slow read');
  assert.equal(body.data.row.asserted, 1200);
  assert.equal(body.data.sample.state, 'unavailable');
  assert.equal(body.data.sample.policy, 'call budget');
});

test('a glance whose caller left stops its reads', async () => {
  const { engine, base } = await start();
  engine.delayMs.sample = 80;
  const ac = new AbortController();
  const pending = fetch(base + glance('urn:example:a'), { signal: ac.signal }).catch(() => null);
  await new Promise((r) => setTimeout(r, 20));
  ac.abort();
  await pending;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(engine.cancelled, 1);
});

// ── the shape ───────────────────────────────────────────────────────────────

test('a shape part is computed on request and then shows in the glance as cached', async () => {
  const { get, post } = await start();
  const body = await (await post(shape('urn:example:a', 'classes'))).json();
  assert.equal(body.outcome, 'result');
  assert.deepEqual(body.data.rows, [['urn:C', 9]]);
  assert.deepEqual([body.data.part, body.data.stored, body.data.from_cache], ['classes', true, false]);
  const g = (await (await get(glance('urn:example:a'))).json()).data.shape;
  assert.equal(g.state, 'cached');
  assert.deepEqual(g.classes.rows, [['urn:C', 9]]);
  assert.equal(g.change_seq, 41);
});

test('a part the server already has for this content is not computed again', async () => {
  const { engine, post } = await start();
  await post(shape('urn:example:a', 'classes'));
  const again = await (await post(shape('urn:example:a', 'classes'))).json();
  assert.equal(again.data.from_cache, true);
  assert.equal(engine.count('shape'), 1);
});

test('it is computed again when asked with force', async () => {
  const { engine, post } = await start();
  await post(shape('urn:example:a', 'classes'));
  await post(shape('urn:example:a', 'classes', '&force=1'));
  assert.equal(engine.count('shape'), 2);
});

test('once the graph has changed, the glance shows the old shape as stale', async () => {
  const { engine, get, post } = await start();
  await post(shape('urn:example:a', 'classes'));
  engine.graphs[0].change_seq = 42;
  const g = (await (await get(glance('urn:example:a'))).json()).data.shape;
  assert.equal(g.state, 'stale');
  assert.deepEqual(g.classes.rows, [['urn:C', 9]]);
});

test('a shape computed while the graph was being written is returned but not kept', async () => {
  const { engine, get, post } = await start();
  engine.duringShape = () => { engine.graphs[0].change_seq++; };
  const body = await (await post(shape('urn:example:a', 'classes'))).json();
  assert.deepEqual([body.outcome, body.data.stored], ['result', false]);
  engine.duringShape = null;
  assert.equal((await (await get(glance('urn:example:a'))).json()).data.shape.state, 'absent');
});

test('a shape of a graph with unverified counts is returned but not kept', async () => {
  const { engine, post } = await start();
  engine.graphs[0].counts_verified = false;
  assert.equal((await (await post(shape('urn:example:a', 'classes'))).json()).data.stored, false);
});

test('while a part is being computed, the glance says so', async () => {
  const { engine, get, post } = await start();
  engine.delayMs.shape = 80;
  const pending = post(shape('urn:example:a', 'predicates'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await (await get(glance('urn:example:a'))).json()).data.shape.state, 'computing');
  await pending;
});

test('a shape whose caller left is cancelled, and nothing is kept', async () => {
  const { engine, base, get } = await start();
  engine.delayMs.shape = 200;
  const ac = new AbortController();
  const pending = fetch(base + shape('urn:example:a', 'predicates'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: ac.signal }).catch(() => null);
  await new Promise((r) => setTimeout(r, 30));
  ac.abort();
  await pending;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(engine.cancelled, 1);
  assert.equal((await (await get(glance('urn:example:a'))).json()).data.shape.state, 'absent');
});

test('an unknown shape part is the core\'s refusal', async () => {
  const { post } = await start();
  const res = await post(shape('urn:example:a', 'everything'));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).policy, 'invalid argument');
});

// ── events ──────────────────────────────────────────────────────────────────

test('the event stream names a graph when an act on it commits', async () => {
  const { engine, base } = await start({ feedIntervalMs: 10 });
  engine.completeBelow = 11;
  const ac = new AbortController();
  const res = await fetch(`${base}/api/events`, { signal: ac.signal });
  assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
  const reader = res.body!.getReader();
  await new Promise((r) => setTimeout(r, 40));       // the follower has its cursor by now
  engine.acts.push({ xact: 11, act_id: 1, graph_id: 1, graph_iri: 'urn:example:a', act: 'load' });
  engine.completeBelow = 12;
  let text = '';
  const deadline = Date.now() + 2000;
  while (!text.includes('event: inventory') && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  ac.abort();
  assert.match(text, /event: inventory\ndata: \{"changed":\["urn:example:a"\]\}/);
});

test('the feed is followed only while somebody listens', async () => {
  const { engine, base } = await start({ feedIntervalMs: 10 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(engine.count('feed'), 0);
  const ac = new AbortController();
  await fetch(`${base}/api/events`, { signal: ac.signal });
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(engine.count('feed') > 0);
  ac.abort();
  await new Promise((r) => setTimeout(r, 40));
  const polls = engine.count('feed');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(engine.count('feed'), polls);
});

test('a glance stays within 8 KB even when the sampled values are large', async () => {
  const { engine, get } = await start();
  engine.triples['urn:example:a'] = Array.from({ length: 10 }, (_, i) =>
    [`urn:s:${'s'.repeat(400)}:${i}`, `urn:p:${'p'.repeat(400)}`, 'o'.repeat(20000)] as [string, string, string]);
  const text = await (await get(glance('urn:example:a'))).text();
  assert.equal(JSON.parse(text).data.sample.triples.length, 10);
  assert.ok(Buffer.byteLength(text) <= 8192, `glance is ${Buffer.byteLength(text)} bytes`);
});
