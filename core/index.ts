// The one way to open a core on a real database: a pool, the door over it, the emissions
// over the door, and the core's rules on top.

import pg from 'pg';
import type { CoreConfig } from './config.ts';
import { CORE, type Core, createCore } from './core.ts';
import { createDoor } from './door.ts';
import { createEmissions } from './emissions.ts';
import { instantiate } from './tools.js';
import { createToolkit, type Toolkit } from './toolkit.ts';

export { ConfigError, readConfig } from './config.ts';
export type { CoreConfig, Posture } from './config.ts';
export { CORE, ENGINE_FLOOR } from './core.ts';
export type { CallOpts, ContentKey, Core, FeedAct, FeedRead, GraphList, GraphRow, Identity, ListRow } from './core.ts';
export type { ShapePart, Totals, Triple } from './engine.ts';
export type { Fault, Outcome, Refusal, Result } from './outcome.ts';
export type { CallContext, CapabilityDescriptor } from './toolkit.ts';

export interface OpenOptions {
  /** Server folders a host-local source may be read from. Empty: none. */
  fileRoots?: string[];
  /** Passed through to the tools: PGRDF_DIGEST_MAX_TRIPLES, PGRDF_CKORG. */
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
}

export function openCore(config: CoreConfig, opts: OpenOptions = {}): Core {
  const pool = new pg.Pool({
    ...config.pg,
    // The selection path reads on a few connections side by side; one more is kept for a
    // long-budget call, which run one at a time, and one for cancelling a backend.
    max: config.poolReads + 2,
    application_name: 'pgrdf-web-console',
    connectionTimeoutMillis: 10_000,     // a database that went dark answers with a fault, never a hang
  });
  // An idle connection that breaks must not take the process down. The next call gets a fresh one.
  pool.on('error', () => {});
  // Dead-caller detection: without it a backend whose caller died keeps running until it
  // next writes to the socket. The setting is per session, so each new connection sets it.
  pool.on('connect', (client) => { client.query(`set client_connection_check_interval = '10s'`).catch(() => {}); });

  const toolkit = createToolkit({
    config, pool, instantiate, fileRoots: opts.fileRoots ?? [], pkg: { ...CORE }, env: opts.env, log: opts.log,
  });
  guardOversize(toolkit, opts.log);
  return createCore(config, createEmissions(createDoor(pool), { posture: config.posture }), toolkit);
}

// An answer too big for one JavaScript string (about 512 MiB) makes the database driver
// throw ERR_STRING_TOO_LONG inside its socket handler, outside every try. By default that
// ends the process, and here it would end every caller's work with it. This net catches
// only that error: the running calls are refused with a typed "result size" and their
// connections dropped. Every other uncaught error keeps the default: print it and exit.
const guarded = new Set<Toolkit>();
function guardOversize(toolkit: Toolkit, log?: (line: string) => void): void {
  if (!guarded.size)
    process.on('uncaughtException', (e: NodeJS.ErrnoException) => {
      if (e?.code === 'ERR_STRING_TOO_LONG') {
        for (const kit of guarded) kit.oversized();
        log?.('an answer exceeded the size of one string: the running calls were refused and their connections dropped');
        return;
      }
      process.stderr.write(`${e?.stack ?? e}\n`);
      process.exit(1);
    });
  guarded.add(toolkit);
}
