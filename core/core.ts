// The core: the rules that stand between a caller and the engine. It decides nothing
// about data. It checks that this connection is the door it claims to be and that the
// engine is new enough, asks the engine, and turns whatever happens into one of three
// outcomes. It has no HTTP and no SQL.

import type { CoreConfig, Posture } from './config.ts';
import type { Engine, InventoryRow, ShapePart, Totals, Triple } from './engine.ts';
import { type Outcome, PolicyRefusal, result, toOutcome } from './outcome.ts';
import type { CallContext, CapabilityDescriptor, Toolkit } from './toolkit.ts';

export const CORE = { name: 'pgrdf-web-console', version: '0.3.0-dev' } as const;
/** The first engine that stores its counts and lists one graph by name. */
export const ENGINE_FLOOR = [0, 6, 42] as const;

const BUDGET_MS = { identity: 5_000, list: 30_000, row: 30_000, sample: 100, shape: 30_000, feed: 5_000 } as const;
const SAMPLE_TRIPLES = 10;
/** A sampled term is shown, not stored: it is cut so that a sample is small whatever the graph holds. */
const SAMPLE_TERM_CHARS = 120;
const cut = (term: string) => (term.length > SAMPLE_TERM_CHARS ? `${term.slice(0, SAMPLE_TERM_CHARS - 1)}…` : term);
const SHAPE_TOP = 5;
const FEED_PAGE = 1000;

export interface Identity {
  door: string;
  posture: Posture;
  core: { name: string; version: string };
  engine: { version: string; build_id: string; extversion: string | null; citable: boolean; not_citable?: string };
  postgres: string;
  role: { connected_as: string; expected: string; verdict: 'confirmed' | 'MISMATCH' };
  floor: { required: string; met: boolean };
}

/** What the graph list draws. The rest of a graph's row arrives with `row()`. */
export interface ListRow {
  iri: string;
  asserted: number;
  inferred: number;
  state: string;
  materialization: string;
  locked: boolean;
  change_seq: number;
  verified: boolean;
}
export interface GraphList {
  totals: Totals;
  graphs: ListRow[];
}

/** Names one set of triples while `verified` is true (pgRDF guide, "Stored counts"). */
export interface ContentKey {
  graph_id: number;
  counts_scanned_at: string | null;
  change_seq: number;
  verified: boolean;
}
export type GraphRow = InventoryRow & { state: string; source_sha256_covers?: string; key: ContentKey };

export interface FeedAct { act_id: number; graph_id: number | null; graph_iri: string | null; act: string | null }
export interface FeedRead { cursor: string; acts: FeedAct[] }

export interface CallOpts { signal?: AbortSignal }

export interface Core {
  readonly door: string;
  identity(o?: CallOpts): Promise<Outcome<Identity>>;
  list(o?: CallOpts): Promise<Outcome<GraphList>>;
  row(iri: string, o?: CallOpts): Promise<Outcome<GraphRow>>;
  sample(iri: string, o?: CallOpts): Promise<Outcome<Triple[]>>;
  shapePart(iri: string, part: ShapePart, o?: CallOpts): Promise<Outcome<Array<[string, number]>>>;
  /** One read of the change feed. `cursor` null asks only where the feed stands now. */
  feed(cursor: string | null, o?: CallOpts): Promise<Outcome<FeedRead>>;
  /** The registry: every capability, its arguments, and whether it is available on this door. */
  capabilities(): CapabilityDescriptor[];
  /** Runs one capability. Both faces, `/mcp` and `/api/`, reach the tools through this and nothing else. */
  call(name: string, args: Record<string, unknown>, ctx: CallContext): Promise<Outcome>;
  close(): Promise<void>;
}

function meetsFloor(version: string): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!m) return false;
  for (let i = 0; i < 3; i++) {
    const have = Number(m[i + 1]);
    if (have !== ENGINE_FLOOR[i]) return have > ENGINE_FLOOR[i];
  }
  return true;
}

// What SPARQL allows between < and >. A name outside it cannot be put in a query.
const SPARQL_IRI = /^[^\x00-\x20<>"{}|^`\\]+$/;

export function createCore(config: CoreConfig, engine: Engine, toolkit?: Toolkit): Core {
  const { door, posture, expectedRole } = config;
  const floorText = ENGINE_FLOOR.join('.');

  async function readIdentity(signal?: AbortSignal): Promise<Identity> {
    const e = await engine.identity({ budgetMs: BUDGET_MS.identity, signal });
    const citable = e.build_id === `v${e.version}` && e.extversion === e.version;
    return {
      door, posture, core: { ...CORE },
      engine: {
        version: e.version, build_id: e.build_id, extversion: e.extversion, citable,
        ...(citable ? {} : {
          not_citable: /dirty|unknown/.test(e.build_id) ? 'workstation build (the build id says so)' : 'identity triple mismatch',
        }),
      },
      postgres: e.server_version,
      role: { connected_as: e.role, expected: expectedRole, verdict: e.role === expectedRole ? 'confirmed' : 'MISMATCH' },
      floor: { required: floorText, met: meetsFloor(e.version) },
    };
  }

  // The verdict every read stands on. It is kept only for the connections it was read
  // under: a new backend may face another engine, so it voids the verdict.
  let gate: Identity | null = null;
  let generation = 0;
  engine.onNewConnection(() => { generation++; gate = null; toolkit?.forget(); });

  /** `floor`: whether what follows needs the engine that stores its counts. The tools do not. */
  async function pass(signal: AbortSignal | undefined, floor: boolean): Promise<void> {
    let id = gate;
    if (!id) {
      const before = generation;
      id = await readIdentity(signal);
      if (generation === before) gate = id;
    }
    if (id.role.verdict === 'MISMATCH')
      throw new PolicyRefusal(
        `refused: this connection is not this door's own role. Expected ${id.role.expected}, connected as ${id.role.connected_as}. `
        + 'The role name is the assertion that this is the right database: on the wrong one, nothing read is what it seems.',
        'bench assertion (current_user)', `connect as ${id.role.expected} (PGRDF_USER), or correct PGRDF_INSTANCE`);
    if (floor && !id.floor.met)
      throw new PolicyRefusal(
        `refused: this database runs pgRDF ${id.engine.version}, and the graph list and the glance need ${floorText} or later, `
        + 'the first release that stores graph counts and lists one graph by name. The tools still run.',
        'engine floor', `upgrade the pgRDF extension in this database to ${floorText} or later`);
  }

  const answer = async <T>(fn: () => Promise<T>): Promise<Outcome<T>> => {
    try { return result(door, await fn()); } catch (e) { return toOutcome(e, door); }
  };

  const stateOf = (iri: string, states: Record<string, string> | null, one?: string | null): string =>
    posture === 'read-only' ? 'read-only' : (one ?? states?.[iri] ?? 'untracked');

  function sparqlName(iri: string): void {
    if (!SPARQL_IRI.test(iri))
      throw new PolicyRefusal(
        'this graph name cannot be written in a SPARQL query: it is empty, or holds a space, a control character or one of < > " { } | ^ ` \\',
        'invalid argument', 'such a graph can still be listed and read by row; it cannot be sampled or summarised');
  }

  return {
    door,

    identity: (o = {}) => answer(() => readIdentity(o.signal)),

    list: (o = {}) => answer(async () => {
      await pass(o.signal, true);
      const { totals, graphs, states } = await engine.list({ budgetMs: BUDGET_MS.list, signal: o.signal });
      const rows: ListRow[] = graphs.map((g) => ({
        iri: g.iri, asserted: g.asserted, inferred: g.inferred, state: stateOf(g.iri, states),
        materialization: g.materialization, locked: g.locked, change_seq: g.change_seq, verified: g.counts_verified,
      }));
      rows.sort((a, b) => b.asserted - a.asserted || a.iri.localeCompare(b.iri));
      return { totals, graphs: rows };
    }),

    row: (iri, o = {}) => answer(async () => {
      if (!iri) throw new PolicyRefusal('a graph name is required', 'invalid argument', 'pass the graph\'s IRI');
      await pass(o.signal, true);
      const { row, state } = await engine.row(iri, { budgetMs: BUDGET_MS.row, signal: o.signal });
      if (!row)
        throw new PolicyRefusal(`unknown graph <${iri}>: the engine has no graph of that name`, 'unknown graph',
          'check the IRI for typos and case. Two IRIs that differ only in case are two graphs');
      return {
        ...row,
        state: stateOf(iri, null, state),
        // The engine's source digest is of the last load only. Say so, so it is never read as the whole.
        ...(row.source_loads > 1 ? { source_sha256_covers: `the last of ${row.source_loads} loads only, not the whole graph` } : {}),
        key: { graph_id: row.graph_id, counts_scanned_at: row.counts_scanned_at, change_seq: row.change_seq, verified: row.counts_verified },
      };
    }),

    sample: (iri, o = {}) => answer(async () => {
      sparqlName(iri);
      await pass(o.signal, true);
      const triples = await engine.sample(iri, SAMPLE_TRIPLES, { budgetMs: BUDGET_MS.sample, signal: o.signal });
      return triples.map(([subject, predicate, object]): Triple => [cut(subject), cut(predicate), cut(object)]);
    }),

    shapePart: (iri, part, o = {}) => answer(async () => {
      sparqlName(iri);
      if (part !== 'classes' && part !== 'predicates')
        throw new PolicyRefusal(`a shape part is 'classes' or 'predicates', got '${String(part)}'`, 'invalid argument');
      await pass(o.signal, true);
      return engine.shape(iri, part, SHAPE_TOP, { budgetMs: BUDGET_MS.shape, signal: o.signal });
    }),

    feed: (cursor, o = {}) => answer(async () => {
      await pass(o.signal, true);
      const opts = { budgetMs: BUDGET_MS.feed, signal: o.signal };
      if (cursor === null) {
        // Only where the feed stands now. The cursor is the same whatever the page size,
        // so one act is asked for and ignored, and the history is never read.
        const rows = await engine.feed(null, null, 1, opts);
        return { cursor: rows[0].complete_below, acts: [] };
      }
      const acts: FeedAct[] = [];
      let next = cursor;
      let page: string | null = null;
      do {
        const rows = await engine.feed(cursor, page, FEED_PAGE, opts);
        if (!rows.length) break;
        next = rows[0].complete_below;   // one read, one cursor: the same on every page
        for (const r of rows)
          if (r.act_id !== null) acts.push({ act_id: r.act_id, graph_id: r.graph_id, graph_iri: r.graph_iri, act: r.act });
        page = rows[rows.length - 1].next_page;
      } while (page !== null);
      return { cursor: next, acts };
    }),

    capabilities: () => toolkit?.capabilities() ?? [],

    async call(name, args, ctx) {
      try {
        if (!toolkit)
          throw new PolicyRefusal(`no capability is named '${name}'`, 'unknown capability', 'this core was opened without its tools');
        await pass(ctx.signal, false);
      } catch (e) {
        return toOutcome(e, door);
      }
      return toolkit.call(name, args, ctx);
    },

    close: () => engine.close(),
  };
}
