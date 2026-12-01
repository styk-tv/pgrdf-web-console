// What the core asks of the database, as typed reads. `emissions.ts` implements this with
// SQL against pgRDF's stable surface; nothing else in the repository holds SQL.

export interface ReadOpts {
  budgetMs: number;
  signal?: AbortSignal;
}

export interface EngineIdentity {
  role: string;
  version: string;
  build_id: string;
  extversion: string | null;
  server_version: string;
}

/** One row of pgRDF's graph inventory (0.6.42 columns). */
export interface InventoryRow {
  graph_id: number;
  iri: string;
  asserted: number;
  inferred: number;
  locked: boolean;
  lock_reason: string | null;
  materialization: string;
  source_sha256: string | null;
  source_loads: number;
  identity_digest: string | null;
  owner: string | null;
  created_at: string | null;
  created_workspace: string | null;
  created_agent: string | null;
  created_thread: string | null;
  locked_by: string | null;
  change_seq: number;
  counts_verified: boolean;
  counts_scanned_at: string | null;
  last_act_id: number | null;
}

export interface Totals {
  scope: 'all' | 'own';
  graphs_listed: number;
  graphs_total: number;
  asserted: number;
  inferred: number;
  unverified_graphs: number;
  terms?: number | null;
  terms_verified?: boolean | null;
}

export interface FeedRow {
  complete_below: string;
  next_page: string | null;
  act_id: number | null;
  graph_id: number | null;
  graph_iri: string | null;
  act: string | null;
}

export type Triple = [s: string, p: string, o: string];
export type ShapePart = 'classes' | 'predicates';

export interface Engine {
  identity(o: ReadOpts): Promise<EngineIdentity>;
  /** `states` is the lifecycle ledger by graph IRI, or null where there is no ledger to read. */
  list(o: ReadOpts): Promise<{ totals: Totals; graphs: InventoryRow[]; states: Record<string, string> | null }>;
  /** `row` is null for a graph that does not exist. A graph not listed to the role is an engine refusal. */
  row(iri: string, o: ReadOpts): Promise<{ row: InventoryRow | null; state: string | null }>;
  sample(iri: string, limit: number, o: ReadOpts): Promise<Triple[]>;
  shape(iri: string, part: ShapePart, limit: number, o: ReadOpts): Promise<Array<[term: string, count: number]>>;
  feed(after: string | null, page: string | null, maxActs: number, o: ReadOpts): Promise<FeedRow[]>;
  onNewConnection(fn: () => void): void;
  close(): Promise<void>;
}
