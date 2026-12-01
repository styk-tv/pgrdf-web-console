import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { startStubApp } from '../testing/stub-app.ts';

const open: Array<() => Promise<void>> = [];
after(async () => { for (const close of open) await close(); });
const start = async () => { const app = await startStubApp({ PGRDF_DOOR: 'demo.local' }); open.push(app.close); return app; };
const JSONH = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const rpc = (method: string, params?: unknown, id: number | null = 1) => ({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, ...(params ? { params } : {}) });
const call = (name: string, args: unknown = {}) => rpc('tools/call', { name, arguments: args });

test('server/discover says which protocol revisions and what this server offers', async () => {
  const { post } = await start();
  const res = await post('/mcp', rpc('server/discover'), JSONH);
  assert.equal(res.status, 200);
  const { result } = await res.json();
  assert.deepEqual(result.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18']);
  assert.deepEqual(result.capabilities, { tools: {} });
  assert.equal(result.serverInfo.name, 'pgrdf-web-console');
  assert.equal(result.resultType, 'complete');
  assert.match(result.instructions, /import → materialize → validate → checkpoint/);
});

test('tools/list gives every tool under its pgrdf_ name with a schema of text arguments', async () => {
  const { post } = await start();
  const { result } = await (await post('/mcp', rpc('tools/list'), JSONH)).json();
  assert.deepEqual(result.tools.map((t: { name: string }) => t.name), ['pgrdf_status', 'pgrdf_query', 'pgrdf_import']);
  assert.deepEqual(result.tools[1].inputSchema, {
    type: 'object',
    properties: { query: { type: 'string', description: 'query (required)' }, timeout_s: { type: 'string', description: 'budget' } },
    required: ['query'], additionalProperties: false,
  });
  assert.deepEqual([result.ttlMs, result.cacheScope], [3_600_000, 'public']);
});

test('tools/call answers with the text for a person and the reply document for the agent', async () => {
  const { post } = await start();
  const body = await (await post('/mcp', call('pgrdf_status'), { 'content-type': 'application/json', accept: 'application/json' })).json();
  assert.deepEqual([body.jsonrpc, body.id, body.result.isError], ['2.0', 1, false]);
  assert.deepEqual(body.result.content, [
    { type: 'text', text: 'STATUS ok\n\n', annotations: { audience: ['user'], priority: 1 } },
    { type: 'text', text: JSON.stringify({ ok: true, _door: 'demo.local' }, null, 2), annotations: { audience: ['assistant'], priority: 0.3 } },
  ]);
});

test('a tool with no text form answers with the reply document alone', async () => {
  const { post } = await start();
  const body = await (await post('/mcp', call('pgrdf_query', { query: 'ASK {}' }), { 'content-type': 'application/json', accept: 'application/json' })).json();
  assert.equal(body.result.content.length, 1);
  assert.deepEqual(JSON.parse(body.result.content[0].text), { rows: ['ASK {}'] });
});

test('a caller that accepts a stream gets tools/call as one server-sent message', async () => {
  const { post } = await start();
  const res = await post('/mcp', call('pgrdf_status'), JSONH);
  assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
  const text = await res.text();
  const m = /^event: message\ndata: (.+)\n\n$/m.exec(text);
  assert.ok(m, text);
  assert.equal(JSON.parse(m[1]).result.isError, false);
});

test('a refusal is an error result that keeps the SQLSTATE, the message and the cure', async () => {
  const { post } = await start();
  const body = await (await post('/mcp', call('pgrdf_query', { query: 'bad' }), { 'content-type': 'application/json', accept: 'application/json' })).json();
  assert.equal(body.result.isError, true);
  assert.equal(body.result.content[0].text, 'REFUSED syntax\n\n');
  assert.deepEqual(JSON.parse(body.result.content[1].text),
    { ok: false, refused: true, outcome: 'refusal', sqlstate: '42601', class: 'undefined_or_conflict', error: 'syntax error', hint: 'fix the query' });
});

test('a fault is an error result marked as a fault, never as a refusal', async () => {
  const { post } = await start();
  const body = await (await post('/mcp', call('pgrdf_query', { query: 'down' }), { 'content-type': 'application/json', accept: 'application/json' })).json();
  const doc = JSON.parse(body.result.content[1].text);
  assert.deepEqual([doc.ok, doc.fault, doc.refused, doc.outcome], [false, true, undefined, 'fault']);
});

test('ping answers with an empty result', async () => {
  const { post } = await start();
  const body = await (await post('/mcp', rpc('ping'), JSONH)).json();
  assert.deepEqual([body.id, body.result.resultType], [1, 'complete']);
});

test('initialize, for a client on an older revision, echoes a revision this server speaks', async () => {
  const { post } = await start();
  const body = await (await post('/mcp', rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } }), JSONH)).json();
  assert.equal(body.result.protocolVersion, '2025-06-18');
  const other = await (await post('/mcp', rpc('initialize', { protocolVersion: '2019-01-01' }), JSONH)).json();
  assert.equal(other.result.protocolVersion, '2025-11-25');
});

test('a notification is accepted with 202 and no body', async () => {
  const { post } = await start();
  const res = await post('/mcp', rpc('notifications/initialized', undefined, null), JSONH);
  assert.equal(res.status, 202);
  assert.equal(await res.text(), '');
});

test('a method this server does not have is a JSON-RPC error', async () => {
  const { post } = await start();
  const body = await (await post('/mcp', rpc('resources/list'), JSONH)).json();
  assert.equal(body.error.code, -32601);
});

test('a body that is not one JSON-RPC message is a parse or request error', async () => {
  const { post } = await start();
  const bad = await post('/mcp', '{nope', JSONH);
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, -32700);
  const batch = await post('/mcp', [rpc('ping')], JSONH);
  assert.equal(batch.status, 400);
  assert.equal((await batch.json()).error.code, -32600);
});

test('a protocol revision this server does not speak is refused, naming the ones it does', async () => {
  const { post } = await start();
  const res = await post('/mcp', rpc('tools/list'), { ...JSONH, 'mcp-protocol-version': '2019-01-01' });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.code, -32022);
  assert.deepEqual(body.error.data.supported, ['2026-07-28', '2025-11-25', '2025-06-18']);
});

test('the revision in the header and the one in the message must agree', async () => {
  const { post } = await start();
  const res = await post('/mcp', rpc('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-11-25' } }),
    { ...JSONH, 'mcp-protocol-version': '2026-07-28' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, -32020);
});

test('only POST is served: there is no stream to open and no session to end', async () => {
  const { get, del } = await start();
  const res = await get('/mcp');
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'POST');
  assert.equal((await del('/mcp')).status, 405);
});

test('a request from another origin is refused', async () => {
  const { post, base } = await start();
  assert.equal((await post('/mcp', rpc('ping'), { ...JSONH, origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('/mcp', rpc('ping'), { ...JSONH, origin: base })).status, 200);
});

test('a caller that closes its connection cancels the tool it was waiting for', async () => {
  const { post, aborted } = await start();
  const ac = new AbortController();
  const pending = post('/mcp', call('pgrdf_query', { query: 'slow' }), JSONH, ac.signal).catch(() => null);
  await new Promise((r) => setTimeout(r, 40));
  ac.abort();
  await pending;
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(aborted, ['query']);
});

test('the endpoint reaches tools only through the core: the wrong role refuses every tool', async () => {
  const { post, engine, seen } = await start();
  engine.id.role = 'postgres';
  const body = await (await post('/mcp', call('pgrdf_status'), { 'content-type': 'application/json', accept: 'application/json' })).json();
  assert.equal(body.result.isError, true);
  assert.equal(JSON.parse(body.result.content[1].text).policy, 'bench assertion (current_user)');
  assert.deepEqual(seen, []);
});
