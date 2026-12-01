// The MCP endpoint: Streamable HTTP, stateless, POST only.
//
// One JSON-RPC message per request. There is no session and no stream to open: a caller
// that wants to stop a tool closes its connection, and that cancels the running statement.
// Tools are reached through Core.call and nothing else, so an agent here and a person in
// the UI get the same outcome for the same call.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { CORE, type Core, type Outcome } from '../../core/index.ts';
import { BodyTooLarge, readBody } from '../body.ts';

const VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18'];
const PROTOCOL_META = 'io.modelcontextprotocol/protocolVersion';
const BODY_CEILING_BYTES = 4 * 1024 * 1024;

type Id = string | number;
interface Message { jsonrpc?: unknown; id?: Id | null; method?: unknown; params?: Record<string, unknown> & { _meta?: Record<string, unknown> } }

/** The two text blocks of a tool result: the plain text for a person, the document for the agent. */
function toolResult(o: Outcome): { content: unknown[]; isError: boolean } {
  const forUser = (text: string) => ({ type: 'text', text, annotations: { audience: ['user'], priority: 1 } });
  const forAgent = (doc: unknown) => ({ type: 'text', text: JSON.stringify(doc, null, 2), annotations: { audience: ['assistant'], priority: 0.3 } });
  if (o.outcome === 'result') return { content: [...(o.text ? [forUser(o.text)] : []), forAgent(o.data)], isError: false };
  const advice = o.outcome === 'refusal' ? o.cure : o.hint;
  return {
    content: [forUser(`${o.text}\n\n`), forAgent({
      ok: false, ...(o.outcome === 'refusal' ? { refused: true } : { fault: true }), outcome: o.outcome,
      ...(o.outcome === 'refusal' && o.policy ? { policy: o.policy } : {}), ...(o.sqlstate ? { sqlstate: o.sqlstate } : {}),
      ...(o.outcome === 'refusal' && o.class ? { class: o.class } : {}), error: o.message,
      ...(advice ? { hint: advice } : {}), ...(o.detail ? { detail: o.detail } : {}),
    })],
    isError: true,
  };
}

export function createMcp({ core }: { core: Core }): { handle(req: IncomingMessage, res: ServerResponse): Promise<void> } {
  const serverInfo = { name: CORE.name, version: CORE.version };
  const META = { 'io.modelcontextprotocol/serverInfo': serverInfo };
  // Calls in flight by request id, for a client on an older revision that cancels with a
  // notification. Ids belong to their client, so two clients can use the same one.
  const inFlight = new Map<Id, Set<AbortController>>();

  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
    res.end(JSON.stringify(body));
  };
  const fail = (res: ServerResponse, status: number, id: Id | null, code: number, message: string, data?: unknown) =>
    json(res, status, { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  const ok = (id: Id, result: Record<string, unknown>) => ({ jsonrpc: '2.0', id, result: { resultType: 'complete', _meta: META, ...result } });

  const tools = () => core.capabilities().map((c) => ({
    name: c.tool, description: c.description,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(c.args.map((a) => [a.name, { type: 'string', description: a.description }])),
      required: c.args.filter((a) => a.required).map((a) => a.name),
      additionalProperties: false,
    },
  }));

  async function callTool(req: IncomingMessage, res: ServerResponse, id: Id, params: Message['params']): Promise<void> {
    const ac = new AbortController();
    // Closing the connection is how a caller cancels.
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    const set = inFlight.get(id) ?? new Set();
    inFlight.set(id, set.add(ac));
    let outcome: Outcome;
    try {
      const args = params?.arguments;
      outcome = await core.call(String(params?.name ?? ''), args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {}, { signal: ac.signal });
    } finally {
      set.delete(ac);
      if (!set.size) inFlight.delete(id);
    }
    if (ac.signal.aborted || res.destroyed) return;          // the caller withdrew: nothing is sent
    const message = ok(id, toolResult(outcome));
    if (!/\btext\/event-stream\b/.test(req.headers.accept ?? '')) return json(res, 200, message);
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    res.end(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  }

  return {
    async handle(req, res) {
      if (req.method !== 'POST') return fail(res.setHeader('allow', 'POST'), 405, null, -32600, 'this endpoint serves POST only');
      const origin = req.headers.origin;
      if (origin) {
        let host: string | null = null;
        try { host = new URL(origin).host; } catch { /* not an origin */ }
        if (host !== req.headers.host) return fail(res, 403, null, -32600, `requests from ${origin} are not served`);
      }

      let msg: Message;
      try {
        msg = JSON.parse(await readBody(req, BODY_CEILING_BYTES));
      } catch (e) {
        return e instanceof BodyTooLarge ? fail(res, 413, null, -32600, e.message) : fail(res, 400, null, -32700, 'the body is not JSON');
      }
      if (msg === null || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string')
        return fail(res, 400, null, -32600, 'the body must be one JSON-RPC 2.0 message');
      const { method, params } = msg;
      const id = msg.id ?? null;

      const inHeader = req.headers['mcp-protocol-version'];
      const inMessage = params?._meta?.[PROTOCOL_META];
      for (const asked of [inHeader, inMessage])
        if (asked !== undefined && !VERSIONS.includes(String(asked)))
          return fail(res, 400, id, -32022, 'Unsupported protocol version', { supported: VERSIONS, requested: asked });
      if (inHeader !== undefined && inMessage !== undefined && inHeader !== inMessage)
        return fail(res, 400, id, -32020, 'the MCP-Protocol-Version header and the message name different revisions', { header: inHeader, message: inMessage });

      if (id === null) {
        // A notification is never answered. One of them does something: an older client's cancel.
        if (method === 'notifications/cancelled') {
          const waiting = inFlight.get(params?.requestId as Id);
          if (waiting?.size === 1) for (const ac of waiting) ac.abort();   // two callers with one id: neither is guessed at
        }
        res.writeHead(202);
        res.end();
        return;
      }

      switch (method) {
        case 'server/discover':
          return json(res, 200, ok(id, {
            supportedVersions: VERSIONS, capabilities: { tools: {} }, serverInfo,
            instructions: `${serverInfo.name} ${serverInfo.version}: the pgRDF stable surface under the door contract, served for door ${core.door}. `
              + 'Order: import → materialize → validate → checkpoint. Refusals are typed (SQLSTATE and cure); faults are never judgments; empty is an answer.',
          }));
        case 'initialize':
          return json(res, 200, ok(id, {
            protocolVersion: VERSIONS.includes(String(params?.protocolVersion)) ? params?.protocolVersion : '2025-11-25',
            capabilities: { tools: {} }, serverInfo,
          }));
        case 'tools/list':
          return json(res, 200, ok(id, { tools: tools(), ttlMs: 3_600_000, cacheScope: 'public' }));
        case 'tools/call':
          return callTool(req, res, id, params);
        case 'ping':
          return json(res, 200, ok(id, {}));
        default:
          return fail(res, 200, id, -32601, `method '${method}' not found`);
      }
    },
  };
}
