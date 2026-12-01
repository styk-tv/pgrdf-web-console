// The JSON API. Every answer is one of the core's three outcomes. The HTTP status says
// what happened to the request, never what the engine decided: 200 whenever the core
// answered, a 4xx when this server turned the request away itself, 503 when the database
// could not be reached at all.
//
// The graph routes here are the only code outside the core that composes core reads.

import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ContentKey, Core, Outcome, Refusal, ShapePart } from '../../core/index.ts';
import { BodyTooLarge, readBody } from '../body.ts';
import { createFollower } from './feed-follower.ts';
import { createSummaryCache } from './summary-cache.ts';

/** Nothing larger than this goes to the UI unless the user asked for it. */
const RESPONSE_CEILING_BYTES = 256 * 1024;
const KEEP_ALIVE_MS = 20_000;
/** The most a request body may hold: enough for a pasted source, not for a whole large graph. */
const BODY_CEILING_BYTES = 4 * 1024 * 1024;
/** Finished calls are kept in memory for a while. The database is the record; this server is not. */
const KEPT_CALLS = 100;

interface CallEntry {
  id: string;
  capability: string;
  state: 'running' | 'finished' | 'cancelled';
  started: number;
  elapsed_ms: number;
  budget_s: number | null;
  ac: AbortController;
  outcome: Outcome | null;
}

export interface ApiOptions {
  core: Core;
  feedIntervalMs: number;
  shapeAutoMaxTriples: number;
}
export interface Api {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void>;
  close(): void;
}

export function refusal(door: string, policy: string, message: string, cure?: string): Refusal {
  return {
    outcome: 'refusal', door, policy, message, ...(cure ? { cure } : {}),
    text: `REFUSED   ${policy}\n${message}\n${cure ? `cure      ${cure}\n` : ''}door      ${door}\n`,
  };
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(text);
}

const isParts = (part: string): part is ShapePart => part === 'classes' || part === 'predicates';
const sameContent = (a: ContentKey, b: ContentKey) =>
  a.graph_id === b.graph_id && a.counts_scanned_at === b.counts_scanned_at && a.change_seq === b.change_seq && a.verified === b.verified;

export function createApi({ core, feedIntervalMs, shapeAutoMaxTriples }: ApiOptions): Api {
  const door = core.door;
  const cache = createSummaryCache();
  const computing = new Map<number, number>();     // graph id → shape parts being computed now
  const listeners = new Set<ServerResponse>();
  const broadcast = (event: string, data: unknown) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of listeners) res.write(frame);
  };
  const follower = createFollower({ core, onChange: (changed) => broadcast('inventory', { changed }) });

  // ── calls ────────────────────────────────────────────────────────────────
  const calls = new Map<string, CallEntry>();
  let serial = 0;
  const view = (c: CallEntry) => ({
    id: c.id, capability: c.capability, state: c.state,
    elapsed_ms: c.state === 'running' ? Date.now() - c.started : c.elapsed_ms, budget_s: c.budget_s,
  });
  /** The call, the door, then the outcome's own fields. */
  const envelope = (c: CallEntry) => {
    const { door: from, ...rest } = c.outcome as Outcome;
    return { call: view(c), door: from, ...rest };
  };
  const announce = (c: CallEntry) => broadcast('call', {
    id: c.id, capability: c.capability, state: c.state, ...(c.outcome ? { outcome: c.outcome.outcome } : {}), elapsed_ms: view(c).elapsed_ms,
  });
  const invalidBody = (res: ServerResponse) =>
    sendJson(res, 400, refusal(door, 'invalid body', 'the body must be JSON of the form { "args": { … } }, or empty'));

  async function callRoute(req: IncomingMessage, res: ServerResponse, name: string): Promise<void> {
    let body: unknown;
    try {
      const text = await readBody(req, BODY_CEILING_BYTES);
      body = text.trim() ? JSON.parse(text) : {};
    } catch (e) {
      if (e instanceof BodyTooLarge)
        return sendJson(res, 413, refusal(door, 'request size', `${e.message}, the most this server takes in one request`,
          'send less inline: a url or a file source carries a source of any size'));
      return invalidBody(res);
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return invalidBody(res);
    const args = (body as { args?: unknown }).args ?? {};
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return invalidBody(res);

    const cap = core.capabilities().find((c) => c.name === name || c.tool === name);
    const entry: CallEntry = {
      id: `c-${String(++serial).padStart(4, '0')}`, capability: cap?.name ?? name, state: 'running',
      started: Date.now(), elapsed_ms: 0, budget_s: cap?.budget_s ?? null, ac: new AbortController(), outcome: null,
    };
    calls.set(entry.id, entry);
    announce(entry);
    // A read whose caller left is cancelled, so nothing runs for nobody. A long-budget
    // call goes on: it may be half way through a write, and its answer is kept by id.
    res.on('close', () => { if (!res.writableEnded && !cap?.long) entry.ac.abort(); });

    const outcome = await core.call(name, args as Record<string, unknown>, { signal: entry.ac.signal });
    entry.outcome = outcome;
    entry.elapsed_ms = Date.now() - entry.started;
    entry.state = outcome.outcome === 'refusal' && outcome.policy === 'cancelled' ? 'cancelled' : 'finished';
    announce(entry);
    for (const [id, c] of calls) {
      if (calls.size <= KEPT_CALLS) break;
      if (c.state !== 'running') calls.delete(id);
    }
    if (res.destroyed || res.writableEnded) return;
    sendJson(res, outcome.outcome === 'fault' && !outcome.sqlstate ? 503 : 200, envelope(entry));
  }

  const noSuchCall = (res: ServerResponse, id: string) =>
    sendJson(res, 404, refusal(door, 'no such call', `no call has the id '${id}': it never ran here, or it is no longer kept`));

  /** Sends an outcome. A body over the ceiling is replaced by a refusal that says so. */
  function send(res: ServerResponse, outcome: Outcome, headers: Record<string, string> = {}): void {
    const text = JSON.stringify(outcome);
    if (Buffer.byteLength(text) > RESPONSE_CEILING_BYTES) {
      sendJson(res, 200, refusal(door, 'response size',
        `this answer is ${Buffer.byteLength(text)} bytes, over the ${RESPONSE_CEILING_BYTES}-byte ceiling for one response, so it was not sent`,
        'ask for less: narrow the request'));
      return;
    }
    // A fault with no SQLSTATE never reached a database that could answer.
    sendJson(res, outcome.outcome === 'fault' && !outcome.sqlstate ? 503 : 200, text, headers);
  }

  /** Aborts when the caller leaves before the answer is sent, so nothing keeps running for nobody. */
  function untilGone(res: ServerResponse): AbortSignal {
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    return ac.signal;
  }

  const missing = (res: ServerResponse, name: string) =>
    sendJson(res, 400, refusal(door, 'missing argument', `the '${name}' query parameter is required`));

  async function doorRoute(res: ServerResponse): Promise<void> {
    const id = await core.identity({ signal: untilGone(res) });
    if (id.outcome !== 'result') return send(res, id);
    send(res, { ...id, data: { ...id.data, server: { shape_auto_max_triples: shapeAutoMaxTriples, feed_interval_ms: feedIntervalMs } } });
  }

  async function listRoute(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const list = await core.list({ signal: untilGone(res) });
    if (list.outcome !== 'result') return send(res, list);
    // Computed over the rows as sent. The change sequences alone would miss a lock or a
    // change of owner, which leave a graph's sequence where it was.
    const etag = `"${createHash('sha1').update(JSON.stringify(list.data)).digest('base64url')}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control': 'no-cache' });
      res.end();
      return;
    }
    send(res, list, { etag });
  }

  async function glanceRoute(res: ServerResponse, url: URL): Promise<void> {
    const iri = url.searchParams.get('iri');
    if (!iri) return missing(res, 'iri');
    const signal = untilGone(res);
    // Side by side, on two connections. The sample has its own small budget, so the
    // glance never waits longer than that for it.
    const [row, sample] = await Promise.all([core.row(iri, { signal }), core.sample(iri, { signal })]);
    if (signal.aborted) return;
    if (row.outcome !== 'result') return send(res, row);
    const held = cache.lookup(row.data.key);
    send(res, {
      outcome: 'result', door,
      data: {
        iri,
        row: row.data,
        sample: sample.outcome === 'result'
          ? { state: 'ok', triples: sample.data }
          : { state: 'unavailable', outcome: sample.outcome, ...('policy' in sample && sample.policy ? { policy: sample.policy } : {}),
              ...(sample.sqlstate ? { sqlstate: sample.sqlstate } : {}), message: sample.message },
        // The glance never computes a shape. It reports what the server already holds.
        shape: computing.has(row.data.key.graph_id) ? { ...held, state: 'computing' } : held,
      },
    });
  }

  async function shapeRoute(res: ServerResponse, url: URL): Promise<void> {
    const iri = url.searchParams.get('iri');
    const part = url.searchParams.get('part');
    if (!iri) return missing(res, 'iri');
    if (!part) return missing(res, 'part');
    const signal = untilGone(res);

    const before = await core.row(iri, { signal });
    if (signal.aborted) return;
    if (before.outcome !== 'result') return send(res, before);
    const key = before.data.key;

    if (isParts(part) && url.searchParams.get('force') !== '1') {
      const held = cache.lookup(key);
      const have = held.state === 'cached' ? held[part] : undefined;
      if (have)
        return send(res, { outcome: 'result', door,
          data: { iri, part, rows: have.rows, computed_at: have.computed_at, change_seq: key.change_seq, stored: true, from_cache: true } });
    }

    computing.set(key.graph_id, (computing.get(key.graph_id) ?? 0) + 1);
    try {
      const computed = await core.shapePart(iri, part as ShapePart, { signal });
      if (signal.aborted) return;
      if (computed.outcome !== 'result') return send(res, computed);
      // Kept only if the graph is the same content after the computation as before it.
      // A write that commits in between costs a recomputation and never a wrong entry.
      const after = await core.row(iri, { signal });
      if (signal.aborted) return;
      const computedAt = new Date().toISOString();
      const stored = after.outcome === 'result' && sameContent(key, after.data.key)
        && cache.store(key, part as ShapePart, computed.data, computedAt);
      send(res, { outcome: 'result', door,
        data: { iri, part, rows: computed.data, computed_at: computedAt, change_seq: key.change_seq, stored, from_cache: false } });
    } finally {
      const left = (computing.get(key.graph_id) ?? 1) - 1;
      if (left > 0) computing.set(key.graph_id, left); else computing.delete(key.graph_id);
    }
  }

  function eventsRoute(res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    });
    res.write(': connected\n\n');
    const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), KEEP_ALIVE_MS);
    listeners.add(res);
    // The feed is followed only while somebody listens.
    if (listeners.size === 1) follower.start(feedIntervalMs);
    res.on('close', () => {
      clearInterval(keepAlive);
      listeners.delete(res);
      if (!listeners.size) follower.stop();
    });
  }

  type Route = Partial<Record<string, (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> | void>>;
  const routes: Record<string, Route> = {
    '/api/health': { GET: (_req, res) => sendJson(res, 200, { ok: true }) },
    '/api/door': { GET: (_req, res) => doorRoute(res) },
    '/api/capabilities': { GET: (_req, res) => send(res, { outcome: 'result', door, data: { capabilities: core.capabilities() } }) },
    '/api/calls': {
      GET: (_req, res) => send(res, { outcome: 'result', door, data: { calls: [...calls.values()].reverse().map(view) } }),
    },
    '/api/graphs': { GET: (req, res) => listRoute(req, res) },
    '/api/graphs/glance': { GET: (_req, res, url) => glanceRoute(res, url) },
    '/api/graphs/shape': { POST: (_req, res, url) => shapeRoute(res, url) },
    '/api/events': { GET: (_req, res) => eventsRoute(res) },
  };

  function routeFor(pathname: string): Route | null {
    if (routes[pathname]) return routes[pathname];
    const call = /^\/api\/call\/([^/]+)$/.exec(pathname);
    if (call) {
      const name = decodeURIComponent(call[1]);
      return { POST: (req, res) => callRoute(req, res, name) };
    }
    const kept = /^\/api\/calls\/([^/]+)$/.exec(pathname);
    if (kept) {
      const id = decodeURIComponent(kept[1]);
      const entry = calls.get(id);
      return {
        GET: (_req, res) => (entry ? sendJson(res, 200, entry.outcome ? envelope(entry) : { call: view(entry), door }) : noSuchCall(res, id)),
        DELETE: (_req, res) => {
          if (!entry) return noSuchCall(res, id);
          entry.ac.abort();
          sendJson(res, 200, { call: view(entry), door });
        },
      };
    }
    return null;
  }

  return {
    async handle(req, res, url) {
      const method = req.method ?? 'GET';
      const route = routeFor(url.pathname);
      if (!route) return sendJson(res, 404, refusal(door, 'no such route', `${url.pathname} is not a route of this API`));
      const run = route[method];
      if (!run)
        return sendJson(res, 405, refusal(door, 'method not allowed', `${method} is not served at ${url.pathname}`),
          { allow: Object.keys(route).join(', ') });
      if (method !== 'GET' && method !== 'HEAD') {
        // A request that can change something must be JSON and must come from this origin.
        // A page on another site cannot send JSON here without a preflight, and no
        // preflight is ever answered: this server sends no CORS header.
        if (!/^application\/json\b/i.test(req.headers['content-type'] ?? ''))
          return sendJson(res, 400, refusal(door, 'content type', 'this request must carry Content-Type: application/json'));
        const origin = req.headers.origin;
        if (origin) {
          let host: string | null = null;
          try { host = new URL(origin).host; } catch { /* not an origin */ }
          if (host !== req.headers.host)
            return sendJson(res, 403, refusal(door, 'origin not allowed', `a request from ${origin} cannot change anything here`));
        }
      }
      await run(req, res, url);
    },
    close() {
      follower.stop();
      for (const res of listeners) res.end();
      listeners.clear();
    },
  };
}
