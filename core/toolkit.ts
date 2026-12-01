// The toolkit: runs the tools that came from pgrdf-mcp (tools.js) inside this server.
//
// pgrdf-mcp served one caller over stdio, one call at a time, on one connection. Here
// every call gets its own state and its own connection, so calls from two faces cannot
// touch each other. Reads run side by side. Calls with the long budget, which are every
// write plus backup and export, run one at a time in the order they came.

import path from 'node:path';
import type { CoreConfig } from './config.ts';
import type { PoolClientLike, PoolLike } from './door.ts';
import { type Outcome, PolicyRefusal, toOutcome } from './outcome.ts';

export interface ToolClient extends PoolClientLike {
  on?(event: 'notice', fn: (n: { severity?: string; message?: string }) => void): unknown;
  removeListener?(event: 'notice', fn: (n: { severity?: string; message?: string }) => void): unknown;
  connection?: { stream?: { destroy(): void } };
}

/** The state of the call that is running, as the tool code sees it. */
export interface CallRecord { verb: string; done: number; writes: boolean; cancelled: boolean; [k: string]: unknown }

/** What one call owns. The tool code reads and writes these; nothing here outlives the call. */
export interface CallState {
  client: ToolClient | null;
  notices: Array<{ severity?: string; message?: string }>;
  call: CallRecord | null;
  oversize: boolean;
  cancelled: boolean;
  connect(): Promise<ToolClient>;
  /** Drops this call's connection without returning it to use: its protocol state is unknown. */
  discard(): void;
  cancelBackend(pid: number | null | undefined): Promise<{ ok: boolean; error?: string }>;
}

interface ToolDef {
  desc: string;
  args: Record<string, string>;
  req?: string[];
  run(args: Record<string, string>): Promise<unknown>;
}
interface ErrorEnvelope { outcome: string; policy?: string; sqlstate?: string; class?: string; error?: string; hint?: string; detail?: string }
export interface ToolInstance {
  TOOLS: Record<string, ToolDef>;
  WRITE_VERBS: Record<string, true | ((a: Record<string, string>) => boolean)>;
  BUDGET_S: { read: number; long: number };
  render(name: string, args: Record<string, string>, reply: unknown): string | null;
  nextFor(name: string, args: Record<string, string>, reply: unknown): string | null | undefined;
  renderError(env: ErrorEnvelope): string;
  classify(e: unknown): ErrorEnvelope;
}
/** `C` is one call's state, `S` what the whole door shares, `ENV` what the door was told at start. */
export type Instantiate = (C: CallState, S: Record<string, unknown>, ENV: Record<string, unknown>) => ToolInstance;

export interface CapabilityDescriptor {
  /** Without the `pgrdf_` prefix: `query`. */
  name: string;
  /** As MCP lists it: `pgrdf_query`. */
  tool: string;
  description: string;
  class: 'read' | 'write' | 'read or write';
  /** Takes the long budget: every write, plus backup and export. These run one at a time. */
  long: boolean;
  budget_s: number;
  args: Array<{ name: string; description: string; required: boolean }>;
  available: boolean;
  reason?: string;
}

export interface CallContext {
  /** Aborting cancels the running statement on its backend. */
  signal: AbortSignal;
}

export interface Toolkit {
  capabilities(): CapabilityDescriptor[];
  call(name: string, args: Record<string, unknown>, ctx: CallContext): Promise<Outcome>;
  /** An answer too large for one string broke a connection: every running call is refused and its connection dropped. */
  oversized(): void;
  /** A new backend may face another engine: what was learned about the old one is forgotten. */
  forget(): void;
}

export interface ToolkitOptions {
  config: CoreConfig;
  pool: PoolLike;
  instantiate: Instantiate;
  /** Server folders a host-local source may be read from. Empty: none. */
  fileRoots: string[];
  pkg: { name: string; version: string };
  /** Passed through to the tool code: PGRDF_DIGEST_MAX_TRIPLES, PGRDF_CKORG. */
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
}

const PREFIX = 'pgrdf_';
const pad = (s: string, n: number) => (s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length));
const invalid = (message: string, cure?: string) => new PolicyRefusal(message, 'invalid argument', cure);

export function createToolkit(opts: ToolkitOptions): Toolkit {
  const { config, pool, instantiate, pkg } = opts;
  const door = config.door;
  const fileRoots = opts.fileRoots.map((r) => path.resolve(r));

  const ENV = {
    PGRDF_HOST: config.pg.host, PGRDF_PORT: String(config.pg.port), PGRDF_DB: config.pg.database,
    PGRDF_USER: config.pg.user, PGRDF_INSTANCE: config.instance, PGRDF_DOOR: config.door, PGRDF_POSTURE: config.posture,
    ...opts.env, pkg, log: opts.log ?? (() => {}),
  };
  // What the door shares between calls: facts about the database, never about a call.
  // The dead-caller check is set on every new connection by whoever owns the pool.
  const fresh = () => ({ ledgerReady: false, engine: null, surface: null, bench: null, connCheck: '10s' });
  let shared: Record<string, unknown> = fresh();

  const cancelBackend = async (pid: number | null | undefined) => {
    if (!Number.isInteger(pid)) return { ok: false, error: 'no backend pid' };
    try { await pool.query(`select pg_cancel_backend(${pid})`); return { ok: true }; }
    catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  };

  // One instance that never runs anything, to read the tools' own descriptions from.
  const catalog = instantiate({
    client: null, notices: [], call: null, oversize: false, cancelled: false,
    connect: () => Promise.reject(new Error('the catalog instance has no connection')), discard() {}, cancelBackend,
  }, shared, ENV);
  const isLong = (tool: string) => tool in catalog.WRITE_VERBS || tool === 'pgrdf_backup' || tool === 'pgrdf_export';
  const short = (tool: string) => (tool.startsWith(PREFIX) ? tool.slice(PREFIX.length) : tool);
  const resolve = (name: string) => (catalog.TOOLS[name] ? name : catalog.TOOLS[PREFIX + name] ? PREFIX + name : null);

  function describe(tool: string): CapabilityDescriptor {
    const t = catalog.TOOLS[tool];
    const w = catalog.WRITE_VERBS[tool];
    const cls = w === true ? 'write' : typeof w === 'function' ? 'read or write' : 'read';
    const blocked = config.posture === 'read-only' && cls === 'write';
    return {
      name: short(tool), tool, description: t.desc, class: cls, long: isLong(tool),
      budget_s: isLong(tool) ? catalog.BUDGET_S.long : catalog.BUDGET_S.read,
      args: Object.entries(t.args).map(([name, description]) => ({ name, description, required: (t.req ?? []).includes(name) })),
      available: !blocked, ...(blocked ? { reason: 'read-only posture' } : {}),
    };
  }

  /** Arguments are strings. A number or a boolean is taken as its text. */
  function clean(tool: string, raw: Record<string, unknown>): Record<string, string> {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('the arguments must be an object of named values');
    const t = catalog.TOOLS[tool];
    const args: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v === null || v === undefined) continue;
      if (!(k in t.args)) throw invalid(`${short(tool)} has no argument '${k}'`, `its arguments are: ${Object.keys(t.args).join(', ')}`);
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean')
        throw invalid(`the argument '${k}' must be a text value, got ${Array.isArray(v) ? 'a list' : typeof v}`);
      args[k] = String(v);
    }
    for (const k of t.req ?? [])
      if (args[k] === undefined || args[k] === '') throw invalid(`${short(tool)} needs the argument '${k}'`);
    return args;
  }

  // What a caller may point the server at. pgrdf-mcp ran as its user's own process and
  // checked none of this; a served door has callers who are not the server.
  function fences(args: Record<string, string>): void {
    if (args.url !== undefined) {
      let u: URL | null = null;
      try { u = new URL(args.url); } catch { /* not a URL */ }
      if (u?.protocol !== 'https:') throw invalid(`a url source must be an https URL, got '${args.url}'`);
    }
    for (const name of ['file', 'roots'] as const) {
      if (args[name] === undefined) continue;
      for (const p of name === 'roots' ? args.roots.split(':').map((s) => s.trim()).filter(Boolean) : [args.file]) {
        const inside = path.isAbsolute(p) && path.resolve(p) === p.replace(/\/+$/, '')
          && fileRoots.some((root) => p === root || p.startsWith(root + path.sep));
        if (!inside)
          throw invalid(`'${p}' is not inside a folder this server may read`,
            fileRoots.length ? `use an absolute path under one of: ${fileRoots.join(', ')}`
              : 'no folder is allowed: the server\'s operator lists them in CONSOLE_FILE_ROOTS');
      }
    }
    if (args.version !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(args.version))
      throw invalid(`a version is a plain name such as v3.11, got '${args.version}'`);
  }

  // The queue of long-budget calls. Each takes its turn and gives it up when it ends.
  let tail: Promise<void> = Promise.resolve();
  function takeTurn(signal: AbortSignal): Promise<() => void> {
    let done!: () => void;
    const mine = new Promise<void>((r) => { done = r; });
    const before = tail;
    tail = before.then(() => mine);
    return new Promise((resolveTurn, reject) => {
      const leave = () => {
        void before.then(done);       // the place in the queue is given up when it comes round
        reject(new PolicyRefusal('cancelled by the caller while it waited its turn: it never started, and nothing ran', 'cancelled'));
      };
      if (signal.aborted) return leave();
      signal.addEventListener('abort', leave, { once: true });
      void before.then(() => {
        signal.removeEventListener('abort', leave);
        if (!signal.aborted) resolveTurn(done);
      });
    });
  }

  const active = new Set<CallState>();

  async function run(tool: string, args: Record<string, string>, signal: AbortSignal): Promise<Outcome> {
    let current: CallRecord | null = null;
    let last: CallRecord | null = null;
    const onNotice = (n: { severity?: string; message?: string }) => {
      C.notices.push({ severity: n.severity, message: n.message });
      if (C.notices.length > 50) C.notices.shift();
    };
    const C: CallState = {
      client: null, notices: [], call: null, oversize: false, cancelled: false,
      async connect() {
        const client = (await pool.connect()) as ToolClient;
        client.on?.('notice', onNotice);
        return client;
      },
      discard() {
        const c = C.client;
        C.client = null;
        if (!c) return;
        c.removeListener?.('notice', onNotice);
        c.release(new Error('discarded: its protocol state is unknown'));
      },
      cancelBackend,
    };
    // The tool code sets and clears `call` around each verb. What it last held is kept,
    // so a cancelled call can still say what had committed.
    Object.defineProperty(C, 'call', {
      get: () => current,
      set: (v: CallRecord | null) => { current = v; if (v) last = v; },
    });

    const onAbort = () => {
      C.cancelled = true;
      if (current) current.cancelled = true;
      void cancelBackend(C.client?.processID);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    active.add(C);
    const inst = instantiate(C, shared, ENV);
    let failed = false;
    try {
      const reply = await inst.TOOLS[tool].run(args);
      const body = inst.render(tool, args, reply);
      const next = body ? inst.nextFor(tool, args, reply) : null;
      const text = body ? (next ? `${body}\n\n${pad('next', 14)}${next}\n\n` : `${body}\n\n`) : undefined;
      return { outcome: 'result', door, data: reply, ...(text ? { text } : {}) };
    } catch (e) {
      failed = true;
      if (C.cancelled) {
        const c = last as CallRecord | null;
        const committed = c?.done
          ? `${c.done} earlier statement(s) of this call had already committed${c.writes
            ? '. This verb writes, so state may have changed: read before any retry' : ' (reads: nothing changed)'}`
          : 'Nothing this call ran had committed';
        return toOutcome(new PolicyRefusal(
          `${short(tool)} was cancelled by the caller: its running statement was stopped and rolled back. ${committed}.`, 'cancelled'), door);
      }
      const env = inst.classify(e);
      const text = inst.renderError(env);
      const message = env.error ?? String(e);
      return env.outcome === 'refusal'
        ? { outcome: 'refusal', door, ...(env.sqlstate ? { sqlstate: env.sqlstate } : {}), ...(env.class ? { class: env.class } : {}),
            ...(env.policy ? { policy: env.policy } : {}), message, ...(env.hint ? { cure: env.hint } : {}),
            ...(env.detail ? { detail: env.detail } : {}), text }
        : { outcome: 'fault', door, ...(env.sqlstate ? { sqlstate: env.sqlstate } : {}), message,
            ...(env.hint ? { hint: env.hint } : {}), ...(env.detail ? { detail: env.detail } : {}), text };
    } finally {
      signal.removeEventListener('abort', onAbort);
      active.delete(C);
      const client = C.client;
      C.client = null;
      if (client) {
        // No connection goes back into use inside a transaction.
        if (failed) await client.query('rollback').catch(() => {});
        client.removeListener?.('notice', onNotice);
        client.release();
      }
    }
  }

  return {
    capabilities: () => Object.keys(catalog.TOOLS).map(describe),

    async call(name, rawArgs, ctx) {
      try {
        const tool = resolve(name);
        if (!tool)
          throw new PolicyRefusal(`no capability is named '${name}'`, 'unknown capability', 'the registry lists every capability and its arguments');
        const args = clean(tool, rawArgs);
        fences(args);
        if (!isLong(tool)) return await run(tool, args, ctx.signal);
        const done = await takeTurn(ctx.signal);
        try { return await run(tool, args, ctx.signal); } finally { done(); }
      } catch (e) {
        return toOutcome(e, door);
      }
    },

    oversized() {
      for (const C of active) {
        const c = C.client;
        if (!c) continue;
        C.oversize = true;
        try { c.connection?.stream?.destroy(); } catch { /* already gone */ }
        C.discard();
      }
    },

    forget() { shared = fresh(); },
  };
}
