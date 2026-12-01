import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { startStubApp } from './testing/stub-app.ts';

const open: Array<() => Promise<void>> = [];
after(async () => { for (const close of open) await close(); });
const start = async (env?: Record<string, string>) => { const app = await startStubApp(env); open.push(app.close); return app; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('the registry route lists every capability with its class, budget and arguments', async () => {
  const { get } = await start();
  const body = await (await get('/api/capabilities')).json();
  assert.equal(body.outcome, 'result');
  assert.deepEqual(body.data.capabilities.map((c: { name: string }) => c.name), ['status', 'query', 'import']);
  const q = body.data.capabilities[1];
  assert.deepEqual([q.class, q.budget_s, q.args[0].name, q.args[0].required], ['read', 90, 'query', true]);
});

test('a call answers with an envelope: the call, the door, the outcome and its data', async () => {
  const { post, seen } = await start({ PGRDF_DOOR: 'demo.local' });
  const res = await post('/api/call/query', { args: { query: 'ASK {}' } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.match(body.call.id, /^c-\d+$/);
  assert.deepEqual([body.call.capability, body.call.state, body.call.budget_s, typeof body.call.elapsed_ms], ['query', 'finished', 90, 'number']);
  assert.deepEqual([body.door, body.outcome, body.data], ['demo.local', 'result', { rows: ['ASK {}'] }]);
  assert.deepEqual(seen, [{ name: 'query', args: { query: 'ASK {}' } }]);
});

test('a call with no body runs with no arguments, and its text comes back when the tool has one', async () => {
  const { post } = await start();
  const body = await (await post('/api/call/status', '')).json();
  assert.deepEqual([body.outcome, body.text], ['result', 'STATUS ok\n\n']);
});

test('a refusal is a 200 with the refusal\'s own fields beside the call', async () => {
  const { post } = await start();
  const res = await post('/api/call/query', { args: { query: 'bad' } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual([body.outcome, body.sqlstate, body.cure, body.call.state], ['refusal', '42601', 'fix the query', 'finished']);
  assert.equal(body.data, undefined);
});

test('a fault that never reached the database is a 503', async () => {
  const { post } = await start();
  const res = await post('/api/call/query', { args: { query: 'down' } });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).outcome, 'fault');
});

test('a capability the registry does not hold is the core\'s refusal', async () => {
  const { post } = await start();
  const res = await post('/api/call/nope');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).policy, 'unknown capability');
});

test('a body that is not JSON, or whose args are not an object, is the server\'s own 400', async () => {
  const { post } = await start();
  for (const body of ['{not json', '[1,2]', '{"args": "x"}', '{"args": [1]}']) {
    const res = await post('/api/call/query', body);
    assert.equal(res.status, 400, body);
    assert.equal((await res.json()).policy, 'invalid body');
  }
});

test('a body over the ceiling is a 413 that names the ceiling', async () => {
  const { post } = await start();
  const res = await post('/api/call/query', { args: { query: 'x'.repeat(5 * 1024 * 1024) } });
  assert.equal(res.status, 413);
  assert.equal((await res.json()).policy, 'request size');
});

test('a read whose caller left is cancelled', async () => {
  const { post, aborted } = await start();
  const ac = new AbortController();
  const pending = post('/api/call/query', { args: { query: 'slow' } }, { 'content-type': 'application/json' }, ac.signal).catch(() => null);
  await sleep(40);
  ac.abort();
  await pending;
  await sleep(40);
  assert.deepEqual(aborted, ['query']);
});

test('a long-budget call keeps running when its caller leaves, and its envelope is kept by id', async () => {
  const { post, get, aborted } = await start();
  const ac = new AbortController();
  const pending = post('/api/call/import', { args: { iri: 'urn:a' } }, { 'content-type': 'application/json' }, ac.signal).catch(() => null);
  await sleep(30);
  const running = (await (await get('/api/calls')).json()).data.calls;
  assert.deepEqual([running.length, running[0].capability, running[0].state], [1, 'import', 'running']);
  ac.abort();
  await pending;
  await sleep(160);
  assert.deepEqual(aborted, []);
  const kept = await (await get(`/api/calls/${running[0].id}`)).json();
  assert.deepEqual([kept.call.state, kept.outcome, kept.data], ['finished', 'result', { loaded: 'urn:a' }]);
});

test('a running call can be cancelled by id', async () => {
  const { post, get, del, aborted } = await start();
  const pending = post('/api/call/import', { args: { iri: 'urn:a' } });
  await sleep(30);
  const id = (await (await get('/api/calls')).json()).data.calls[0].id;
  assert.equal((await del(`/api/calls/${id}`)).status, 200);
  const body = await (await pending).json();
  assert.deepEqual([body.outcome, body.policy, body.call.state], ['refusal', 'cancelled', 'cancelled']);
  assert.deepEqual(aborted, ['import']);
});

test('a call id nobody has is a 404', async () => {
  const { get, del } = await start();
  assert.equal((await get('/api/calls/c-9999')).status, 404);
  assert.equal((await del('/api/calls/c-9999')).status, 404);
});

test('the event stream says when a call starts and when it ends', async () => {
  const { base, post } = await start();
  const ac = new AbortController();
  const res = await fetch(`${base}/api/events`, { signal: ac.signal });
  const reader = res.body!.getReader();
  await post('/api/call/query', { args: { query: 'ASK {}' } });
  let text = '';
  const deadline = Date.now() + 2000;
  while (!/"state":"finished"/.test(text) && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  ac.abort();
  assert.match(text, /event: call\ndata: \{"id":"c-\d+","capability":"query","state":"running"/);
  assert.match(text, /event: call\ndata: \{"id":"c-\d+","capability":"query","state":"finished","outcome":"result"/);
});
