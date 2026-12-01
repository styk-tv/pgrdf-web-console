// Emissions: every SQL statement this project sends. Each one calls pgRDF's stable
// surface (0.6.42) and returns a single JSON value. No private table of the engine is read.
// The comment that opens each statement names it in pg_stat_activity.

import type { Posture } from './config.ts';
import type { Door } from './door.ts';
import type { Engine, EngineIdentity, FeedRow, InventoryRow, ReadOpts, ShapePart, Totals, Triple } from './engine.ts';

const sqlstate = (e: unknown) => (e as { code?: unknown } | null)?.code;

// The lifecycle ledger is this project's own table, in its own schema. It exists only
// after the first write through a full-posture door, so a read never assumes it and
// never creates it.
const LEDGER = 'pgrdf_mcp.ledger';

export function createEmissions(door: Door, { posture }: { posture: Posture }): Engine {
  // Whether the ledger is known to exist. A statement that names a missing table fails
  // as a whole, so the table is named only once it has been seen.
  let ledger = false;
  const ledgerAllowed = posture !== 'read-only';

  /** Runs `build(withLedger)` and keeps the ledger flag true to what the database says. */
  async function withLedger<T extends { ledger_exists: boolean }>(
    build: (named: boolean) => { sql: string; vars: Record<string, string> }, o: ReadOpts): Promise<T> {
    const ask = (named: boolean) => { const q = build(named); return door.run<T>(q.sql, q.vars, o); };
    if (!ledgerAllowed) return ask(false);
    let r: T;
    try {
      r = await ask(ledger);
    } catch (e) {
      if (!ledger || sqlstate(e) !== '42P01') throw e;
      ledger = false;                       // it was dropped since it was last seen
      return ask(false);
    }
    if (r.ledger_exists && !ledger) {       // first sight of it: ask once more, with it
      ledger = true;
      r = await ask(true);
    }
    return r;
  }

  const sparql = <T>(tag: string, query: string, cap: number, o: ReadOpts) =>
    door.run<T[]>(
      `/* console:${tag} */
select coalesce(json_agg(r.sparql), '[]'::json) from (select * from pgrdf.sparql(:'q') limit ${Number(cap)}) r;`,
      { q: query }, o);

  return {
    identity: (o) => door.run<EngineIdentity>(
      `/* console:identity */
select json_build_object(
  'role', current_user,
  'version', pgrdf.version(),
  'build_id', pgrdf.build_id(),
  'extversion', (select extversion from pg_extension where extname = 'pgrdf'),
  'server_version', current_setting('server_version'));`, {}, o),

    async list(o) {
      const r = await withLedger<{ totals: Totals; graphs: InventoryRow[]; ledger_exists: boolean; states: Record<string, string> | null }>(
        (named) => ({
          sql: `/* console:list */
select json_build_object(
  'totals', (select row_to_json(t) from pgrdf.graph_totals() t),
  'graphs', (select coalesce(json_agg(row_to_json(g)), '[]'::json) from pgrdf.graph_inventory() g),
  'ledger_exists', to_regclass('${LEDGER}') is not null,
  'states', ${named ? `(select coalesce(json_object_agg(l.graph_iri, l.state), '{}'::json) from ${LEDGER} l)` : 'null::json'});`,
          vars: {},
        }), o);
      return { totals: r.totals, graphs: r.graphs, states: r.states };
    },

    async row(iri, o) {
      const r = await withLedger<{ row: InventoryRow | null; ledger_exists: boolean; state: string | null }>(
        (named) => ({
          // The name is typed as text on purpose: a bare quoted number would still be read
          // as an IRI, but the cast leaves no doubt which form of the function is meant.
          sql: `/* console:row */
select json_build_object(
  'row', (select row_to_json(g) from pgrdf.graph_inventory(:'iri'::text) g),
  'ledger_exists', to_regclass('${LEDGER}') is not null,
  'state', ${named ? `(select l.state from ${LEDGER} l where l.graph_iri = :'iri')` : 'null::text'});`,
          vars: { iri },
        }), o);
      return { row: r.row, state: r.state };
    },

    async sample(iri, limit, o) {
      const n = Number(limit);
      const rows = await sparql<{ s: string; p: string; o: string }>(
        'sample', `SELECT ?s ?p ?o WHERE { GRAPH <${iri}> { ?s ?p ?o } } LIMIT ${n}`, n, o);
      return rows.map((b): Triple => [b.s, b.p, b.o]);
    },

    async shape(iri, part: ShapePart, limit, o) {
      const n = Number(limit);
      // Counts in SPARQL bindings arrive as strings.
      if (part === 'classes') {
        const rows = await sparql<{ c: string; n: string }>('shape-classes',
          `SELECT ?c (COUNT(?s) AS ?n) WHERE { GRAPH <${iri}> { ?s a ?c } } GROUP BY ?c ORDER BY DESC(?n) LIMIT ${n}`, n, o);
        return rows.map((b): [string, number] => [b.c, Number(b.n)]);
      }
      const rows = await sparql<{ p: string; n: string }>('shape-predicates',
        `SELECT ?p (COUNT(*) AS ?n) WHERE { GRAPH <${iri}> { ?s ?p ?o } } GROUP BY ?p ORDER BY DESC(?n) LIMIT ${n}`, n, o);
      return rows.map((b): [string, number] => [b.p, Number(b.n)]);
    },

    feed(after, page, maxActs, o) {
      const args = [
        ...(after === null ? [] : [`after => :'after'::xid8`]),
        ...(page === null ? [] : [`page => :'page'`]),
        `max_acts => ${Number(maxActs)}`,
      ].join(', ');
      return door.run<FeedRow[]>(
        `/* console:feed */
select coalesce(json_agg(json_build_object(
  'complete_below', f.complete_below::text, 'next_page', f.next_page,
  'act_id', f.act_id, 'graph_id', f.graph_id, 'graph_iri', f.graph_iri, 'act', f.act) order by f.ordinality), '[]'::json)
from pgrdf.graph_act_feed(${args}) with ordinality f;`,
        { ...(after === null ? {} : { after }), ...(page === null ? {} : { page }) }, o);
    },

    onNewConnection: (fn) => door.onNewConnection(fn),
    close: () => door.close(),
  };
}
