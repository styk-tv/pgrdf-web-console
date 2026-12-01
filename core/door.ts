// The door: the one place a statement leaves for the database.
//
// Each call takes its own connection from the pool and gives it back when it ends, so
// calls run side by side and none shares state with another. A statement is sent as one
// batch with its budget in front. A batch is one implicit transaction: `set local` holds
// for exactly that batch, an error rolls all of it back, and no connection is ever left
// idle inside a transaction.

import { PolicyRefusal } from './outcome.ts';

export interface PoolClientLike {
  processID?: number | null;
  query(text: string): Promise<unknown>;
  release(err?: unknown): void;
}
export interface PoolLike {
  connect(): Promise<PoolClientLike>;
  query(text: string): Promise<unknown>;
  on(event: 'connect', fn: () => void): unknown;
  end(): Promise<void>;
}

export interface RunOpts {
  /** Enforced by the database on the statement, not by a timer here. */
  budgetMs: number;
  /** Aborting cancels the running statement on its backend. */
  signal?: AbortSignal;
}
export type Vars = Record<string, string | number>;

export interface Door {
  run<T = unknown>(sql: string, vars: Vars, opts: RunOpts): Promise<T>;
  onNewConnection(fn: () => void): void;
  close(): Promise<void>;
}

const quote = (v: string | number) => `'${String(v).replace(/'/g, "''")}'`;

/** `:'name'` in the SQL becomes the named value as a quoted literal. */
export function interpolate(sql: string, vars: Vars): string {
  return sql.replace(/:'([A-Za-z_][A-Za-z0-9_]*)'/g, (_m, k: string) => {
    if (!(k in vars)) throw new PolicyRefusal(`the statement names :'${k}' but no such value was passed`, 'internal argument wiring');
    return quote(vars[k]);
  });
}

type QueryResult = { rows?: Array<Record<string, unknown>>; fields?: Array<{ name: string }> };

/** The first column of the last row of the last statement that returned rows. */
function lastValue(raw: unknown): unknown {
  const results = (Array.isArray(raw) ? raw : [raw]) as QueryResult[];
  for (let i = results.length - 1; i >= 0; i--) {
    const { rows, fields } = results[i] ?? {};
    if (rows?.length && fields?.length) {
      const v = rows[rows.length - 1][fields[0].name];
      if (typeof v !== 'string') return v;
      try { return JSON.parse(v); } catch { return v; }
    }
  }
  return null;
}

const cancelled = () => new PolicyRefusal(
  'cancelled by the caller: the running statement was stopped and rolled back. Nothing this call ran had committed.',
  'cancelled');

const sqlstate = (e: unknown): string | undefined => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
};

export function createDoor(pool: PoolLike): Door {
  async function once(text: string, { budgetMs, signal }: RunOpts): Promise<unknown> {
    const client = await pool.connect();
    if (signal?.aborted) { client.release(); throw cancelled(); }
    let aborted = false;
    const started = Date.now();
    const onAbort = () => {
      aborted = true;
      // Out of band: the connection that runs the statement cannot carry its own cancel.
      const pid = client.processID;
      if (Number.isInteger(pid)) pool.query(`select pg_cancel_backend(${pid})`).catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const raw = await client.query(text);
      client.release();
      return lastValue(raw);
    } catch (e) {
      const code = sqlstate(e);
      // No SQLSTATE means the connection itself failed: it must not go back into the pool.
      client.release(code ? undefined : e instanceof Error ? e : new Error(String(e)));
      if (code === '57014') {
        if (aborted) throw cancelled();
        // The database's own timer fired. A cancel that arrives inside the budget came
        // from somewhere else and is no verdict, so it is passed on as it is.
        if (Date.now() - started >= budgetMs * 0.95)
          throw new PolicyRefusal(
            `ran past its ${budgetMs} ms budget: the database stopped the running statement and rolled it back. Nothing this call ran had committed.`,
            'call budget', 'narrow the request, or ask again with a larger budget');
      }
      throw e;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  return {
    async run<T>(sql: string, vars: Vars, opts: RunOpts): Promise<T> {
      if (opts.signal?.aborted) throw cancelled();
      const text = `set local statement_timeout = ${Math.max(1, Math.ceil(opts.budgetMs))};\n${interpolate(sql, vars)}`;
      try {
        return (await once(text, opts)) as T;
      } catch (e) {
        // A verdict, ours or the engine's, is final. Only a lost connection is tried
        // again, once: the door sends reads only, and a read can be asked twice.
        if (e instanceof PolicyRefusal || sqlstate(e)) throw e;
        if (opts.signal?.aborted) throw cancelled();
        return (await once(text, opts)) as T;
      }
    },
    onNewConnection(fn) { pool.on('connect', fn); },
    close: () => pool.end(),
  };
}
