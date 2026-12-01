// Test utility: an in-memory Engine. It answers the typed reads from plain data, so the
// core's rules and the server's routes can be exercised with no database. Not imported by
// production code.

import type { Engine, EngineIdentity, FeedRow, InventoryRow, ReadOpts, ShapePart, Totals, Triple } from '../engine.ts';
import { PolicyRefusal } from '../outcome.ts';

export const graphRow = (over: Partial<InventoryRow> & { iri: string }): InventoryRow => ({
  graph_id: 1, asserted: 0, inferred: 0, locked: false, lock_reason: null, materialization: 'never',
  source_sha256: null, source_loads: 0, identity_digest: null, owner: null, created_at: null,
  created_workspace: null, created_agent: null, created_thread: null, locked_by: null,
  change_seq: 1, counts_verified: true, counts_scanned_at: '2026-01-01T00:00:00+00:00', last_act_id: null,
  ...over,
});

export interface FakeAct { xact: number; act_id: number; graph_id: number; graph_iri: string; act: string }

type Method = 'identity' | 'list' | 'row' | 'sample' | 'shape' | 'feed';

export class FakeEngine implements Engine {
  id: EngineIdentity = {
    role: 'pgrdf_mcp__demo', version: '0.6.42', build_id: 'v0.6.42', extversion: '0.6.42', server_version: '18.1',
  };
  graphs: InventoryRow[] = [];
  /** null = this database has no ledger. */
  states: Record<string, string> | null = {};
  scope: 'all' | 'own' = 'all';
  graphsTotal: number | null = null;
  unlisted = new Set<string>();
  triples: Record<string, Triple[]> = {};
  shapes: Record<string, Partial<Record<ShapePart, Array<[string, number]>>>> = {};
  acts: FakeAct[] = [];
  completeBelow = 100;

  calls: Array<{ method: Method; args: unknown[]; budgetMs: number }> = [];
  delayMs: Partial<Record<Method, number>> = {};
  private failures: Partial<Record<Method, unknown[]>> = {};
  private listeners: Array<() => void> = [];
  /** Runs inside a shape computation, after it started: a place to change the graph mid-way. */
  duringShape: (() => void) | null = null;
  closed = false;
  /** How many running reads were stopped by their caller. */
  cancelled = 0;

  failNext(method: Method, error: unknown): void {
    (this.failures[method] ??= []).push(error);
  }
  count(method: Method): number {
    return this.calls.filter((c) => c.method === method).length;
  }
  newConnection(): void {
    for (const fn of this.listeners) fn();
  }

  private async enter(method: Method, args: unknown[], o: ReadOpts): Promise<void> {
    this.calls.push({ method, args, budgetMs: o.budgetMs });
    const fail = this.failures[method]?.shift();
    if (fail) throw fail;
    const delay = this.delayMs[method] ?? 0;
    if (!delay) return;
    await new Promise<void>((resolve, reject) => {
      const overBudget = delay > o.budgetMs;
      const timer = setTimeout(() => {
        o.signal?.removeEventListener('abort', onAbort);
        if (overBudget) reject(new PolicyRefusal(`ran past its ${o.budgetMs} ms budget`, 'call budget'));
        else resolve();
      }, overBudget ? o.budgetMs : delay);
      const onAbort = () => { clearTimeout(timer); this.cancelled++; reject(new PolicyRefusal('cancelled by the caller', 'cancelled')); };
      o.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async identity(o: ReadOpts): Promise<EngineIdentity> {
    await this.enter('identity', [], o);
    return { ...this.id };
  }

  async list(o: ReadOpts) {
    await this.enter('list', [], o);
    const graphs = this.graphs.filter((g) => !this.unlisted.has(g.iri)).map((g) => ({ ...g }));
    const totals: Totals = {
      scope: this.scope, graphs_listed: graphs.length, graphs_total: this.graphsTotal ?? this.graphs.length,
      asserted: graphs.reduce((n, g) => n + g.asserted, 0), inferred: graphs.reduce((n, g) => n + g.inferred, 0),
      unverified_graphs: graphs.filter((g) => !g.counts_verified).length,
    };
    return { totals, graphs, states: this.states && { ...this.states } };
  }

  async row(iri: string, o: ReadOpts) {
    await this.enter('row', [iri], o);
    if (this.unlisted.has(iri))
      throw Object.assign(new Error('pgrdf: graph_inventory: that graph is not listed to this role'),
        { code: '42501', hint: 'the graph\'s owner can hand it over with pgrdf.set_graph_owner(graph_id, role)' });
    const g = this.graphs.find((x) => x.iri === iri);
    return { row: g ? { ...g } : null, state: this.states?.[iri] ?? null };
  }

  async sample(iri: string, limit: number, o: ReadOpts): Promise<Triple[]> {
    await this.enter('sample', [iri, limit], o);
    return (this.triples[iri] ?? []).slice(0, limit);
  }

  async shape(iri: string, part: ShapePart, limit: number, o: ReadOpts) {
    await this.enter('shape', [iri, part, limit], o);
    this.duringShape?.();
    return (this.shapes[iri]?.[part] ?? []).slice(0, limit);
  }

  async feed(after: string | null, page: string | null, maxActs: number, o: ReadOpts): Promise<FeedRow[]> {
    await this.enter('feed', [after, page, maxActs], o);
    const cursor = String(this.completeBelow);
    const from = after === null ? 0 : Number(after);
    const all = this.acts.filter((a) => a.xact >= from).sort((a, b) => a.xact - b.xact || a.act_id - b.act_id);
    const offset = page === null ? 0 : Number(page);
    const slice = all.slice(offset, offset + maxActs);
    const next = offset + maxActs < all.length ? String(offset + maxActs) : null;
    if (!slice.length)
      return [{ complete_below: cursor, next_page: null, act_id: null, graph_id: null, graph_iri: null, act: null }];
    return slice.map((a) => ({
      complete_below: cursor, next_page: next, act_id: a.act_id, graph_id: a.graph_id, graph_iri: a.graph_iri, act: a.act,
    }));
  }

  onNewConnection(fn: () => void): void {
    this.listeners.push(fn);
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}
