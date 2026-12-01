// The tools of pgRDF's door: emissions (all SQL), the tools themselves, and their plain-text
// rendering. This file began as a copy of pgrdf-mcp 0.3.9 (pgrdf-mcp.mjs, 2026-11-25) and is
// now maintained here. What changed in the copy, and nothing else:
//   - no stdio loop and no MCP framing: the server's faces are in server/;
//   - no process-wide state: the whole body is a factory, instantiated per call;
//   - one pooled connection per call instead of one connection for the process;
//   - configuration is passed in, the environment is never read;
//   - the workspace door guard is gone (a served door is one process on one database);
//   - pgrdf_reload is gone (a caller must not change what the server runs).
// The tool bodies, the SQL and the rendering are as they were.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, mkdirSync, writeFileSync, existsSync,
         openSync, writeSync, closeSync, createReadStream, rmSync, rmdirSync } from 'node:fs';
import { join, relative, basename, dirname } from 'node:path';
import { homedir } from 'node:os';

/**
 * One instance per call. `C` is that call's own state (its connection, its notices, its
 * budget record). `S` is what the door shares between calls: facts about the database.
 * `ENV` is what the door was told at start. Nothing in here reads the environment.
 */
export function instantiate(C, S, ENV) {
const PKG = ENV.pkg;
const log = (m) => ENV.log(m);

// ═══ L1 DOOR ══════════════════════════════════════════════════════════════════

const PGCONF = {
  host: ENV.PGRDF_HOST || '127.0.0.1',
  port: Number(ENV.PGRDF_PORT || '5432'),
  database: ENV.PGRDF_DB || 'postgres',
  user: ENV.PGRDF_USER || 'postgres',
  ...(ENV.PGRDF_PASSWORD ? { password: ENV.PGRDF_PASSWORD } : {}),
  connectionTimeoutMillis: 10000,     // a door that went dark answers FAULT, never hangs
};

// ── the door, named ───────────────────────────────────────────────────────────
// The registration key carries the door; this server carries it back on every
// reply. The slug comes from the BENCH, never from whatever the env contains —
// pgRDF connects to a Postgres port, so there is no URL to derive a name from.
const DOOR = ENV.PGRDF_DOOR || ENV.PGRDF_INSTANCE || `${PGCONF.host}:${PGCONF.port}`;
// Posture: 'full' or 'read-only'. A read-only door is for a database that belongs to
// another application — read and compare, never write. pgRDF carries no identity, so
// an unattributed write into a kernel-governed substrate is exactly the ambiguity I22
// here forbids.
const POSTURE = (ENV.PGRDF_POSTURE || 'full').toLowerCase();
const READ_ONLY = POSTURE === 'read-only';
// One call, one connection, taken from the pool the first time the call needs it.
// The session settings pgrdf-mcp made here are made once per connection by the pool's owner.
async function pg() {
  if (C.client) return C.client;
  C.client = await C.connect();
  return C.client;
}
const takeNotices = () => C.notices.splice(0, C.notices.length);

// An answer too big for ONE JS string (0x1fffffe8 characters, about 512 MiB) makes the
// pg driver throw ERR_STRING_TOO_LONG inside its socket handler. That is outside every
// try, and by default it kills the process: the client sees "Connection closed" with no
// verdict (measured 2026-11-21). The export paths stream now, so they never build such
// a value. This net catches whatever else does, e.g. pgrdf_query with a huge limit_rows.
// It catches ONLY that error. It discards the one connection whose protocol state is now
// unknown; the pending call then rejects, and q() turns that into a typed refusal.
// Every other uncaught error keeps the default: print it and exit 1. Installed once per
// process, so a hot reload does not stack handlers.
const oversizeRefusal = () => new PolicyRefusal(
  'the answer is larger than one value can carry (over 512 MiB as text) — the connection was discarded and nothing was returned',
  'result size', 'narrow the request: a lower limit_rows, a GRAPH clause or a LIMIT; for a whole graph, pgrdf_backup action=run streams it to a file');
// The process-wide net for ERR_STRING_TOO_LONG lives with whoever owns the pool (core/index.ts).

// ── the call budget (v0.3.1) ──────────────────────────────────────────────────
// Every tool call runs under a deadline the DATABASE enforces: each statement is
// prefixed with SET LOCAL statement_timeout = <what remains of the call>, so a
// runaway is cancelled server-side at the budget instead of being abandoned by a
// client that stopped waiting while its backend kept spilling (measured 2026-10-02:
// an abandoned cross-graph anti-join wrote 16 GB of temp before an operator
// cancelled it). Reads default under a typical client tool timeout, so the typed
// answer arrives before the caller stops listening; verbs that move whole graphs
// get longer. An operator's statement_timeout on the role is a ceiling the DEFAULT
// respects; an explicit timeout_s is the caller's own word and overrides it;
// timeout_s=0 sets no budget of ours, so the role's own limit (if any) still holds.
const BUDGET_S = { read: 90, long: 600 };
function budgetOf(long, args) {
  const dflt = long ? BUDGET_S.long : BUDGET_S.read;
  if (args.timeout_s === undefined || args.timeout_s === null || args.timeout_s === '') return { s: dflt, source: 'default' };
  const s = Number(args.timeout_s);
  if (!Number.isFinite(s) || s < 0)
    throw new PolicyRefusal(`timeout_s must be a number of seconds ≥ 0, got '${args.timeout_s}'`, 'invalid argument',
      `omit it for the default (${dflt} s), or pass 0 for unbounded`);
  return { s, source: 'timeout_s' };
}
// The prefix for the NEXT statement of the current call — or a refusal, if the
// call was cancelled or its budget is already spent between statements.
function budgetPrefix() {
  const c = C.call;
  if (!c) return '';
  if (c.cancelled) throw Object.assign(new Error(`${c.verb} cancelled by the client before its next statement — no verdict`), { code: '57014' });
  if (!c.budgetMs) return '';
  const left = c.deadline - Date.now();
  if (left <= 0)
    throw new PolicyRefusal(`${c.verb} spent its ${c.budgetS} s call budget between statements — nothing further was sent`,
      'call budget', 're-run with timeout_s=<seconds> (0 = unbounded), or narrow the request');
  const roleCap = c.source === 'default' && S.roleTimeoutMs > 0 ? S.roleTimeoutMs : Infinity;
  c.roleCapped = roleCap < left;
  return `set local statement_timeout = ${Math.ceil(Math.min(left, roleCap))};\n`;
}
// A 57014 means three different things; only one of them is a verdict.
function overrun(e) {
  const c = C.call;
  if (e?.code !== '57014' || !c) return e;
  if (/statement timeout/i.test(e.message)) {
    const after = c.done
      ? `\n${c.done} earlier statement(s) of this call had already committed${c.writes
          ? ' — this verb writes, so state may have changed: query before any retry (I21)'
          : ' (reads — nothing changed)'}`
      : '\nNothing this call ran had committed.';
    const limit = !c.budgetMs || c.roleCapped
      ? `this role's own statement_timeout (${S.roleTimeoutMs / 1000} s, set by the operator)`
      : `its ${c.budgetS} s call budget (${c.source})`;
    return new PolicyRefusal(
      `${c.verb} ran past ${limit} — the database cancelled the running statement and rolled it back.${after}`,
      'call budget', 're-run with timeout_s=<seconds> — an explicit budget is the caller\'s own word and overrides the default and the role\'s — or narrow the query; the overrun is the information');
  }
  return Object.assign(new Error(c.cancelled
    ? `${c.verb} cancelled by the client (notifications/cancelled) — its backend was signalled; no verdict was reached`
    : `${c.verb} was cancelled from OUTSIDE this server (another session's pg_cancel_backend?) — no verdict was reached; query before any retry`),
    { code: '57014' });
}

// A connection opened by an older module (it survives pgrdf_reload by design) never
// got the session settings above — fill them in once, on first use.
async function upgradeSession() {
  if (S.connCheck === undefined) {
    try { await q(`set client_connection_check_interval = '10s'; select to_json(true);`); S.connCheck = '10s'; }
    catch { S.connCheck = null; }
  }
  if (S.roleTimeoutMs === undefined) {
    // reset_val, not setting: the login default, unaffected by any SET LOCAL.
    try { S.roleTimeoutMs = Number(await q(`select to_json(reset_val::bigint) from pg_settings where name = 'statement_timeout';`)) || 0; }
    catch { S.roleTimeoutMs = 0; }
  }
}

// A backend is cancelled from another connection of the pool: pg_cancel_backend is
// allowed on a backend of one's own role, so no extra grant is needed.
const cancelBackend = (pid) => C.cancelBackend(pid);

// psql-style :'var' interpolation (I7): single-quoted literal, embedded quotes doubled.
const qlit = (v) => `'${String(v).replace(/'/g, "''")}'`;
function interpolate(sql, vars) {
  return sql.replace(/:'([A-Za-z_][A-Za-z0-9_]*)'/g, (m, k) => {
    if (!(k in vars)) throw new PolicyRefusal(`SQL references :'${k}' but no such variable was passed`, 'internal argument wiring');
    return qlit(vars[k]);
  });
}

// One value from the batch's last row-bearing statement. Multi-statement simple
// query = ONE implicit transaction: an error anywhere aborts the whole batch.
// Errors are rethrown UNWRAPPED so classify() can read code/hint/detail.
async function q(sql, vars = {}) {
  const text = budgetPrefix() + interpolate(sql, vars);
  const run = async () => {
    const r = await (await pg()).query(text);
    const results = Array.isArray(r) ? r : [r];
    if (C.call) C.call.done++;                  // committed — the overrun report counts these
    for (let i = results.length - 1; i >= 0; i--) {
      const rows = results[i].rows;
      if (rows && rows.length) {
        const v = rows[rows.length - 1][results[i].fields[0].name];
        if (typeof v === 'string') { try { return JSON.parse(v); } catch { return v; } }
        return v;
      }
    }
    return null;
  };
  try { return await run(); }
  catch (e) {
    if (C.oversize) { C.oversize = false; throw oversizeRefusal(); }   // never retried: it would only fail again
    if (e?.code) throw e;                       // an SQL verdict — never retried
    C.discard();                                // a pooled connection is dropped, never ended by hand
    if (/terminat|ECONNRESET|ECONNREFUSED|Connection|not queryable/i.test(String(e?.message))) return await run();
    throw e;
  }
}

// Our own policy refusals (ordering, argument validation) — refusal-shaped but
// OURS, carrying a named rule instead of an engine SQLSTATE.
class PolicyRefusal extends Error {
  constructor(message, rule, hint) { super(message); this.policy = rule || 'policy'; this.pgrdfHint = hint; }
}

// The envelope (spec §5). Refusal = a declared engine class, or our named policy.
// Class XX — or no code at all — is fault-shaped: no verdict was reached.
const REFUSAL_CLASSES = { '0A': 'feature_not_supported', '22': 'invalid_input', '2B': 'dependent_objects', '42': 'undefined_or_conflict', '54': 'limit_exceeded', '55': 'prerequisite_state' };
// Code-level labels where the class name would mislead: 42501 is a privilege refusal,
// not a naming one, and on a read-only door it is the INTENDED answer.
// pgRDF 0.6.41 splits U+0000 in two: 22P05 = this INPUT was refused, nothing stored;
// 22021 = the database ALREADY holds such a term, so export_graph, graph_manifest and the
// digests refuse that graph, and the HINT names nul_term_report() and the reload.
const REFUSAL_CODES = { '42501': 'insufficient_privilege', '42704': 'undefined_object', '42710': 'duplicate_object', '55P03': 'lock_not_available', '54000': 'program_limit_exceeded', '0A000': 'feature_not_supported', '22023': 'invalid_parameter_value',
                        '22021': 'character_not_in_repertoire', '22P05': 'untranslatable_character' };
function classify(e) {
  if (e instanceof PolicyRefusal)
    return { outcome: 'refusal', policy: e.policy, error: e.message, ...(e.pgrdfHint ? { hint: e.pgrdfHint } : {}) };
  const code = e?.code && /^[0-9A-Z]{5}$/.test(e.code) ? e.code : null;
  const cls = code ? code.slice(0, 2) : null;
  if (code && cls !== 'XX' && REFUSAL_CLASSES[cls])
    return { outcome: 'refusal', sqlstate: code, class: REFUSAL_CODES[code] || REFUSAL_CLASSES[cls], error: e.message,
             ...(e.hint ? { hint: e.hint } : {}), ...(e.detail ? { detail: e.detail } : {}) };
  // A fault reached no verdict, but whatever the database said about it is kept.
  return { outcome: 'fault', ...(code ? { sqlstate: code } : {}), error: String(e?.message || e),
           ...(e?.hint ? { hint: e.hint } : {}), ...(e?.detail ? { detail: e.detail } : {}) };
}

// Connect protocol steps 1+2 (spec §9): the identity triple, then the stable
// surface — asked once per process, cached, never probed.
// THE ROLE NAME IS THE BENCH ASSERTION — <client>__<bench>, e.g.
// pgrdf_mcp__mydb_localhost. A role exists only on its own bench, so a mis-pointed
// connection string fails at AUTHENTICATION, before any verb; the client asserts
// `current_user`, never a separately maintained GUC (one was tried: it was unset on
// most benches when measured, and a name nobody maintains asserts nothing). On a mismatch an MCP server refuses EVERY verb (reads included: on the
// wrong database nothing you read is what you think it is), naming why instead of
// handing the caller a dead pipe (I8).
async function benchCheck() {
  // S survives a hot-swap by design (the pool must), but a swap can change what
  // "bench assertion" MEANS — a cached verdict is only valid under the code that
  // computed it. Version-stamp it so a reload re-derives instead of serving the
  // old mechanism's answer (observed live: 0.2.3's 'unnamed' surviving into 0.2.4).
  if (S.bench && S.benchVersion === PKG.version) return S.bench;
  const named = await q(`select to_json(current_user);`);
  const instance = ENV.PGRDF_INSTANCE || null;
  const expected = instance ? `pgrdf_mcp__${instance.replace(/-/g, '_')}` : null;
  let verdict;
  if (!expected)         verdict = 'unasserted';     // registration names no instance
  else if (named === expected) verdict = 'confirmed';
  else                   verdict = 'MISMATCH';
  S.bench = { named, expected, verdict };
  S.benchVersion = PKG.version;
  return S.bench;
}
function assertBench(verb) {
  const b = S.bench;
  if (!b || b.verdict !== 'MISMATCH') return b;
  throw new PolicyRefusal(
    `${verb} refused: this connection is not authenticated as this bench's own role.\n  registration expects  ${b.expected}\n  connected as          ${b.named}\nThe role name IS the bench assertion: a role exists only on its own bench, so a wrong door fails at authentication — this refusal means PGRDF_USER and PGRDF_INSTANCE in the registration disagree with each other.`,
    'bench assertion (current_user)',
    'align PGRDF_USER with pgrdf_mcp__<instance underscores> in the registration, then reconnect /mcp');
}

// The identity triple is read LIVE, every time — never cached. A cached triple is a
// verdict about a connection that may no longer exist: measured 2026-10-02, a door
// kept reporting 0.6.36 / v0.6.35-dirty ("NOT CITABLE") across an engine upgrade
// to a citable 0.6.37, because the cache outlived the reconnect that faced the new
// engine. It is one cheap query; a stale citability verdict is the expensive thing.
// version()/build_id() come from the .so THIS backend loaded and extversion from the
// catalog, so an in-place ALTER EXTENSION UPDATE that this backend has not reloaded
// shows as a mismatch — which it is.
async function identity() {
  await benchCheck();
  const r = await q(`select json_build_object('version', pgrdf.version(), 'build_id', pgrdf.build_id(),
    'extversion', (select extversion from pg_extension where extname='pgrdf'),
    'backend', pg_backend_pid(), 'postmaster_start', pg_postmaster_start_time());`);
  const { backend, postmaster_start, ...triple } = r;
  const citable = triple.build_id === `v${triple.version}` && triple.extversion === triple.version;
  return { ...triple, citable,
    ...(citable ? {} : { not_citable: /dirty|unknown/.test(triple.build_id) ? 'workstation build (build_id self-confesses)' : 'identity triple mismatch' }),
    connection: { backend, postmaster_start } };
}
// The surface is cached, but only for the connection, server start and extension
// version it was read under — any of the three changing re-reads it.
async function surfaceSet(eng) {
  const e = eng || await identity();
  const key = `${PKG.version}|${e.connection.backend}|${e.connection.postmaster_start}|${e.extversion}`;
  if (S.surface?.key === key) return S.surface;
  // PL-1: the unit is (proname, identity_args) — overloads are distinct rows.
  const rows = await q(`select coalesce(json_agg(name), '[]'::json) from pgrdf.surface() where class = 'stable';`);
  S.surface = { names: new Set(rows), rows: rows.length, key };
  return S.surface;
}

// ═══ L2 EMISSIONS — all SQL lives here ════════════════════════════════════════

// PL-2: graph_id() returns NULL on unknown IRIs and STRICT functions pass it
// through silently. Every iri→gid conversion goes through this check.
async function gidOf(iri, { must = true } = {}) {
  const gid = await q(`select to_json(pgrdf.graph_id(:'iri'));`, { iri });
  if (gid === null && must)
    throw new PolicyRefusal(`unknown graph <${iri}> — graph_id() returned NULL, and feeding NULL onward is the silent-refusal bypass (PL-2)`,
      'unknown graph', 'create it with pgrdf_graph_create, or check the IRI for typos and case — two IRIs differing only in case are two graphs');
  return gid;
}

const inventory   = () => q(`select coalesce(json_agg(row_to_json(t) order by t.graph_id), '[]'::json) from pgrdf.graph_inventory() t;`);
const inventoryFor = async (iri) => (await inventory()).find((g) => g.iri === iri) || null;
const orphans     = () => q(`select coalesce(json_agg(x), '[]'::json) from pgrdf.orphan_partitions() x;`);
const lastCall    = () => q(`select pgrdf.last_call_stats();`);
// The disk guard is temp_file_limit — SUSET, so only a superuser can set it for this
// role. Measured, never assumed: -1 means a runaway can fill the disk.
const tempGuard   = () => q(`select json_build_object('temp_file_limit', current_setting('temp_file_limit'),
  'source', (select source from pg_settings where name = 'temp_file_limit'));`);
// RESIDUAL-3 (catalog, not data — v0.3.1): may this role create graphs? Creating a
// partition needs ownership of the quad parent and no GRANT confers that, so
// ownership is the one positive measurable from here. The engine's own predicates
// (bare booleans, zero args — pgRDF 0.6.37), when surface() lists them, replace this.
const createCap   = (engine) => engine.create
  ? q(`select json_build_object('create', pgrdf.can_create_graphs()${engine.drop ? `, 'drop', pgrdf.can_drop_graphs()` : ''});`)
  : q(`select json_build_object('owner', pg_get_userbyid(c.relowner), 'is_owner', pg_has_role(current_user, c.relowner, 'USAGE'))
       from pg_class c where c.oid = to_regclass('pgrdf._pgrdf_quads');`);
// export_graph is a SET-RETURNING function, one row per triple, in engine order. The
// manifest's bytes digest is defined over those lines, each newline-terminated.
//
// STREAMED since 0.3.6. Before, the whole graph came back as ONE value (string_agg,
// then to_json). One value has two hard ceilings: a JS string (0x1fffffe8 characters,
// about 512 MiB) and a PostgreSQL value (1 GB). Past the first, the pg driver threw
// ERR_STRING_TOO_LONG inside its socket handler, outside any try, and the process died.
// The client saw "Connection closed" with no verdict. Measured 2026-11-21: a 5.6M-triple
// graph (546 MB) killed the server after 15 s.
// A cursor keeps every value one line long, so a graph's size no longer reaches a
// single string. The manifest and the lines are read in ONE REPEATABLE READ READ ONLY
// transaction, so the digest comparison is about one snapshot even while others write.
// The call budget is re-armed before every statement, and a cancel stops the next FETCH.
// Calls are served one at a time (the stdin chain is serial), so nothing else can run
// inside this transaction.
// ── the engine's memory bound (v0.3.6) ───────────────────────────────────────────
// The engine's whole-graph functions hold the ENTIRE graph in backend memory:
// graph_manifest, graph_digest, structural_digest and export_graph (pgRDF ≤0.6.40, read
// in pgRDF's source, 2026-11-21). Measured as peak backend RSS (VmHWM) on a test
// database, 2026-11-21: graph_manifest used 3,316 MB at 3,463,215 triples and
// 5,226 MB at 5,592,712, about 0.95 GB per million. At 11,944,476 triples it went past
// the container's 7.7 GiB and was OOM-killed, and PostgreSQL then reset EVERY connection
// on the database.
// One call takes the whole door down, so it is refused before it is sent. The default is
// the largest size measured to complete. An operator who has checked the database's
// memory raises PGRDF_DIGEST_MAX_TRIPLES (0 = no guard).
// pgRDF 0.6.41 streams all four (reported by pgRDF 2026-11-24: graph_manifest of the
// 11.9M-triple graph peaked at 255 MB backend memory), so the guard applies only to an
// engine older than that. The read-only doors may still run one.
const DIGEST_MAX_DEFAULT = 5600000;
const DIGEST_MAX = (() => {
  const v = ENV.PGRDF_DIGEST_MAX_TRIPLES;
  const n = v === undefined || v === '' ? DIGEST_MAX_DEFAULT : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : DIGEST_MAX_DEFAULT;
})();
const STREAMING_SINCE = [0, 6, 41];
const verBelow = (v, floor) => {
  const p = String(v || '').split(/[.-]/).slice(0, 3).map(Number);
  if (p.length < 3 || p.some((x) => !Number.isFinite(x))) return true;   // unreadable = assume old
  for (let i = 0; i < 3; i++) if (p[i] !== floor[i]) return p[i] < floor[i];
  return false;
};
async function assertDigestable(gid, what) {
  if (!DIGEST_MAX) return;
  // The version first (about 1 ms): graph_inventory() counts EVERY graph even when filtered
  // to one, about 2 s at 71 graphs and 62M triples (measured 2026-11-25), so it is read
  // only when the guard actually applies.
  const ext = await q(`select to_json((select extversion from pg_extension where extname = 'pgrdf'));`);
  if (!verBelow(ext, STREAMING_SINCE)) return;             // the engine streams: no memory bound to guard
  const n = Number(await q(`select coalesce(max(t.asserted), 0) from pgrdf.graph_inventory() t where t.graph_id = :'g'::bigint;`, { g: gid }) ?? 0);
  if (n > DIGEST_MAX)
    throw new PolicyRefusal(`graph ${gid} holds ${num(n)} asserted triples, above ${num(DIGEST_MAX)} — ${what} was not sent. The engine's whole-graph functions (graph_manifest, graph_digest, structural_digest, export_graph) hold the entire graph in backend memory, about 1 GB per million triples (measured). Past the database's memory one call is OOM-killed, and PostgreSQL then resets EVERY connection on this database (measured 2026-11-21 at 11.9M triples).`,
      'engine memory bound', "raise PGRDF_DIGEST_MAX_TRIPLES in this door's registration once the database has the memory (about 1 GB per million triples, plus headroom). The guard is lifted when pgRDF streams these functions");
}

const EXPORT_BATCH = 20000;
const INLINE_MAX_BYTES = 64 * 1024 * 1024;   // pgrdf_export's inline ceiling; files have none
async function streamExport(gid, onBatch) {
  const id = Number(gid);
  if (!Number.isSafeInteger(id)) throw new PolicyRefusal(`graph_id must be an integer, got '${gid}'`, 'invalid argument');
  await assertDigestable(id, 'graph_manifest + export_graph');
  const c = await pg();
  const run = async (sql) => { const r = await c.query(budgetPrefix() + sql); return Array.isArray(r) ? r[r.length - 1] : r; };
  await c.query('begin isolation level repeatable read read only');
  try {
    const man = (await run(`select pgrdf.graph_manifest(${id}::bigint) as m;`)).rows[0]?.m;
    await run(`declare pgrdf_mcp_export no scroll cursor for
      select t.l from pgrdf.export_graph(${id}::bigint) with ordinality t(l, ord) order by t.ord;`);
    for (;;) {
      const rows = (await run(`fetch ${EXPORT_BATCH} from pgrdf_mcp_export;`)).rows;
      if (!rows.length) break;
      await onBatch(rows.map((r) => r.l));
    }
    await c.query('commit');
    return man;
  } catch (e) {
    try { await c.query('rollback'); } catch {}   // a dead connection rolls back by itself
    throw e;
  }
}
// The graph, streamed to a file: sha256, line count and U+0000 lines are taken on the
// way through, so nothing holds the whole graph in memory.
async function exportToFile(gid, file) {
  const fd = openSync(file, 'w');
  const h = createHash('sha256');
  let lines = 0, bytes = 0;
  const nul = [];
  let man;
  try {
    man = await streamExport(gid, (batch) => {
      let chunk = '';
      for (const l of batch) { lines++; if (l.includes('\u0000')) nul.push(lines); chunk += l + '\n'; }
      const b = Buffer.from(chunk, 'utf8');
      for (let off = 0; off < b.length;) off += writeSync(fd, b, off, b.length - off);
      h.update(b); bytes += b.length;
    });
  } finally { closeSync(fd); }
  return { manifest: man, sha256: h.digest('hex'), lines, bytes, nul };
}
// sha256 of a file, read back in chunks: a backup is verified against what is ON DISK.
async function shaFile(path) {
  const h = createHash('sha256');
  for await (const b of createReadStream(path)) h.update(b);
  return h.digest('hex');
}
const manifestOf  = async (gid) => { await assertDigestable(gid, 'graph_manifest'); return q(`select pgrdf.graph_manifest(:'g'::bigint);`, { g: gid }); };
const integrityOf = (gid) => q(`select pgrdf.graph_integrity(:'g'::bigint);`, { g: gid });
const digestsOf   = async (gid) => { await assertDigestable(gid, 'graph_digest + structural_digest');
  return q(`select json_build_object('structural', pgrdf.structural_digest(:'g'::bigint), 'identity', pgrdf.graph_digest(:'g'::bigint));`, { g: gid }); };
const addGraph    = (iri) => q(`select to_json(pgrdf.add_graph(:'iri'));`, { iri });
const clearGraph  = (iri) => q(`select to_json(pgrdf.clear_graph(:'iri'::text));`, { iri });
const lockGraph   = (gid, reason) => q(`select to_json(pgrdf.lock_graph(:'g'::bigint, :'r'));`, { g: gid, r: reason });
const unlockGraph = (gid, reason) => q(`select to_json(pgrdf.unlock_graph(:'g'::bigint, :'r'));`, { g: gid, r: reason });
const materializeG = (gid, profile) => q(`select to_json(pgrdf.materialize(:'g'::bigint, :'p'));`, { g: gid, p: profile });
const validateG   = (dataGid, shapesGid, mode, strict) =>
  q(`select to_json(pgrdf.validate(:'d'::bigint, :'s'::bigint, :'m', ${strict ? 'true' : 'false'}));`, { d: dataGid, s: shapesGid, m: mode });

// SPARQL row verbs. Rows ride json_agg; counts in bindings arrive as strings.
const sparqlRows = (query, { fn = 'sparql', cap = 500, failClosed = false } = {}) =>
  q(`${failClosed ? "select set_config('pgrdf.on_path_truncation','error', true);" : ''}
     select coalesce(json_agg(r.${fn}),'[]'::json) from (select * from pgrdf.${fn}(:'q') limit ${Number(cap)}) r;`, { q: query });
const sparqlUpdate = (update) => q(`select coalesce(json_agg(x),'[]'::json) from pgrdf.sparql(:'q') x;`, { q: update });
const parseQ = (query) => q(`select to_json(pgrdf.sparql_parse(:'q'));`, { q: query });
const sqlQ   = (query) => q(`select to_json(pgrdf.sparql_sql(:'q'));`, { q: query });
const parseContent = (fmt, content, gid, base, strict) => fmt === 'turtle'
  ? q(`select to_json(pgrdf.parse_turtle_verbose(:'c', :'g'::bigint, nullif(:'b','')));`, { c: content, g: gid, b: base || '' })
  : q(`select to_json(pgrdf.${fmt === 'nquads' ? 'parse_nquads' : 'parse_trig'}(:'c', :'g'::bigint, ${strict ? 'true' : 'false'}));`, { c: content, g: gid });

// RESIDUAL-1 (spec §7 M2, LIB §12B) — the ONE licensed private reach: sh:in RDF
// lists. rdf:rest*/rdf:first REFUSES at execution ("blank-node object in query not
// supported" — measured 2026-08-27, while sparql_parse called it runnable), so the
// enumeration is unreachable through the supported surface. Deleted the day the
// engine ships list traversal.
const shInLists = (iri) => q(`
  with t as (select s.lexical_value s, p.lexical_value p, o.lexical_value o, o.term_type ot
    from pgrdf._pgrdf_quads x
    join pgrdf._pgrdf_dictionary s on s.id=x.subject_id
    join pgrdf._pgrdf_dictionary p on p.id=x.predicate_id
    join pgrdf._pgrdf_dictionary o on o.id=x.object_id
    where x.graph_id = pgrdf.graph_id(:'iri')),
  w as (
    with recursive w(head, node, ot, val) as (
      select i.s, i.o, null::smallint, null::text from t i where i.p='http://www.w3.org/ns/shacl#in'
      union all
      select w.head, r.o, f.ot, f.o from w
      join t f on f.s=w.node and f.p='http://www.w3.org/1999/02/22-rdf-syntax-ns#first'
      join t r on r.s=w.node and r.p='http://www.w3.org/1999/02/22-rdf-syntax-ns#rest')
    select * from w)
  select coalesce(json_agg(row_to_json(s)), '[]'::json) from (
    select head, count(*) filter (where ot=1) iri_members, count(*) filter (where ot=3) literal_members
    from w where val is not null group by head) s;`, { iri });

// RESIDUAL-2 (recon decision 2026-08-27) — put_construct_rows is classed
// `internal`, but stable construct()'s own note names it "the round-trip partner
// of construct()". Used under that license; the promotion ask is filed upstream.
const deriveInto = (constructQ, dstGid) =>
  q(`select to_json(coalesce((select pgrdf.put_construct_rows(array_agg(r), :'g'::bigint)
       from pgrdf.construct(:'q') r), 0));`, { q: constructQ, g: dstGid });

// ── the policy ledger — ordering, validation records, source digests. Drift
// detection and locks are the ENGINE's now (M4); this table keeps only what the
// engine cannot know: which lifecycle step WE last completed, and why.
async function ensureLedger() {
  if (READ_ONLY) return;            // no ledger on a read-only door — it would be a write
  if (S.ledgerReady) return;
  // Create only what is MISSING. `create schema if not exists` is privilege-checked
  // against database CREATE before it checks existence, so issuing it unconditionally
  // demands CREATE on the database from a role that already owns its ledger.
  const have = await q(`select json_build_object('schema', to_regnamespace('pgrdf_mcp') is not null,
                                                 'table',  to_regclass('pgrdf_mcp.ledger') is not null);`);
  if (have?.table) { S.ledgerReady = true; return; }
  await q(`
    ${have?.schema ? '' : 'create schema if not exists pgrdf_mcp;'}
    create table if not exists pgrdf_mcp.ledger(
      graph_iri      text primary key,
      state          text not null default 'ingested',
      asserted       bigint,
      inferred       bigint,
      source_digest  text,
      content_digest text,
      validation     jsonb,
      lock_reason    text,
      locked_at      timestamptz,
      updated_at     timestamptz not null default now());
    select json_build_object('ok', true);`);
  S.ledgerReady = true;
}
async function ledgerGet(iri) {
  if (READ_ONLY) return null;
  await ensureLedger();
  return q(`select coalesce(row_to_json(l)::json, 'null'::json)
            from (select * from pgrdf_mcp.ledger where graph_iri = :'iri') l;`, { iri });
}
async function ledgerSet(iri, state, extra = {}) {
  await ensureLedger();
  const g = await inventoryFor(iri);
  return q(`
    insert into pgrdf_mcp.ledger as l
      (graph_iri, state, asserted, inferred, source_digest, content_digest, validation, lock_reason, locked_at, updated_at)
    values (:'iri', :'state', :'a'::bigint, :'i'::bigint,
            nullif(:'sd',''), nullif(:'cd',''), nullif(:'val','')::jsonb,
            nullif(:'lr',''), case when :'state'='locked' then now() end, now())
    on conflict (graph_iri) do update set
      state = excluded.state, asserted = excluded.asserted, inferred = excluded.inferred,
      source_digest  = coalesce(excluded.source_digest,  l.source_digest),
      content_digest = case when excluded.state='locked' then excluded.content_digest else l.content_digest end,
      validation     = coalesce(excluded.validation, case when excluded.state in ('validated','locked') then l.validation end),
      lock_reason    = excluded.lock_reason, locked_at = excluded.locked_at, updated_at = now()
    returning row_to_json(l);`,
    { iri, state, a: g?.asserted ?? 0, i: g?.inferred ?? 0,
      sd: extra.source_digest || '', cd: extra.content_digest || '',
      val: extra.validation ? JSON.stringify(extra.validation) : '', lr: extra.lock_reason || '' });
}
const ledgerDrop = (iri) => q(`delete from pgrdf_mcp.ledger where graph_iri = :'iri'; select json_build_object('ok',true);`, { iri });

// Ordering policy (I1) — the engine owns facts; this order is OUR opinion, kept.
async function guardOrder(iri, needState, verb) {
  const l = await ledgerGet(iri);
  if (!l || !needState.includes(l.state))
    throw new PolicyRefusal(`${verb} requires lifecycle state [${needState}] but <${iri}> is '${l?.state || 'untracked'}'`,
      'lifecycle ordering', 'order: import → materialize → validate → checkpoint');
  return l;
}
// Freshness is the ENGINE's fact (E4) — the ledger's re-count drift guard is deleted.
async function guardFresh(iri, verb) {
  const g = await inventoryFor(iri);
  if (!g) throw new PolicyRefusal(`unknown graph <${iri}>`, 'unknown graph');
  if (g.materialization !== 'current')
    throw new PolicyRefusal(`${verb} needs a current materialization but the engine reports '${g.materialization}' for <${iri}>`,
      'stale materialization', `run pgrdf_materialize iri=${iri} — the engine records freshness at materialize time`);
  return g;
}

// ── backup cache — client-side, keyed by the EXPLICIT instance name (I17).
// De-CK'd per I22: no pgck.* / ckp.* reads; the folder binding is informational
// because this bench re-initializes at will (I18).
const CACHE_ROOT = join(homedir(), '.cache', 'pgrdf-mcp');
const INSTANCE = ENV.PGRDF_INSTANCE || `${PGCONF.host}-${PGCONF.port}-${PGCONF.database}`;
const INSTANCE_SOURCE = ENV.PGRDF_INSTANCE ? 'PGRDF_INSTANCE (explicit)' : 'fallback host-port-db — set PGRDF_INSTANCE';
const cacheDir = () => join(CACHE_ROOT, INSTANCE);
function bindInstance() {
  const dir = cacheDir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'INSTANCE.json');
  const now = new Date().toISOString();
  if (existsSync(file)) {
    const prev = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...prev, last_seen: now, engine_port: PGCONF.port }, null, 2));
  } else {
    writeFileSync(file, JSON.stringify({ instance: INSTANCE, instance_source: INSTANCE_SOURCE,
      host: PGCONF.host, port: PGCONF.port, database: PGCONF.database,
      first_seen: now, last_seen: now }, null, 2));
  }
  return { instance: INSTANCE, source: INSTANCE_SOURCE };
}
const slug = (iri) => String(iri).replace(/^urn:/, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const graphDir = (gid, iri) => join(cacheDir(), `${gid}-${slug(iri)}`);
const stampNow = () => new Date().toISOString().replace(/:\d\d\.\d+Z$/, 'Z').replace(':', '');
const STAMP_RE = /^\d{4}-\d\d-\d\dT\d{4}Z$/;
const stampsOf = (dir) => existsSync(dir) ? readdirSync(dir).filter((d) => STAMP_RE.test(d)).sort() : [];
const stampToMs = (s) => Date.parse(`${s.slice(0, 11)}${s.slice(11, 13)}:${s.slice(13, 15)}:00Z`);
const ageStr = (ms) => {
  if (ms == null || !isFinite(ms)) return '—';
  const m = Math.floor(ms / 60000);
  if (m < 120) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h` : `${Math.floor(h / 24)}d`;
};
const pad = (s, n) => String(s).length >= n ? String(s).slice(0, n) : String(s) + ' '.repeat(n - String(s).length);
const rpad = (s, n) => String(s).length >= n ? String(s) : ' '.repeat(n - String(s).length) + String(s);
const num = (n) => Number(n).toLocaleString('en-US');
const shaHex = (x) => createHash('sha256').update(x).digest('hex');

// U+0000 (reported to pgRDF as N1). A literal holding U+0000 is legal RDF, but
// PostgreSQL text cannot hold it. pgRDF ≤0.6.40 stores it raw on some ingest routes; every
// later read that emits the term fails 22P05, and export_graph carries the raw byte out
// under a bytes digest that still MATCHES. Measured 2026-11-16 on a 1.4M-triple graph:
// line count equal, sha256 equal to the engine's, 2 lines holding U+0000. The backup said
// "verified" and the file cannot be loaded cleanly. So: counted on the way out, refused
// on the way in.
// An escape needs an ODD run of backslashes before it: `\\u0000` is a backslash, then text.
const NUL_ESCAPE = /(?<!\\)(?:\\\\)*\\(?:u0000|U00000000)/;
// The first U+0000 in a source, raw or escaped: { kind, line } or null.
function findNul(text) {
  const raw = text.indexOf('\u0000');
  const m = NUL_ESCAPE.exec(text);
  const esc = m ? m.index + m[0].lastIndexOf('\\') : -1;
  const at = raw < 0 ? esc : esc < 0 ? raw : Math.min(raw, esc);
  if (at < 0) return null;
  return { kind: at === raw ? 'a raw U+0000 byte' : 'the escape \\u0000', line: text.slice(0, at).split('\n').length };
}
const NUL_WARNING = (n) => `${n} line(s) hold U+0000. The bytes match the engine's digest, but PostgreSQL text cannot hold U+0000, so this file will not import cleanly (pgRDF N1). Cure: reload the graph from a corrected source.`;

// A plain table whose column widths come from the cells. Fixed widths ran a long IRI
// straight into its count and 'materialized' into MAT (fixed in 0.3.5). cols:
// [header, 'l'|'r'] pairs; rows: arrays of strings. Returns [header line, ...row lines].
function table(cols, rows) {
  const w = cols.map(([h], i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (r) => r.map((v, i) => cols[i][1] === 'r' ? rpad(v, w[i]) : pad(v, w[i])).join('  ').trimEnd();
  return [line(cols.map(([h]) => h)), ...rows.map(line)];
}

// Inventory merged with the policy ledger — the graph table's row source.
async function graphRows() {
  await ensureLedger();
  const inv = await inventory();
  const led = READ_ONLY ? {} : await q(`select coalesce(json_object_agg(graph_iri, row_to_json(l)), '{}'::json) from pgrdf_mcp.ledger l;`);
  // source_sha256 is the engine's digest of the LAST load only: a graph loaded in six
  // parts shows one digest and source_loads 6. Say so, so it is never read as the whole.
  return inv.map((g) => ({ ...g, asserted: Number(g.asserted), inferred: Number(g.inferred),
    ...(Number(g.source_loads) > 1 ? { source_sha256_covers: `the last of ${g.source_loads} loads only, not the whole graph` } : {}),
    state: led[g.iri]?.state || (READ_ONLY ? 'read-only' : 'untracked') }))
    .sort((a, b) => b.asserted - a.asserted || String(a.iri).localeCompare(String(b.iri)));
}
// Every backup ever taken of ONE IRI, across every graph_id it has had. A graph_id is
// not a stable identity: a drop and re-create, or a wiped bench, issues a new one (and
// pgRDF allocates MAX+1, so a dropped top id is REUSED by the next graph). The folder
// name is only a locator; each stamp's own manifest (engine_manifest.iri) is the
// authority — which also rules out two IRIs whose slugs collide. Works with the graph
// ABSENT from the store: restoring after a loss is the case backups exist for (I18).
function stampsForIri(iri) {
  const root = cacheDir(), want = slug(iri), out = [];
  if (!existsSync(root)) return out;
  for (const d of readdirSync(root)) {
    const m = /^(\d+)-(.+)$/.exec(d);
    if (!m || m[2] !== want) continue;
    const dir = join(root, d);
    for (const s of stampsOf(dir)) {
      let man = null;
      try { man = JSON.parse(readFileSync(join(dir, s, 'manifest.json'), 'utf8')); } catch { /* unreadable: listed, never restored */ }
      if (man?.engine_manifest?.iri && man.engine_manifest.iri !== iri) continue;
      out.push({ stamp: s, dir: join(dir, s), graph_id: man?.engine_manifest?.graph_id ?? Number(m[1]), manifest: man });
    }
  }
  return out.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : a.graph_id - b.graph_id));
}
// The backup COLUMN answers "is the current content saved?", so it reads only this
// incarnation's folder — a backup of an earlier graph under the same IRI does not cover it.
const lastBackup = (g) => {
  const st = stampsOf(graphDir(g.graph_id, g.iri));
  return st.length ? st[st.length - 1] : null;
};

// One graph → one stamped backup. Content via export_graph (M6), record via
// graph_manifest VERBATIM (M7). The engine's bytes digest is the verification
// anchor: local sha256 over the exported text must equal manifest.digests.bytes.
async function backupOne(g) {
  const stamp = stampNow();
  const dir = join(graphDir(g.graph_id, g.iri), stamp);
  // I11: new stamp, never a rewrite. Stamps have minute resolution, so a second
  // backup of the same graph inside one minute would land on the first — refuse it.
  // Checked BEFORE the export now that the export streams straight into the stamp.
  if (existsSync(dir))
    throw new PolicyRefusal(`a backup of <${g.iri}> already exists at stamp ${stamp} — stamps are per minute and are never rewritten`,
      'I11 never rewrite', 'run it again after the minute turns; the existing stamp is intact');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'graph.nt');
  const exportStarted = new Date().toISOString();
  let x;
  // A failed or cancelled export removes the stamp it created. A folder without a
  // manifest is not a backup, and leaving one would block the next run in this minute.
  try { x = await exportToFile(g.graph_id, file); }
  catch (e) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
    try { rmdirSync(dirname(dir)); } catch {}      // the graph's folder too, only if this left it empty
    throw e;
  }
  const { manifest: man, sha256: localSha, lines, bytes, nul } = x;
  const engineSha = man?.digests?.bytes?.value;
  const dropped = Number(man?.counts?.asserted ?? 0) - lines;
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
    schema: 'pgrdf-mcp/backup/2',
    instance: INSTANCE, export_started_at: exportStarted, captured_at: new Date().toISOString(),
    engine_manifest: man,                                    // the engine's object, verbatim (M7)
    lifecycle: { state: g.state, locked: g.locked, lock_reason: g.lock_reason || null,
                 materialization: g.materialization },
    content: { file: 'graph.nt', sha256: localSha, lines, bytes, format: 'ntriples', asserted_only: true,
               engine_bytes_digest: engineSha, digest_match: localSha === engineSha,
               snapshot: 'manifest and lines read in one REPEATABLE READ transaction',
               restorable: nul.length === 0,
               ...(nul.length ? { nul_lines: nul, WARNING_NUL: NUL_WARNING(nul.length) } : {}),
               ...(dropped > 0 ? { WARNING: `${dropped} asserted quad(s) in the manifest count did not export — store-integrity signal, run pgrdf_profile` } : {}) },
    restore: { target_iri_pattern: `urn:bak:<space>:${String(g.iri).replace(/^urn:/, '')}`,
               policy: 'never overwrite; new namespace, new graph_id',
               verify: `expect_sha256=${localSha}; post-restore graph_digest must equal engine_manifest.digests.identity` },
  }, null, 2));
  const readback = await shaFile(file);
  const verified = readback === localSha && localSha === engineSha;
  return { iri: g.iri, graph_id: g.graph_id, stamp, asserted: lines, bytes,
           sha256: localSha, engine_bytes_digest: engineSha, dir, verified,
           restorable: nul.length === 0, ...(nul.length ? { nul_lines: nul } : {}),
           dropped_unserializable: Math.max(dropped, 0),
           ...(verified ? {} : { VERIFY_FAILED: `local ${localSha.slice(0, 12)} · engine ${String(engineSha).slice(0, 12)} · readback ${readback.slice(0, 12)}` }) };
}

// Root label = enclosing git repo name (for urn:src: naming in sync/admit).
function repoLabel(root) {
  let d = root;
  for (;;) {
    try { statSync(join(d, '.git')); return basename(d); } catch { /* keep walking */ }
    const up = dirname(d);
    if (up === d) return basename(root);
    d = up;
  }
}

// ═══ L3 TOOLS — zero SQL beyond L2 ════════════════════════════════════════════

const TOOLS = {
  pgrdf_status: {
    desc: 'Engine identity (the triple: version/build_id/extversion — three equal values or the bench is not citable), stable surface count, global stats, and the last query call\'s per-call completeness figures.',
    args: {},
    run: async () => {
      const eng = await identity();
      const stable = await surfaceSet(eng);
      // stats() is OPTIONAL. Its counters are instance-wide (shared memory across every
      // database), so on a server with one database per tenant they leak other tenants'
      // activity, and pgRDF's hardening revokes them from tenant roles. Withheld is the
      // correct answer for a tenant, never a reason to fail status.
      let stats;
      try { stats = await q(`select pgrdf.stats();`); }
      catch (e) {
        if (e?.code !== '42501') throw e;
        stats = { not_granted: true, reading: 'pgrdf.stats() not granted — instance-wide metadata, correctly withheld from a tenant role' };
      }
      const lcs = await lastCall();
      const b = await benchCheck();
      const tg = await tempGuard();
      const tempUnguarded = String(tg?.temp_file_limit) === '-1';
      let create;
      try {
        const engine = { create: stable.names.has('can_create_graphs'), drop: stable.names.has('can_drop_graphs') };
        const c = await createCap(engine);
        create = engine.create ? { can: c?.create === true ? 'yes' : 'no', by: 'the engine\'s own predicate can_create_graphs()',
                                   ...(engine.drop ? { can_drop: c?.drop === true ? 'yes' : 'no' } : {}) }
          : !c ? { can: 'unknown', by: 'quad storage not found by name — RESIDUAL-3 has nothing to read' }
          : c.is_owner ? { can: 'yes', by: `owns the quad storage (owner ${c.owner})` }
          : { can: 'no', by: `not the owner of the quad storage (owner ${c.owner}) — add_graph will refuse 42501; writes into EXISTING graphs are unaffected`,
              note: 'the engine states no capability predicate yet — a grant it does not state would not show here' };
      } catch (e) { create = { can: 'unknown', by: `capability read failed: ${String(e?.message || e).split('\n')[0]}` }; }
      return { ...eng, server: PKG.version, door: DOOR, posture: POSTURE,
               bench: { ...b, reading: b.verdict === 'confirmed' ? "authenticated as this bench's own role — the credential is the assertion"
                 : b.verdict === 'MISMATCH' ? "NOT THIS BENCH'S ROLE — every verb refuses"
                 : 'this registration names no instance (PGRDF_INSTANCE unset) — nothing to assert' },
               guard: { evaluated: true, live_siblings: [], verdict: 'one database per server process: this door cannot face two' },
               stable_surface: { rows: stable.rows, names: stable.names.size, unit: '(proname, identity_args) — overloads are distinct rows (PL-1)' },
               guards: {
                 budget: { read_s: BUDGET_S.read, long_s: BUDGET_S.long, arg: 'timeout_s (0 = no budget of ours)',
                           enforced_by: 'the database — SET LOCAL statement_timeout on every statement of a call',
                           session_statement_timeout_s: (S.roleTimeoutMs || 0) / 1000,
                           ...(S.roleTimeoutMs > 0 ? { note: `the session default (${S.roleTimeoutMs / 1000} s, role/database/server) caps the DEFAULT budgets per statement; an explicit timeout_s overrides it` } : {}) },
                 temp: { temp_file_limit: tg?.temp_file_limit, source: tg?.source,
                         verdict: tempUnguarded ? 'UNGUARDED' : 'guarded',
                         ...(tempUnguarded ? { cure: 'a runaway can fill the disk: ALTER ROLE <this role> SET temp_file_limit = \'<size>\' (superuser — SUSET), then reconnect' } : {}) },
                 dead_client_check: S.connCheck || 'unavailable (PG < 14) — the budget still bounds every statement',
                 cancel: 'out of band: a caller that cancels or goes away signals the running backend',
               },
               can_create_graphs: create,
               stats, last_call_stats: lcs };
    },
  },

  pgrdf_graphs: {
    desc: 'All graphs from the engine\'s graph_inventory(): asserted/inferred, engine lock state + reason, materialization freshness (current/stale/never/unknown — the engine\'s fact, recorded at materialize time), plus this server\'s lifecycle state. Orphan partitions from orphan_partitions() — storage invisible to SPARQL.',
    args: {},
    run: async () => ({ graphs: await graphRows(), orphan_partitions: await orphans() }),
  },

  pgrdf_profile: {
    desc: 'Census of one graph through the supported surface: cardinality (SPARQL COUNT DISTINCT), term-position integrity (engine graph_integrity()), predicate and rdf:type histograms (SPARQL GROUP BY over the WHOLE graph, then windowed here: top/offset page through ranks, namespace keeps only IRIs with that prefix — counts are exact, ties order by IRI, and every window states its true totals).',
    args: { iri: 'graph IRI (required)', top: 'rows per histogram (default 25, max 1000)', offset: 'skip this many ranks first (default 0) — ranks 26–50 = offset 25',
            namespace: 'keep only predicates/classes whose IRI starts with this (e.g. http://www.w3.org/2000/01/rdf-schema#); ranks are within the filtered set' },
    req: ['iri'],
    run: async ({ iri, top, offset, namespace }) => {
      const n = top === undefined || top === '' ? 25 : Number(top);
      const off = offset === undefined || offset === '' ? 0 : Number(offset);
      if (!Number.isInteger(n) || n < 1 || n > 1000) throw new PolicyRefusal(`top must be an integer 1–1000, got '${top}'`, 'invalid argument');
      if (!Number.isInteger(off) || off < 0) throw new PolicyRefusal(`offset must be an integer ≥ 0, got '${offset}'`, 'invalid argument');
      const gid = await gidOf(iri);
      const card = (await sparqlRows(
        `SELECT (COUNT(*) AS ?quads) (COUNT(DISTINCT ?s) AS ?subjects) (COUNT(DISTINCT ?p) AS ?predicates) (COUNT(DISTINCT ?o) AS ?objects) WHERE { GRAPH <${iri}> { ?s ?p ?o } }`,
        { cap: 1 }))[0] || {};
      const g = await inventoryFor(iri);
      const integ = await integrityOf(gid);
      // Whole histograms (one row per DISTINCT predicate/class — small), windowed
      // here. Filtering client-side is deliberate: the engine may DROP a FILTER it
      // cannot translate (filter_clauses_dropped), which would silently widen a
      // namespace view into the whole graph.
      const HCAP = 100000;
      const preds = await sparqlRows(
        `SELECT ?p (COUNT(*) AS ?n) WHERE { GRAPH <${iri}> { ?s ?p ?o } } GROUP BY ?p`, { cap: HCAP });
      const types = await sparqlRows(
        `SELECT ?c (COUNT(*) AS ?n) WHERE { GRAPH <${iri}> { ?s <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> ?c } } GROUP BY ?c`, { cap: HCAP });
      const win = (rows, key, label) => {
        const all = rows.map((r) => ({ [label]: r[key], n: Number(r.n) }))
          .sort((a, b) => b.n - a.n || (a[label] < b[label] ? -1 : a[label] > b[label] ? 1 : 0));
        const kept = namespace ? all.filter((r) => String(r[label]).startsWith(namespace)) : all;
        const page = kept.slice(off, off + n);
        return { page, distinct: all.length, matched: kept.length, capped: rows.length >= HCAP,
                 window: { offset: off, top: n, shown: page.length, of: kept.length, ...(namespace ? { namespace } : {}),
                           ranks: page.length ? `${off + 1}–${off + page.length}` : 'none' } };
      };
      const P = win(preds, 'p', 'predicate'), T = win(types, 'c', 'class');
      const predTotal = Number(card.predicates || 0);
      const note = (h, what) => h.capped ? `histogram itself capped at ${HCAP} distinct ${what} — the totals are lower bounds`
        : h.page.length < h.matched ? `ranks ${h.window.ranks} of ${h.matched}${namespace ? ` matching ${namespace}` : ''} (${h.distinct} distinct in the graph) — page with offset`
        : null;
      return { iri, graph_id: gid,
        cardinality: { quads: Number(card.quads || 0), asserted: Number(g?.asserted ?? 0), inferred: Number(g?.inferred ?? 0),
                       subjects: Number(card.subjects || 0), predicates: predTotal, objects: Number(card.objects || 0) },
        integrity: integ,
        predicates: P.page, predicates_window: P.window,
        predicates_truncated: P.page.length < P.matched || P.capped,
        ...(note(P, 'predicates') ? { predicates_note: note(P, 'predicates') } : {}),
        types: T.page, types_window: T.window, types_distinct: T.distinct,
        types_truncated: T.page.length < T.matched || T.capped,
        ...(note(T, 'classes') ? { types_note: note(T, 'classes') } : {}) };
    },
  },

  pgrdf_shapes: {
    desc: 'SHACL surface of a shapes graph via SPARQL: NodeShapes, targets, property-shape counts; flags untargeted shapes (they judge nothing). sh:in enumerations come from the ONE licensed private reach (RESIDUAL-1) — rdf list traversal refuses through SPARQL on this engine.',
    args: { iri: 'shapes graph IRI (required)' },
    req: ['iri'],
    run: async ({ iri }) => {
      await gidOf(iri);
      const SH = 'http://www.w3.org/ns/shacl#';
      const shapes = (await sparqlRows(`SELECT ?s WHERE { GRAPH <${iri}> { ?s <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${SH}NodeShape> } }`, { cap: 500 })).map((r) => r.s);
      const tc = await sparqlRows(`SELECT ?s ?o WHERE { GRAPH <${iri}> { ?s <${SH}targetClass> ?o } }`, { cap: 1000 });
      const targeted = new Set(tc.map((r) => r.s));
      for (const p of ['targetNode', 'targetSubjectsOf', 'targetObjectsOf'])
        for (const r of await sparqlRows(`SELECT ?s WHERE { GRAPH <${iri}> { ?s <${SH}${p}> ?o } }`, { cap: 1000 })) targeted.add(r.s);
      const props = await sparqlRows(`SELECT ?s (COUNT(*) AS ?n) WHERE { GRAPH <${iri}> { ?s <${SH}property> ?ps } } GROUP BY ?s`, { cap: 500 });
      const propBy = Object.fromEntries(props.map((r) => [r.s, Number(r.n)]));
      const tcBy = {};
      for (const r of tc) tcBy[r.s] = tcBy[r.s] || r.o;
      const lists = await shInLists(iri);                    // RESIDUAL-1
      const iriMembers = lists.reduce((n, l) => n + Number(l.iri_members || 0), 0);
      return { iri,
        node_shapes: shapes.sort().map((s) => ({ shape: s, target_class: tcBy[s] || null,
          targeted: targeted.has(s), property_shapes: propBy[s] || 0 })),
        untargeted: shapes.filter((s) => !targeted.has(s)).length,
        sh_in_lists: lists.length, sh_in_iri_members_total: iriMembers,
        pgrdf_102_risk: iriMembers > 0 };
    },
  },

  pgrdf_graph_create: {
    desc: 'Create a graph by IRI (idempotent; creates the backing partition). The synthetic-id form of add_graph is internal per the engine surface and deliberately not exposed.',
    args: { iri: 'graph IRI (required)' },
    req: ['iri'],
    run: async ({ iri }) => {
      const id = await addGraph(iri);
      const l = await ledgerGet(iri) || await ledgerSet(iri, 'ingested');
      return { graph_id: id, iri, state: l.state };
    },
  },

  pgrdf_import: {
    desc: "Import RDF into a graph. Sources: 'content' (string), 'file' (local path, read by THIS process), or 'url' (https, fetched by THIS process) — the database never fetches and its host filesystem is never read (I4). expect_sha256 = content-addressed admission over the source's exact BYTES (equals `sha256sum` of a file): refuses anything not hashing to the signed-off digest. format=ntriples routes to the N-Quads parser (N-Triples is a subset). The source travels as ONE statement — it does not stream; size and elapsed time are reported. replace=true clears first. Locked graphs refuse typed (55P03) from the engine. Lands 'ingested' — materialize next.",
    args: { iri: 'destination graph IRI (required)', content: 'RDF text', file: 'local file path', url: 'https URL to fetch', expect_sha256: 'refuse unless the source bytes hash to exactly this', format: 'turtle|ntriples|nquads|trig (default turtle)', base_iri: 'base IRI for turtle', strict: 'default true', replace: 'clear graph first (default false)' },
    req: ['iri'],
    run: async (a) => {
      // The digest is taken over BYTES, never over a decoded string, so expect_sha256
      // means what the producer's sha256sum means. And the decode is STRICT: a lenient
      // one substitutes U+FFFD for invalid UTF-8, which would admit bytes X and import
      // content Y. Valid UTF-8 round-trips exactly (BOM kept), so what was admitted is
      // byte-for-byte what the engine receives.
      let content = a.content, bytes = null;
      if (!content && a.file) bytes = readFileSync(a.file);
      if (!content && !bytes && a.url) {
        const r = await fetch(a.url, { signal: AbortSignal.timeout(15000) });
        if (!r.ok) throw new PolicyRefusal(`fetch ${a.url} → HTTP ${r.status} — nothing was imported`, 'source unreachable');
        bytes = Buffer.from(await r.arrayBuffer());
      }
      if (!content && !bytes?.length) throw new PolicyRefusal('pgrdf_import needs one of: content, file, url', 'missing source');
      const source_digest = shaHex(bytes || content);
      if (a.expect_sha256 && source_digest !== String(a.expect_sha256).toLowerCase().trim())
        throw new PolicyRefusal(`content digest mismatch — nothing was imported.\n  expected ${a.expect_sha256}\n  actual   ${source_digest}`,
          'content-addressed admission', 'the source is not the signed-off artifact');
      if (bytes) {
        try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
        catch (e) {
          // A source past one JS string threw this, and the bare catch misreported it as
          // invalid UTF-8 (found 2026-11-21 while fixing large backups).
          if (e?.code === 'ERR_STRING_TOO_LONG')
            throw new PolicyRefusal(`source is ${num(bytes.length)} bytes — more than one import can carry. An import is one statement built from one string (at most ${num(0x1fffffe8)} characters). Nothing was imported.`,
              'source size', 'split the source at line boundaries (N-Triples and N-Quads are line-based) and import the parts into the same graph');
          throw new PolicyRefusal(`source is not valid UTF-8 — nothing was imported. Decoding it would substitute U+FFFD, and the graph would no longer be the bytes that were admitted (sha256 ${source_digest}).`,
            'invalid UTF-8', 'fix the source encoding at the producer — the database stores UTF-8 text only');
        }
      }
      // N1: refuse U+0000 before anything is written. pgRDF ≤0.6.40 would store it raw, and
      // every later read of the term fails 22P05. This also stops a restore from copying the
      // damage out of a backup taken before 0.3.5. Checked before addGraph, so a refused
      // import leaves no empty graph behind.
      const nulAt = findNul(content);
      if (nulAt)
        throw new PolicyRefusal(`source holds ${nulAt.kind} at line ${nulAt.line} — nothing was imported. PostgreSQL text cannot hold U+0000: pgRDF stores it raw on some routes and every later read of that term fails 22P05 (pgRDF N1).`,
          'U+0000 term (pgRDF N1)', 'correct the source (drop or replace the U+0000 literal), then import again');
      const fmt = a.format || 'turtle';
      if (!['turtle', 'ntriples', 'nquads', 'trig'].includes(fmt)) throw new PolicyRefusal(`unknown format '${fmt}'`, 'invalid argument', 'turtle | ntriples | nquads | trig');
      const strict = a.strict !== false && a.strict !== 'false';
      const gid = await addGraph(a.iri);
      if (a.replace === true || a.replace === 'true') await clearGraph(a.iri);
      const t0 = Date.now();
      const report = await parseContent(fmt === 'ntriples' ? 'nquads' : fmt, content, gid, a.base_iri, strict);
      const elapsed_ms = Date.now() - t0;
      const l = await ledgerSet(a.iri, 'ingested', { source_digest });
      return { report, source_digest, source_bytes: bytes ? bytes.length : Buffer.byteLength(content), format: fmt,
               parser: fmt === 'turtle' ? 'parse_turtle_verbose' : fmt === 'trig' ? 'parse_trig' : 'parse_nquads',
               elapsed_ms, state: l.state, next: 'pgrdf_materialize' };
    },
  },

  pgrdf_export: {
    desc: 'Export a graph as canonical N-Triples via the engine\'s export_graph() — byte-sorted, ASSERTED ONLY by construction (inferred rows never export; they re-derive). Returns the engine\'s method-labelled digests alongside, and verifies the bytes against the manifest\'s bytes digest.',
    args: { iri: 'graph IRI (required)', include_inferred: 'RETIRED — the engine exports asserted-only; inferred re-derive via materialize', max_quads: 'refuse above this (default 100000)' },
    req: ['iri'],
    run: async ({ iri, max_quads }) => {
      const gid = await gidOf(iri);
      const g = await inventoryFor(iri);
      const cap = Number(max_quads || 100000);
      if (Number(g?.asserted ?? 0) > cap)
        throw new PolicyRefusal(`${g.asserted} asserted quads exceeds max_quads=${cap}`, 'size cap',
          `raise max_quads deliberately, or pgrdf_backup action=run iri=${iri} for a verified file on disk (any size)`);
      // Streamed (0.3.6), with a ceiling: an inline reply is one JSON string in one MCP
      // message. Past INLINE_MAX_BYTES it is refused, never attempted. The old single
      // value killed the process past 512 MiB.
      const chunks = [];
      let lines = 0, bytes = 0;
      const nul = [];
      const man = await streamExport(gid, (batch) => {
        let chunk = '';
        for (const l of batch) { lines++; if (l.includes('\u0000')) nul.push(lines); chunk += l + '\n'; }
        bytes += Buffer.byteLength(chunk);
        if (bytes > INLINE_MAX_BYTES)
          throw new PolicyRefusal(`<${iri}> passed ${num(INLINE_MAX_BYTES)} bytes by line ${num(lines)} — too large to return inline. Nothing was returned.`,
            'inline size', `pgrdf_backup action=run iri=${iri} — streams the graph to a verified file in the cache, any size`);
        chunks.push(chunk);
      });
      const nt = chunks.join('');
      const localSha = shaHex(nt);
      return { iri, graph_id: gid, format: 'ntriples', asserted: Number(g?.asserted ?? 0),
               inferred_not_exported: Number(g?.inferred ?? 0),
               lines, digests: man.digests, bytes_verified: localSha === man?.digests?.bytes?.value,
               restorable: nul.length === 0,
               ...(nul.length ? { nul_lines: nul, WARNING_NUL: NUL_WARNING(nul.length) } : {}),
               ntriples: nt };
    },
  },

  pgrdf_carve: {
    desc: "Carve a subgraph: predicate form (predicated copy) or seeds+max_hops form (neighbourhood). Destination must exist; a locked destination refuses typed from the engine. Lands 'ingested'.",
    args: { src: 'source graph IRI (required)', dst: 'destination graph IRI (required)', predicate: 'predicate IRI (form 1)', seeds: 'comma-separated seed IRIs (form 2)', max_hops: 'hops for form 2 (default 2)', replace: 'clear destination first (default false)' },
    req: ['src', 'dst'],
    run: async (a) => {
      const srcGid = await gidOf(a.src), dstGid = await gidOf(a.dst);
      if (a.replace === true || a.replace === 'true') await clearGraph(a.dst);
      let n;
      if (a.predicate) {
        n = await q(`select to_json(pgrdf.carve_graph(:'s'::bigint, :'p', :'d'::bigint));`, { s: srcGid, p: a.predicate, d: dstGid });
      } else if (a.seeds) {
        const seeds = String(a.seeds).split(',').map((s) => s.trim()).filter(Boolean);
        n = await q(`select to_json(pgrdf.carve_graph(:'s'::bigint, string_to_array(:'seeds', chr(31)), :'d'::bigint, :'h'::int));`,
          { s: srcGid, seeds: seeds.join('\x1f'), d: dstGid, h: a.max_hops || 2 });
      } else throw new PolicyRefusal('pgrdf_carve needs predicate or seeds', 'missing argument');
      const l = await ledgerSet(a.dst, 'ingested');
      return { carved: n, src: a.src, dst: a.dst, state: l.state, next: 'pgrdf_materialize' };
    },
  },

  pgrdf_graph_op: {
    desc: "Whole-graph ops: copy (replace-first by default — copy_graph APPENDS and carries inferred rows), move (destination must be EMPTY — 55000), clear, drop (2BP01 over inferred without cascade), unlock (the engine's unlock_graph, reason required — the cure the lock refusal names). Locked graphs refuse every write typed (55P03).",
    args: { op: 'copy|move|clear|drop|unlock (required)', iri: 'target graph IRI (clear/drop/unlock)', src: 'source IRI (copy/move)', dst: 'destination IRI (copy/move)', append: 'copy only: skip the clear-first (default false)', cascade: 'drop only (default false)', reason: 'unlock only (required there)' },
    req: ['op'],
    run: async (a) => {
      switch (a.op) {
        case 'copy': {
          if (!(a.append === true || a.append === 'true')) await clearGraph(a.dst);
          const n = await q(`select to_json(pgrdf.copy_graph(:'s'::text, :'d'::text));`, { s: a.src, d: a.dst });
          const l = await ledgerSet(a.dst, 'ingested');
          return { copied: n, note: 'copy carries inferred triples; destination dirtied — re-materialize', state: l.state };
        }
        case 'move': {
          const n = await q(`select to_json(pgrdf.move_graph(:'s'::text, :'d'::text));`, { s: a.src, d: a.dst });
          await ledgerSet(a.dst, 'ingested');
          await ledgerDrop(a.src);
          return { moved: n };
        }
        case 'clear': {
          const n = await clearGraph(a.iri);
          await ledgerSet(a.iri, 'ingested');
          return { cleared: n };
        }
        case 'drop': {
          const n = await q(`select to_json(pgrdf.drop_graph(:'iri'::text, ${a.cascade === true || a.cascade === 'true' ? 'true' : 'false'}));`, { iri: a.iri });
          await ledgerDrop(a.iri);
          return { dropped: n };
        }
        case 'unlock': {
          if (!a.reason) throw new PolicyRefusal('unlock requires a reason — it is recorded by the engine', 'missing argument');
          const gid = await gidOf(a.iri);
          await unlockGraph(gid, a.reason);                  // 55000 typed if not locked
          await ledgerSet(a.iri, 'ingested', { lock_reason: `unlocked: ${a.reason}` });
          return { unlocked: a.iri, reason: a.reason, state: 'ingested' };
        }
        default: throw new PolicyRefusal(`unknown op '${a.op}'`, 'invalid argument', 'copy | move | clear | drop | unlock');
      }
    },
  },

  pgrdf_query: {
    desc: "Read-only SPARQL: SELECT/ASK (form 'select'), CONSTRUCT, DESCRIBE. Rejects UPDATE strings — use pgrdf_update. Completeness is PER-CALL via the engine's last_call_stats() (session-local, race-free) plus any truncation WARNING captured off the wire. complete=true turns truncation into a typed 54000 refusal. No GRAPH clause = union of ALL graphs.",
    args: { query: 'SPARQL text (required)', form: 'select|construct|describe (default select)', complete: 'refuse on path truncation (default false)', limit_rows: 'cap returned rows (default 500)' },
    req: ['query'],
    run: async (a) => {
      const parsed = await parseQ(a.query);
      if (parsed?.form === 'UPDATE') throw new PolicyRefusal('this is an UPDATE — use pgrdf_update (it tracks lifecycle state)', 'wrong verb');
      const fn = { select: 'sparql', construct: 'construct', describe: 'describe' }[a.form || 'select'];
      if (!fn) throw new PolicyRefusal(`unknown form '${a.form}'`, 'invalid argument', 'select | construct | describe');
      takeNotices();
      const cap = Number(a.limit_rows || 500);
      const rows = await sparqlRows(a.query, { fn, cap, failClosed: a.complete === true || a.complete === 'true' });
      if (!Array.isArray(rows)) throw new PolicyRefusal(`result is ${typeof rows}, not a row array — refusing to report a count over it`, 'shape check');
      const lcs = await lastCall();
      const notices = takeNotices();
      const trunc = Number(lcs?.path_depth_truncations ?? 0);
      return { rows, row_count: rows.length, capped: rows.length === cap,
               last_call_stats: lcs,
               ...(notices.length ? { notices: notices.map((n) => n.message) } : {}),
               ...(trunc > 0 ? { WARNING: `path truncation ×${trunc} in THIS call — the answer is silently short; re-run with complete=true to refuse partials` } : {}) };
    },
  },

  pgrdf_update: {
    desc: "SPARQL UPDATE via the engine's sparql(): INSERT DATA / DELETE WHERE / DELETE-INSERT-WHERE / INSERT-WHERE. The engine's lock fence covers UPDATE since 0.6.34 (55P03, typed) — no client-side pre-check. Every graph touched drops to 'ingested' — re-materialize before validating.",
    args: { update: 'SPARQL UPDATE text (required)' },
    req: ['update'],
    run: async (a) => {
      const parsed = await parseQ(a.update);
      if (parsed?.form !== 'UPDATE') throw new PolicyRefusal(`not an UPDATE (parsed form: ${parsed?.form}) — use pgrdf_query`, 'wrong verb');
      const r = await sparqlUpdate(a.update);
      const report = r[0]?._update || r[0] || r;
      const touched = report?.graphs_touched || [];
      for (const g of touched) await ledgerSet(g, 'ingested');
      return { report, dirtied: touched, next: 'pgrdf_materialize' };
    },
  },

  pgrdf_explain: {
    desc: "Dry-run: sparql_parse (algebra) and sparql_sql (the SQL it would execute). CAVEAT, measured 2026-08-27: the dry-run has a blind spot — rdf:rest*/rdf:first parsed as runnable ([] unsupported_algebra) yet REFUSES at execution ('blank-node object in query not supported'). A clean parse is evidence, not proof; the executed refusal is typed and is the truth.",
    args: { query: 'SPARQL text (required)' },
    req: ['query'],
    run: async ({ query }) => {
      const parse = await parseQ(query);
      let sql = null;
      try { sql = await sqlQ(query); } catch (e) { sql = `unavailable: ${String(e?.message || e).split('\n')[0]}`; }
      return { parse, sql, caveat: 'a clean dry-run is evidence, not proof — execution refusals are typed and final' };
    },
  },

  pgrdf_derive: {
    desc: "Derive-and-store: run a CONSTRUCT, write its rows into a destination graph. Uses put_construct_rows — classed internal, licensed by stable construct()'s own note ('the round-trip partner') — RESIDUAL-2, promotion ask filed. Destination is explicit and lands 'ingested'.",
    args: { construct: 'CONSTRUCT query (required)', dst: 'destination graph IRI (required)', replace: 'clear destination first (default false)' },
    req: ['construct', 'dst'],
    run: async (a) => {
      const dstGid = await gidOf(a.dst);
      if (a.replace === true || a.replace === 'true') await clearGraph(a.dst);
      const n = await deriveInto(a.construct, dstGid);       // RESIDUAL-2
      const l = await ledgerSet(a.dst, 'ingested');
      return { written: n, dst: a.dst, state: l.state, next: 'pgrdf_materialize' };
    },
  },

  pgrdf_materialize: {
    desc: "Forward-chaining entailment into the same graph (profile 'owl-rl' default, or 'rdfs'; unknown profile refuses 22023). The engine records materialization freshness at this moment — the fact pgrdf_validate gates on. Locked graphs refuse typed. Advances lifecycle to 'materialized'.",
    args: { iri: 'graph IRI (required)', profile: "owl-rl (default) | rdfs" },
    req: ['iri'],
    run: async ({ iri, profile }) => {
      const gid = await gidOf(iri);
      const report = await materializeG(gid, profile || 'owl-rl');
      const l = await ledgerSet(iri, 'materialized');
      return { report, state: l.state, next: 'pgrdf_validate' };
    },
  },

  pgrdf_validate: {
    desc: "SHACL validation, mode 'pgrdf' + strict. Gated on the ENGINE's materialization freshness ('current' — E4's fact, not a client ledger) plus lifecycle order. Computes the focus-node count via one cross-graph SPARQL query: verdict 'conforms' | 'violations' | 'VACUOUS' — vacuous (zero focus nodes) is NOT a pass. The engine's report payload is frozen and passed through verbatim.",
    args: { data: 'data graph IRI (required)', shapes: 'shapes graph IRI (required)' },
    req: ['data', 'shapes'],
    run: async ({ data, shapes }) => {
      await guardOrder(data, ['materialized', 'validated'], 'validate');
      await guardFresh(data, 'validate');
      const dataGid = await gidOf(data), shapesGid = await gidOf(shapes);
      const report = await validateG(dataGid, shapesGid, 'pgrdf', true);
      const SH = 'http://www.w3.org/ns/shacl#';
      const focusRow = (await sparqlRows(
        `SELECT (COUNT(DISTINCT ?s) AS ?focus) WHERE { GRAPH <${data}> { ?s <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> ?c } GRAPH <${shapes}> { ?ns <${SH}targetClass> ?c } }`, { cap: 1 }))[0] || {};
      const tcRow = (await sparqlRows(`SELECT (COUNT(DISTINCT ?c) AS ?n) WHERE { GRAPH <${shapes}> { ?ns <${SH}targetClass> ?c } }`, { cap: 1 }))[0] || {};
      let otherTargets = 0;
      for (const p of ['targetNode', 'targetSubjectsOf', 'targetObjectsOf']) {
        const r = (await sparqlRows(`SELECT (COUNT(*) AS ?n) WHERE { GRAPH <${shapes}> { ?a <${SH}${p}> ?x } }`, { cap: 1 }))[0];
        otherTargets += Number(r?.n || 0);
      }
      const focus = Number(focusRow.focus || 0);
      const conforms = report?.conforms === true || report?.conforms === 'true';
      const vacuous = conforms && focus === 0 && otherTargets === 0;
      const verdict = vacuous ? 'VACUOUS' : conforms ? 'conforms' : 'violations';
      if (verdict === 'conforms')
        await ledgerSet(data, 'validated', { validation: { shapes, verdict, focus, at: new Date().toISOString() } });
      return { verdict, focus_node_count: focus, target_classes: Number(tcRow.n || 0), other_target_kinds: otherTargets,
               report,
               ...(vacuous ? { WARNING: 'conforms:true with ZERO focus nodes — nothing was checked. Not advanced to validated.' } : {}),
               ...(verdict === 'conforms' ? { next: 'pgrdf_checkpoint' } : {}) };
    },
  },

  pgrdf_checkpoint: {
    desc: "Freeze a validated graph: the ENGINE's graph_manifest (three method-labelled digests, counts, engine identity, not_carried) becomes the record, then the ENGINE's lock_graph write-fences it — every write path refuses 55P03, the refusal names the cure. This record is what a pgCK seal references; this server never seals.",
    args: { iri: 'graph IRI (required)' },
    req: ['iri'],
    run: async ({ iri }) => {
      const l = await guardOrder(iri, ['validated'], 'checkpoint');
      await guardFresh(iri, 'checkpoint');
      const gid = await gidOf(iri);
      const man = await manifestOf(gid);
      await lockGraph(gid, 'checkpoint');
      await ledgerSet(iri, 'locked', { content_digest: man?.digests?.bytes?.value, lock_reason: 'checkpoint', validation: l.validation });
      return { checkpoint: { iri, graph_id: gid, manifest: man, validation: l.validation, at: new Date().toISOString() },
               locked: true, note: 'engine lock in force (55P03 on every write path); seal is pgCK business — hand the manifest across the seam' };
    },
  },

  pgrdf_admit: {
    desc: "ONE CALL, ONE SOURCE: local .ttl (file) or https URL — fetch/read → optional sha256 admission → import (replace, strict) → materialize → validate → checkpoint. Stops at the first refusal with that stage's evidence. Default shapes: urn:ckp:core/v3.11 (load it first via pgrdf_modules). checkpoint=false stops after a conforming validation without locking.",
    args: { file: 'local .ttl path (this or url)', url: 'https URL to fetch (this or file)', expect_sha256: 'content-addressed admission', iri: 'graph IRI (default urn:src:<repo>:<file> or urn:src:<host>:<path>)', shapes: "shapes graph IRI (default 'urn:ckp:core/v3.11')", checkpoint: 'lock on conforms (default true)' },
    req: [],
    run: async (a) => {
      if (!a.file && !a.url) throw new PolicyRefusal('pgrdf_admit needs file or url', 'missing source');
      const shapes = a.shapes || 'urn:ckp:core/v3.11';
      const iri = a.iri || (a.file
        ? `urn:src:${repoLabel(dirname(a.file))}:${basename(a.file)}`
        : (() => { const u = new URL(a.url); return `urn:src:${u.hostname}:${u.pathname}`; })());
      const stages = {};
      await TOOLS.pgrdf_graph_create.run({ iri });
      stages.import = await TOOLS.pgrdf_import.run({ iri, file: a.file, url: a.url, expect_sha256: a.expect_sha256, replace: true });
      stages.materialize = (({ report }) => report)(await TOOLS.pgrdf_materialize.run({ iri }));
      const v = await TOOLS.pgrdf_validate.run({ data: iri, shapes });
      stages.validate = { verdict: v.verdict, focus_node_count: v.focus_node_count,
                          ...(v.WARNING ? { WARNING: v.WARNING } : {}),
                          ...(v.verdict === 'violations' ? { violations: v.report?.results } : {}) };
      if (v.verdict !== 'conforms')
        return { admitted: false, iri, shapes, stages, stopped_at: 'validate',
                 reason: v.verdict === 'VACUOUS'
                   ? 'conforms:true but ZERO focus nodes — the shapes never saw this data; nothing to admit'
                   : 'violations — fix the data (each result names the missing path) and re-admit' };
      if (a.checkpoint === false || a.checkpoint === 'false')
        return { admitted: true, locked: false, iri, shapes, stages };
      const cp = await TOOLS.pgrdf_checkpoint.run({ iri });
      return { admitted: true, locked: true, iri, shapes, stages, checkpoint: cp.checkpoint };
    },
  },

  pgrdf_modules: {
    desc: "Index of CKP ontology modules from the local CK-org publishing folder (PGRDF_CKORG) or remote fallback. THREE DIGEST PLANES, never interchanged (I23): file plane = source sha256 (change detection; a sidecar match is a transport check, its ABSENCE is a state, not a fault); copy plane = the loaded bytes (moves on reload); LAW plane = the engine's structural_digest (fleet fd1 — survives reload, comparable fleet-wide). load=true imports+materializes missing/stale modules and reports their law digests.",
    args: { version: "ontology version dir (default 'v3.11')", load: 'import + materialize missing/stale modules (default false — report only)' },
    run: async (a) => {
      const ver = a.version || 'v3.11';
      const localRoot = ENV.PGRDF_CKORG ? join(ENV.PGRDF_CKORG, ver) : null;
      const KNOWN = ['core.ttl', 'modules/wave.ttl', 'modules/lexicon.ttl'];
      const entries = [];
      let source = 'remote';
      if (localRoot) {
        try {
          statSync(localRoot);
          source = 'local';
          const rels = [];
          for (const e of readdirSync(localRoot)) if (e.endsWith('.ttl')) rels.push(e);
          try { for (const e of readdirSync(join(localRoot, 'modules'))) if (e.endsWith('.ttl')) rels.push(`modules/${e}`); } catch {}
          for (const rel of rels.sort()) {
            const p = join(localRoot, rel);
            const content = readFileSync(p, 'utf8');
            const sidecars = readdirSync(dirname(p))
              .filter((f) => f.startsWith(basename(rel.split('/').pop())) && f.endsWith('.sha256'))
              .map((f) => { try { return { tag: f, sha: readFileSync(join(dirname(p), f), 'utf8').trim().split(/\s+/)[0] }; } catch { return null; } })
              .filter(Boolean);
            entries.push({ rel, content, sidecars });
          }
        } catch { source = 'remote'; }
      }
      if (source === 'remote') {
        for (const rel of KNOWN) {
          try {
            const r = await fetch(`https://conceptkernel.org/ontology/${ver}/${rel}`, { signal: AbortSignal.timeout(8000) });
            if (r.ok) entries.push({ rel, content: await r.text(), sidecars: [] });
            else entries.push({ rel, error: `HTTP ${r.status}` });
          } catch (e) { entries.push({ rel, error: String(e?.message || e) }); }
        }
      }
      const modules = [], actions = [];
      for (const e of entries) {
        const name = e.rel === 'core.ttl' ? 'core' : basename(e.rel, '.ttl');
        const graph_iri = name === 'core' ? `urn:ckp:core/${ver}` : `urn:ckp:module/${name}/${ver}`;
        if (e.error) { modules.push({ name, rel: e.rel, graph_iri, error: e.error }); continue; }
        const digest = shaHex(e.content);
        const l = await ledgerGet(graph_iri);
        const current = l?.source_digest === digest;
        const m = { name, rel: e.rel, graph_iri,
          file_digest: digest.slice(0, 12),
          sidecar_match: e.sidecars.length ? e.sidecars.some((s) => s.sha === digest) : null,
          sidecar_note: e.sidecars.length ? 'file-plane transport check only — never law' : 'no sidecar — a state, not a fault',
          loaded: !!l, state: l?.state || 'not-loaded', current };
        modules.push(m);
        const wantLoad = (a.load === true || a.load === 'true') && !current;
        if (wantLoad) {
          if (l?.state === 'locked') { actions.push({ graph_iri, skipped: 'locked' }); continue; }
          try {
            const gid = await addGraph(graph_iri);
            await clearGraph(graph_iri);
            await parseContent('turtle', e.content, gid, null, true);
            await ledgerSet(graph_iri, 'ingested', { source_digest: digest });
            await materializeG(gid, 'owl-rl');
            await ledgerSet(graph_iri, 'materialized', { source_digest: digest });
            m.state = 'materialized'; m.current = true;
            actions.push({ graph_iri, action: l ? 'reloaded' : 'loaded', file_digest: digest.slice(0, 12) });
          } catch (err) { actions.push({ graph_iri, error: String(err?.message || err).split('\n')[0] }); }
        }
        if (m.loaded || m.current) {
          try {
            const gid = await gidOf(graph_iri, { must: false });
            if (gid !== null) {
              const d = await digestsOf(gid);
              m.law_digest = { value: d.structural, method: 'pgrdf-fd1-sha256', note: 'survives reload; compare against published pins, cited by digest' };
            }
          } catch { /* law digest is additive — its absence is reported by omission */ }
        }
      }
      return { version: ver, source,
               ...(source === 'local' ? {} : { note: 'local CK-org folder not configured/found (PGRDF_CKORG) — using remote' }),
               planes: 'file (source sha) · copy (loaded bytes, moves on reload) · law (structural fd1, survives reload) — never interchanged',
               modules, ...(actions.length ? { actions } : {}),
               all_current: modules.every((m) => m.current || m.error) };
    },
  },

  pgrdf_backup: {
    desc: "Durable client-side backup of graph CONTENT via the engine's export_graph + graph_manifest. action=list (graph table with BACKUP ages) · run (export+manifest+verify per graph, smallest first) · versions (every stamp of one IRI, across every graph_id it has had — the graph may be ABSENT) · restore (import a stamp BESIDE the original into urn:bak:<space>:..., never over it, also after the original was dropped; verifies bytes on admission AND rdfc-1.0 identity after). Files: ~/.cache/pgrdf-mcp/<instance>/. tier=db and action=snapshot are RETIRED in v0.2.1 — they read private guts and CK substrate, and this bench is disposable by contract (I18/I22).",
    args: { action: 'list|run|versions|restore (default list)', iri: 'graph IRI (versions/restore; optional comma filter for run)', stamp: 'backup stamp (restore)', space: 'restore namespace segment (restore)', graph_id: 'restore: which incarnation, only when one stamp exists under two graph_ids', tier: "run: all (default) | kernel | instances | both — CK-shaped tiers kept for compatibility" },
    req: [],
    run: async (a) => {
      const action = a.action || 'list';
      if (action === 'snapshot' || a.tier === 'db')
        throw new PolicyRefusal(`'${action === 'snapshot' ? 'snapshot' : 'tier=db'}' was retired in v0.2.1 — it read private tables and CK-substrate schemas (I22), and this bench is disposable by contract (I18)`,
          'retired surface', 'use action=run for content backups; the shared-substrate forensic role belongs to a different registration');
      const bound = bindInstance();
      const rows = await graphRows();
      const now = Date.now();

      if (action === 'list') {
        const withData = rows.filter((g) => g.asserted > 0);
        const [header, ...lines] = graphTable(withData, backupAge(now));
        return {
          header,
          rows: lines,
          totals: { graphs: rows.length, with_data: withData.length,
                    covered: withData.filter(lastBackup).length,
                    uncovered_asserted: withData.filter((g) => !lastBackup(g)).reduce((n, g) => n + g.asserted, 0) },
          cache: cacheDir(), instance: bound.instance, instance_source: bound.source,
          note: 'sizes are TRIPLES, not bytes',
        };
      }

      if (action === 'versions') {
        if (!a.iri) throw new PolicyRefusal('versions needs iri', 'missing argument');
        const g = rows.find((r) => r.iri === a.iri) || null;
        const all = stampsForIri(a.iri);
        if (!g && !all.length) throw new PolicyRefusal(`no such graph and no backups of it: ${a.iri}`, 'unknown graph');
        const versions = all.slice().reverse().map((v) => ({
          stamp: v.stamp, age: ageStr(now - stampToMs(v.stamp)), graph_id: v.graph_id,
          current: g ? v.graph_id === g.graph_id : false,
          asserted: v.manifest?.content?.lines ?? null, sha256: v.manifest?.content?.sha256 ?? null,
          digest_match: v.manifest?.content?.digest_match ?? null }));
        return { iri: a.iri, graph_id: g?.graph_id ?? null, present: !!g,
                 dir: versions.length ? all[all.length - 1].dir.replace(/\/[^/]+$/, '') : (g ? graphDir(g.graph_id, g.iri) : null),
                 count: versions.length, versions,
                 ...(g ? {} : { note: 'the graph is ABSENT from the store — its backups are listed from the cache; restore lands beside it under urn:bak:<space>:…' }),
                 ...(new Set(all.map((v) => v.graph_id)).size > 1 ? { incarnations: [...new Set(all.map((v) => v.graph_id))],
                     incarnations_note: 'this IRI has had more than one graph_id (dropped and re-created, or a wiped store) — every backup of the IRI is listed; `current` marks the live one' } : {}) };
      }

      if (action === 'run') {
        const tier = a.tier || 'all';
        let targets = rows.filter((g) => g.asserted > 0);
        if (a.iri) targets = targets.filter((g) => a.iri.split(',').map((s) => s.trim()).includes(g.iri));
        else if (tier === 'kernel') targets = targets.filter((g) => /\/kernel\/ck$/.test(g.iri));
        else if (tier === 'instances') targets = targets.filter((g) => /\/instances$/.test(g.iri));
        else if (tier === 'both') targets = targets.filter((g) => /\/kernel\/ck$|\/instances$/.test(g.iri));
        else if (tier !== 'all') throw new PolicyRefusal(`unknown tier '${tier}'`, 'invalid argument', 'all | kernel | instances | both');
        targets.sort((x, y) => x.asserted - y.asserted);     // smallest first
        const started = new Date().toISOString();
        const done = [], refused = [];
        // A refusal is about ONE graph (the memory guard, a stored U+0000 term on 0.6.41,
        // a stamp already taken this minute), so the run records it and goes on to the
        // next. A fault still stops the run: the connection may be gone, and every graph
        // after it would fail the same way.
        for (const g of targets) {
          try { done.push(await backupOne(g)); }
          catch (e) {
            const env = classify(e);
            if (env.outcome !== 'refusal') throw e;
            refused.push({ iri: g.iri, graph_id: g.graph_id, asserted: g.asserted,
              ...(env.sqlstate ? { sqlstate: env.sqlstate, class: env.class } : { policy: env.policy }),
              error: env.error, ...(env.hint ? { hint: env.hint } : {}) });
          }
        }
        const runStamp = done[0]?.stamp || stampNow();
        const manifest = {
          started_at: started, finished_at: new Date().toISOString(), stamp: runStamp,
          tier, engine: await identity(), cache: cacheDir(),
          graphs: done.length, triples: done.reduce((n, d) => n + d.asserted, 0),
          bytes: done.reduce((n, d) => n + d.bytes, 0),
          roster: rows.map((g) => ({ graph_id: g.graph_id, iri: g.iri, asserted: g.asserted,
            inferred: g.inferred, state: g.state, locked: g.locked,
            backed_up: done.some((d) => d.iri === g.iri) })),
          written: done,
          refused,
          inferred_not_exported: rows.reduce((n, g) => n + g.inferred, 0),
          not_a_snapshot: 'each export is atomic; the set is not (I14)',
        };
        mkdirSync(join(cacheDir(), '_runs'), { recursive: true });
        const runFile = join(cacheDir(), '_runs', `${runStamp}.json`);
        writeFileSync(runFile, JSON.stringify(manifest, null, 2));
        return {
          ...manifest, roster: undefined, run_manifest: runFile,
          written: done.map((d) => ({ iri: d.iri, stamp: d.stamp, asserted: d.asserted,
            sha256: d.sha256, verified: d.verified, restorable: d.restorable,
            ...(d.nul_lines ? { nul_lines: d.nul_lines } : {}),
            ...(d.dropped_unserializable ? { dropped_unserializable: d.dropped_unserializable } : {}),
            ...(d.verified === false ? { VERIFY_FAILED: d.VERIFY_FAILED } : {}) })),
          verify_failures: done.filter((d) => d.verified === false).length,
          refused_count: refused.length,
          unrestorable: done.filter((d) => d.restorable === false).length,
          dropped_unserializable_total: done.reduce((n, d) => n + (d.dropped_unserializable || 0), 0),
        };
      }

      if (action === 'restore') {
        if (!a.iri || !a.stamp || !a.space) throw new PolicyRefusal('restore needs iri, stamp and space', 'missing argument');
        // By IRI, across every graph_id it has had, and with the source graph ABSENT if
        // need be — restoring after a loss is the point.
        const hits = stampsForIri(a.iri).filter((v) => v.stamp === a.stamp
          && (a.graph_id === undefined || a.graph_id === '' || String(v.graph_id) === String(a.graph_id)));
        if (!hits.length) throw new PolicyRefusal(`no backup ${a.stamp} for ${a.iri}`, 'unknown stamp', `pgrdf_backup versions iri=${a.iri} — lists every stamp of this IRI`);
        if (hits.length > 1) throw new PolicyRefusal(`stamp ${a.stamp} exists for ${a.iri} under graph_ids ${hits.map((h) => h.graph_id).join(', ')} — which one?`,
          'ambiguous stamp', `add graph_id=<one of ${hits.map((h) => h.graph_id).join(' | ')}>`);
        const dir = hits[0].dir;
        if (!hits[0].manifest) throw new PolicyRefusal(`backup ${a.stamp} for ${a.iri} has no readable manifest — refusing to restore unverified`, 'unknown stamp');
        const m = hits[0].manifest;
        const target = `urn:bak:${a.space}:${a.iri.replace(/^urn:/, '')}`;
        if (target === a.iri) throw new PolicyRefusal('restore_would_overwrite: target is the source', 'restore policy');      // I12
        if (rows.some((r) => r.iri === target)) throw new PolicyRefusal(`restore_target_exists: ${target}`, 'restore policy');
        await TOOLS.pgrdf_graph_create.run({ iri: target });
        const rep = await TOOLS.pgrdf_import.run({ iri: target, file: join(dir, 'graph.nt'),
          format: 'nquads', expect_sha256: m.content.sha256 });
        // The lawful round-trip check (E3-1): identity survives the trip, bytes need not.
        let round_trip = null;
        const recorded = m?.engine_manifest?.digests?.identity?.value;
        if (recorded) {
          const newGid = await gidOf(target);
          const d = await digestsOf(newGid);
          round_trip = { method: 'rdfc-1.0-sha256', recorded, restored: d.identity,
                         verdict: d.identity === recorded ? 'IDENTITY_PROVEN' : 'DIFFERENT — the restored graph is NOT the recorded graph' };
        }
        return { restored_from: { iri: a.iri, stamp: a.stamp, graph_id: hits[0].graph_id }, target_iri: target,
                 expect_sha256: m.content.sha256, import: rep, round_trip,
                 lifecycle: 'ingested — never locked. Re-materialize deliberately; inferred check value: ' + (m?.engine_manifest?.counts?.inferred ?? '?') };
      }
      throw new PolicyRefusal(`unknown action '${action}'`, 'invalid argument', 'list | run | versions | restore');
    },
  },

  pgrdf_fingerprint: {
    desc: "Graph identity through the ENGINE's digests, each carrying its method (I19). Single graph: the manifest's three digests. compare=<iri>: verdict IDENTICAL (equal bytes — same copy) | ISOMORPHIC (equal rdfc-1.0 — PROOF of same graph, lawful since 0.6.34) | DIFFERENT (unequal rdfc-1.0 — conclusive). The fd1 structural digest is reported as the fleet interop pin: unequal proves difference, equal is evidence only, and values are NEVER compared across methods.",
    args: { iri: 'graph IRI (required)', compare: 'second graph IRI — returns a verdict instead of one fingerprint' },
    req: ['iri'],
    run: async ({ iri, compare }) => {
      const one = async (g) => {
        const gid = await gidOf(g);
        const man = await manifestOf(gid);
        return { iri: g, graph_id: gid, counts: man.counts, digests: man.digests };
      };
      const a = await one(iri);
      if (!compare) return { ...a, note: 'three digests, three questions: bytes = this copy · identity (rdfc-1.0) = the graph, conclusive both ways · structure (fd1) = the fleet pin, DIFFERENT conclusive / SAME evidence' };
      const b = await one(compare);
      const d = (k) => [a.digests[k]?.value, b.digests[k]?.value];
      const [ab, bb] = d('bytes'); const [ai, bi] = d('identity'); const [as, bs] = d('structure');
      const verdict = ab === bb ? 'IDENTICAL' : ai === bi ? 'ISOMORPHIC' : 'DIFFERENT';
      return { verdict,
        means: verdict === 'IDENTICAL' ? 'byte-for-byte the same canonical serialization'
          : verdict === 'ISOMORPHIC' ? 'same graph, different blank-node labels — PROVEN by rdfc-1.0-sha256 (equal is proof under this method)'
          : 'these graphs genuinely differ — rdfc-1.0 digests are unequal, which is conclusive',
        fleet_pin: { method: 'pgrdf-fd1-sha256', equal: as === bs,
                     note: as === bs ? 'fd1 SAME — evidence only; the rdfc verdict above is the proof' : 'fd1 DIFFERENT — independently conclusive' },
        a, b };
    },
  },

  pgrdf_sync: {
    desc: "Ontology collection across repos: scan local roots for .ttl files, sha256 each (file plane), compare against the ledger's source digests (graphs urn:src:<root>:<relpath>), report new/changed/unchanged. import=true re-imports new+changed (replace, strict). Locked graphs are reported, never touched.",
    args: { roots: 'colon-separated local directories (required)', import: 'actually (re)import new+changed (default false — report only)', max_files: 'default 200' },
    req: ['roots'],
    run: async (a) => {
      await ensureLedger();
      const skip = new Set(['.git', 'node_modules', 'target', 'dist', '.bench-scratch']);
      const files = [];
      const walk = (dir, root) => {
        let es; try { es = readdirSync(dir); } catch { return; }
        for (const e of es) {
          if (skip.has(e)) continue;
          const p = join(dir, e);
          let st; try { st = statSync(p); } catch { continue; }
          if (st.isDirectory()) walk(p, root);
          else if (e.endsWith('.ttl')) files.push({ root, label: repoLabel(root), path: p, rel: relative(root, p) });
        }
      };
      for (const r of String(a.roots).split(':').filter(Boolean)) walk(r, r);
      if (files.length > Number(a.max_files || 200))
        throw new PolicyRefusal(`${files.length} .ttl files found, above max_files — narrow the roots`, 'size cap');
      const ledger = await q(`select coalesce(json_object_agg(graph_iri, json_build_object('digest', source_digest, 'state', state)), '{}'::json) from pgrdf_mcp.ledger;`);
      const out = { scanned: files.length, new: [], changed: [], unchanged: [], locked_skipped: [], imported: [], errors: [] };
      for (const f of files) {
        const iri = `urn:src:${f.label}:${f.rel}`;
        let content, digest;
        try { content = readFileSync(f.path, 'utf8'); digest = shaHex(content); }
        catch (e) { out.errors.push({ iri, error: e.message }); continue; }
        const known = ledger[iri];
        const bucket = !known ? 'new' : known.digest === digest ? 'unchanged' : 'changed';
        if (bucket === 'unchanged') { out.unchanged.push(iri); continue; }
        if (known?.state === 'locked') { out.locked_skipped.push({ iri, would_be: bucket }); continue; }
        out[bucket].push({ iri, file: f.rel, digest: digest.slice(0, 12) });
        if (a.import === true || a.import === 'true') {
          try {
            const gid = await addGraph(iri);
            await clearGraph(iri);
            await parseContent('turtle', content, gid, null, true);
            await ledgerSet(iri, 'ingested', { source_digest: digest });
            out.imported.push(iri);
          } catch (e) { out.errors.push({ iri, error: String(e?.message || e).split('\n')[0] }); }
        }
      }
      if (!(a.import === true || a.import === 'true') && (out.new.length || out.changed.length))
        out.note = 'report only — pass import:true to load these';
      return out;
    },
  },
};

// ── which verbs WRITE (guard scope, §6) ───────────────────────────────────────
// Reads are never blocked: comparing benches is a legitimate act. These are the
// verbs that change a substrate — including the ledger, which lives on it too.
const WRITE_VERBS = {
  pgrdf_graph_create: true, pgrdf_import: true, pgrdf_carve: true, pgrdf_graph_op: true,
  pgrdf_update: true, pgrdf_derive: true, pgrdf_materialize: true, pgrdf_validate: true,
  pgrdf_checkpoint: true, pgrdf_admit: true,
  pgrdf_modules: (a) => a.load === true || a.load === 'true',
  pgrdf_sync:    (a) => a.import === true || a.import === 'true',
  pgrdf_backup:  (a) => a.action === 'restore',          // run/list/versions touch only the local cache
};

// The guard and the door stamp are applied by WRAPPING the tools, not the
// dispatcher: the stdin loop belongs to the first-loaded module and cannot be
// hot-swapped, while TOOLS is reached through LIVE on every call. Wrapping here
// means a reload delivers both immediately.
// The call budget rides the same wrapper. Verbs that move whole graphs (every
// write, plus backup and export) get the long default.
for (const [name, t] of Object.entries(TOOLS)) {
  const inner = t.run;
  const w = WRITE_VERBS[name];
  t.writes = !!w;
  const long = name in WRITE_VERBS || name === 'pgrdf_backup' || name === 'pgrdf_export';
  t.args = { ...t.args, timeout_s: `call budget in seconds, enforced by the database on every statement (default ${long ? BUDGET_S.long : BUDGET_S.read}; 0 = unbounded)` };
  t.run = async (args = {}) => {
    const b = budgetOf(long, args);
    const writes = typeof w === 'function' ? w(args) : !!w;
    C.oversize = false;                         // the oversize net's flag belongs to ONE call
    C.call = { verb: name, budgetS: b.s, budgetMs: b.s * 1000, deadline: Date.now() + b.s * 1000, source: b.source,
               done: 0, writes, cancelled: !!C.cancelled };
    try {
      await benchCheck();                       // Rule 1 — cheap, cached, before anything
      assertBench(name);                        // a wrong bench refuses EVERY verb
      await upgradeSession();                   // no-op unless the connection predates this module
      if (writes) {
        if (READ_ONLY) throw new PolicyRefusal(
          `${name} refused: ${DOOR} is a read-only door.\nThis database belongs to another application, which manages its own writes; pgRDF access here is SELECT so you can read and compare. A write through pgRDF carries no identity — it would land unattributed in a kernel-governed substrate (I22).`,
          'read-only posture',
          'read and compare here; write through a full-posture door, or seal through the pgCK door where the act gets an identity');
      }
      const r = await inner(args);
      return (r && typeof r === 'object' && !Array.isArray(r)) ? { ...r, _door: DOOR } : r;
    } catch (e) { throw overrun(e); }
    finally { C.call = null; }
  };
}

// ═══ rendering — three lines, then a plain aligned body ═══════════════════════

const L = (k, v) => pad(k, 14) + v;
const GRAPH_COLS = [['ID', 'l'], ['GRAPH', 'l'], ['ASSERT', 'r'], ['INFER', 'r'], ['STATE', 'l'], ['MAT', 'l'], ['BACKUP', 'r']];
// The graph table, [header, ...rows]. backupOf(g) → an age string, or null.
const graphTable = (graphs, backupOf) => table(GRAPH_COLS, graphs.map((g) => [
  String(g.graph_id), String(g.iri).replace(/^urn:/, ''), num(g.asserted), num(g.inferred),
  g.locked ? 'LOCKED' : (g.state || 'untracked'), g.materialization || '—', backupOf(g) || '—']));
const backupAge = (now) => (g) => lastBackup(g) ? ageStr(now - stampToMs(lastBackup(g))) : null;

function render(name, a = {}, r) {
  if (!r || typeof r !== 'object') return null;
  try {
    if (name === 'pgrdf_status' && r.stats) {
      const s = r.stats, lcs = r.last_call_stats || {};
      return [
        L('STATUS', `pgRDF ${r.version} · build ${r.build_id} · ext ${r.extversion} · server ${r.server}`),
        L('identity', `${r.citable ? 'triple EQUAL — measurements citable' : `NOT CITABLE — ${r.not_citable}`} · read live on backend ${r.connection?.backend ?? '?'}`),
        L('bench', `${r.bench?.named || '(unnamed)'} · ${r.bench?.verdict} · posture ${r.posture}`),
        L('guard', r.guard?.verdict || '—'),
        L('surface', `${r.stable_surface?.rows ?? '?'} stable rows · ${r.stable_surface?.names ?? '?'} names (asked, not probed)`),
        L('budget', `${r.guards?.budget?.read_s} s reads · ${r.guards?.budget?.long_s} s graph-moving verbs · timeout_s raises (database-enforced)${r.guards?.budget?.session_statement_timeout_s ? ` · session default ${r.guards.budget.session_statement_timeout_s} s caps the defaults` : ''}`),
        L('temp', r.guards?.temp?.verdict === 'UNGUARDED'
          ? `UNGUARDED — temp_file_limit -1: a runaway can fill the disk (set it on this role; superuser)`
          : `guarded — temp_file_limit ${r.guards?.temp?.temp_file_limit} (${r.guards?.temp?.source})`),
        L('create', `${r.can_create_graphs?.can === 'yes' ? 'yes' : r.can_create_graphs?.can === 'no' ? 'NO' : 'unknown'} — ${r.can_create_graphs?.by}`),
        ...(/^NOT ACTIVE/.test(r.guards?.cancel || '') ? [L('cancel', r.guards.cancel)] : []),
        ...(r.guards?.last_cancel ? [L('last cancel', `${r.guards.last_cancel.verb} · pid ${r.guards.last_cancel.pid} · ${r.guards.last_cancel.signalled ? 'signalled' : 'NOT signalled'} · ${r.guards.last_cancel.at}`)] : []),
        L('last call', `truncations ${lcs.path_depth_truncations ?? '—'} · filters ${lcs.filter_clauses_dropped ?? '—'} (per-call, session-local)`),
        L('global', s.not_granted ? 'not granted — instance-wide counters are withheld from this role (correct for a tenant)'
          : `truncations ${s.path_depth_truncations} · shmem ${s.shmem_ready ? 'ready' : 'NOT PRELOADED'} (instance health, never a verdict)`),
      ].join('\n');
    }

    if (name === 'pgrdf_graphs' && Array.isArray(r.graphs)) {
      const withData = r.graphs.filter((g) => g.asserted > 0);
      return [
        L('GRAPHS', `${r.graphs.length} total · ${withData.length} with data`),
        L('orphans', `${(r.orphan_partitions || []).length} partitions, unreachable by SPARQL and by backup`),
        L('note', 'sizes are triples · MAT is the ENGINE\'s materialization freshness'),
        '', ...graphTable(withData, backupAge(Date.now())),
      ].join('\n');
    }

    if (name === 'pgrdf_query' && r.row_count !== undefined) {
      const t = Number(r.last_call_stats?.path_depth_truncations ?? -1);
      const f = Number(r.last_call_stats?.filter_clauses_dropped ?? -1);
      return [
        L('QUERY', `${num(r.row_count)} rows${r.capped ? ' · CAPPED at limit_rows' : ''}`),
        L('first', r.rows?.[0] ? JSON.stringify(r.rows[0]).slice(0, 60) : '—'),
        L(t === 0 && f === 0 ? 'complete' : t < 0 ? 'UNKNOWN' : 'INCOMPLETE',
          t === 0 && f === 0 ? 'last_call_stats 0/0 — the whole answer for THIS call'
          : t < 0 ? 'per-call figures unavailable — never reported as complete'
          : `THIS call: truncations ${t} · filters ${f} — the answer is short`),
      ].join('\n');
    }

    if (name === 'pgrdf_export' && r.ntriples !== undefined) {
      return [
        L('EXPORT', `${String(r.iri).replace(/^urn:/, '')} · ${num(r.lines)} triples · ${num(Buffer.byteLength(r.ntriples))} bytes`),
        L('inferred', `${num(r.inferred_not_exported)} not exported (engine posture: they re-derive)`),
        L('bytes', `${r.digests?.bytes?.value?.slice(0, 16)}…  ${r.bytes_verified ? 'VERIFIED against export' : '✗ MISMATCH vs export'} (${r.digests?.bytes?.method})`),
        L('identity', `${r.digests?.identity?.value?.slice(0, 16)}…  (${r.digests?.identity?.method})`),
        ...(r.nul_lines ? [L('U+0000', `NOT RESTORABLE: ${r.nul_lines.length} line(s) hold U+0000 (line ${r.nul_lines.slice(0, 5).join(', ')}${r.nul_lines.length > 5 ? ', …' : ''}). The bytes match, but the file will not import cleanly (pgRDF N1)`)] : []),
      ].join('\n');
    }

    if (name === 'pgrdf_fingerprint') {
      if (r.verdict) {
        return [
          L('FINGERPRINT', r.verdict),
          L('means', r.means),
          L('fleet pin', `fd1 ${r.fleet_pin.equal ? 'SAME (evidence only)' : 'DIFFERENT (conclusive)'}`),
          '',
          ...table([['GRAPH', 'l'], ['IDENTITY (rdfc-1.0)', 'l'], ['STRUCTURE (fd1)', 'l']],
            [r.a, r.b].map((x) => [String(x.iri).replace(/^urn:/, ''),
              x.digests.identity.value.slice(0, 16) + '…', x.digests.structure.value.slice(0, 16) + '…'])),
        ].join('\n');
      }
      if (r.digests) {
        return [
          L('FINGERPRINT', `${String(r.iri).replace(/^urn:/, '')} · ${num(r.counts?.asserted ?? 0)} asserted`),
          L('bytes', `${r.digests.bytes.value}  (${r.digests.bytes.method} — this copy)`),
          L('identity', `${r.digests.identity.value}  (${r.digests.identity.method} — conclusive both ways)`),
          L('structure', `${r.digests.structure.value}  (${r.digests.structure.method} — fleet pin; SAME is evidence)`),
        ].join('\n');
      }
    }

    if (name === 'pgrdf_backup') {
      if (r.rows && r.totals) {
        const t = r.totals;
        return [
          L('BACKUP', `${t.with_data} graphs with data · ${t.covered} covered · ${t.graphs} total`),
          L('uncovered', `${num(t.uncovered_asserted)} asserted across ${t.with_data - t.covered} graphs`),
          L('instance', `${r.instance}  ·  ${r.instance_source}`),
          L('cache', r.cache),
          '', r.header, ...r.rows,
        ].join('\n');
      }
      if (r.written) {
        const bad = r.written.filter((w) => w.verified === false).length;
        return [
          L('BACKUP RUN', `${r.graphs} graphs · ${num(r.triples)} triples · ${num(r.bytes)} bytes`),
          L('window', `${r.started_at} to ${r.finished_at}`),
          L('verify', bad ? `${bad} file(s) FAILED verification — treat the run as incomplete` : 'every file verified against the ENGINE\'s bytes digest'),
          ...(r.refused?.length ? [L('REFUSED', `${r.refused.length} graph(s) NOT backed up — the run went on without them`),
            ...r.refused.map((x) => `  ${String(x.iri).replace(/^urn:/, '')} · ${num(x.asserted)} asserted · ${x.sqlstate ? `${x.sqlstate} ${x.class}` : `policy · ${x.policy}`}\n    ${String(x.error).split('\n')[0]}${x.hint ? `\n    cure: ${x.hint}` : ''}`)] : []),
          ...(r.dropped_unserializable_total ? [L('DROPPED', `${r.dropped_unserializable_total} quad(s) counted but not exported — store-integrity signal`)] : []),
          ...(r.unrestorable ? [L('UNRESTORABLE', `${r.unrestorable} file(s) hold U+0000. Their bytes match the engine, but they will not import cleanly (pgRDF N1). Reload those graphs from a corrected source`)] : []),
          '',
          ...table([['ASSERTED', 'r'], ['GRAPH', 'l'], ['SHA', 'l'], ['STAMP', 'l'], ['', 'l']],
            r.written.slice().reverse().map((w) => [num(w.asserted), String(w.iri).replace(/^urn:/, ''),
              String(w.sha256).slice(0, 8), w.stamp,
              [w.verified === false ? '✗ VERIFY FAILED' : '', w.restorable === false ? '✗ U+0000 (N1)' : ''].filter(Boolean).join(' · ')])),
        ].join('\n');
      }
      if (r.versions) {
        return [
          L('VERSIONS', `${String(r.iri).replace(/^urn:/, '')} · ${r.count} backup(s)${r.present ? '' : ' · graph ABSENT from the store — restorable from the cache'}`),
          L('newest', r.versions[0] ? `${r.versions[0].stamp}  ${r.versions[0].age} ago` : 'none'),
          L('dir', r.dir),
          '', 'STAMP              AGE   ASSERTED  DIGEST-MATCH  SHA       GRAPH_ID',
          ...r.versions.map((v) => pad(v.stamp, 19) + rpad(v.age, 4) + rpad(num(v.asserted ?? 0), 10) +
            '  ' + pad(v.digest_match === true ? 'engine✓' : v.digest_match === false ? '✗' : '—', 13) + pad(String(v.sha256 || '').slice(0, 8), 10) +
            `${v.graph_id ?? '?'}${v.current ? ' (live)' : ''}`),
        ].join('\n');
      }
      if (r.target_iri) {
        return [
          L('RESTORE', `${r.import?.report?.triples ?? '?'} triples into a new graph, beside the original`),
          L('target', r.target_iri),
          L('admitted', `expect_sha256 ${String(r.expect_sha256).slice(0, 16)}… accepted`),
          L('round trip', r.round_trip ? `${r.round_trip.verdict} (${r.round_trip.method})` : 'no identity digest recorded in this stamp'),
        ].join('\n');
      }
    }

    if (name === 'pgrdf_validate' && r.verdict) {
      return [
        L('VALIDATE', r.verdict.toUpperCase()),
        L('focus', `${num(r.focus_node_count)} focus nodes · ${num(r.target_classes)} target classes`),
        L(r.verdict === 'conforms' ? 'next' : 'note',
          r.verdict === 'conforms' ? 'pgrdf_checkpoint — freeze and lock'
          : r.verdict === 'VACUOUS' ? 'zero focus nodes — nothing was checked; NOT a pass'
          : `${(r.report?.results || []).length} result(s) — each names the failing path`),
      ].join('\n');
    }
  } catch { /* rendering must never break a result */ }
  return null;
}

function nextFor(name, a = {}, r) {
  try {
    if (name === 'pgrdf_status') return 'pgrdf_graphs — the graph table with engine freshness';
    if (name === 'pgrdf_graphs') return 'pgrdf_backup list — same table, plus what is saved and how long ago';
    if (name === 'pgrdf_backup') {
      if (r?.totals) {
        const t = r.totals;
        return t.covered < t.with_data
          ? `pgrdf_backup run — ${num(t.uncovered_asserted)} triples across ${t.with_data - t.covered} graphs uncovered`
          : 'pgrdf_backup versions iri=<graph> — every stamp held for one graph';
      }
      if (r?.written?.length) {
        const big = r.written[r.written.length - 1];
        return `pgrdf_backup restore iri=${big.iri} stamp=${big.stamp} space=v1 — lands beside it, never over it`;
      }
      if (r?.versions?.length) return `pgrdf_backup restore iri=${r.iri} stamp=${r.versions[0].stamp} space=v1`;
      if (r?.target_iri) return `pgrdf_profile iri=${r.target_iri} — compare cardinality against the source`;
    }
    if (name === 'pgrdf_query')
      return Number(r?.last_call_stats?.path_depth_truncations || 0)
        ? 'pgrdf_query complete=true — turn silent truncation into a typed 54000 refusal' : null;
    if (name === 'pgrdf_import' && r?.next) return `${r.next} iri=<graph> — the lifecycle step this dirtied`;
    if (name === 'pgrdf_validate' && r?.verdict === 'VACUOUS') return 'pgrdf_profile iri=<graph> — nothing was targeted; check term positions';
    if (name === 'pgrdf_export') return 'pgrdf_backup run iri=<graph> — export, manifest and verify in one call';
  } catch { /* a hint must never break a result */ }
  return null;
}

// Envelope rendering for the error path (spec §5): refusal vs fault, visibly.
function renderError(env) {
  const lines = [];
  if (env.outcome === 'refusal') {
    lines.push(L('REFUSED', env.sqlstate ? `${env.sqlstate} · ${env.class}` : `policy · ${env.policy}`));
    lines.push(env.error);
    if (env.hint) lines.push(L('cure', env.hint));
    if (env.detail) lines.push(L('detail', env.detail));
  } else {
    lines.push(L('FAULT', `no verdict was reached${env.sqlstate ? ` (${env.sqlstate})` : ''} — not a judgment on the request`));
    lines.push(env.error);
    if (env.hint) lines.push(L('hint', env.hint));
    if (env.detail) lines.push(L('detail', env.detail));
    lines.push(L('rule', 'never auto-retry a write after a timeout — query for what you attempted, then decide (I21)'));
  }
  return lines.join('\n');
}

// ═══ MCP stdio JSON-RPC loop — dispatches via the hot-swappable LIVE object ═══

// Every reply carries the door it came from (§6): the panel names it, the tool
// name prefixes it, and the reply confirms it — three chances to notice you are
// on the wrong substrate before a write, instead of none.
const renderStamped = (name, a, r) => {
  const body = render(name, a, r);
  return body === null ? null : `${body}\n${L('door', DOOR)}`;
};
const renderErrorStamped = (env) => `${renderError(env)}\n${L('door', DOOR)}`;

  return { TOOLS, WRITE_VERBS, BUDGET_S, render: renderStamped, nextFor, renderError: renderErrorStamped, classify };
}
