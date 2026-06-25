# pgRDF Web Console

A local web workbench for exploring a [**pgRDF**](https://github.com/styk-tv/pgRDF)
database — SPARQL editor, the translated-SQL view, a named-graph browser, and a
graph-scoped materialize action — served from a small Node + TypeScript server
that talks to Postgres over `postgres.js`.

Pinned to pgRDF **v0.6.14**. This repo is the standalone console, sibling to
`../pgRDF`; it contains no Azure / SaaS wrapper and no vendored extension
binaries.

## What's here

- `src/server.ts` → `src/app-server.ts` — the Node HTTP server: serves the UI
  from `src/ui/` and exposes the local JSON APIs.
- `src/pgrdf-console.ts` — bootstraps/seeds local graphs, vendors ontology
  graphs from `fixtures/ontologies.manifest.json`, runs the SPARQL / SQL
  introspection calls against `pgrdf.*`.
- `src/pgrdf-workbench.ts` — the workbench model (graph grouping, quick
  queries, generated-SQL surfacing).
- `src/local-semantic-workbench.ts` — a Turtle-backed browse fallback for when
  the live dictionary surface is degraded.
- `src/ui/` — the JSX UI shell (`workbench-shell`, `canvas`, `browser`,
  `sidebar`, `progression-rail`, `code-block-card`, `tweaks-panel`).
- `compose/` — a local-dev Postgres stack with `shared_preload_libraries=pgrdf`.
- `fixtures/ontologies/` — the vendored ontology bundle the console can load.

## Run

The extension binaries are operator-supplied — see [`NOTES.md`](./NOTES.md)
to drop the v0.6.14 `.so` / `.sql` into `compose/extensions/` first (from the
attested OCI bundle or a `../pgRDF` build).

```sh
npm install
npm run db:up      # stock postgres:17 + pgrdf on host port 55442
npm run app        # console server on http://127.0.0.1:3301/
```

Then open <http://127.0.0.1:3301/>.

- `npm run smoke` — minimal `postgres.js` connectivity + version smoke.
- `npm test` — the Node unit tests (console helpers, workbench, smoke).
- `npm run test:ui` — the Playwright UI checks.

The `db:*` scripts use an isolated compose project (`codex002_pgrdf`, host port
`55442`) so they don't collide with other local pgRDF / pgCK containers.

## Relationship to pgRDF

This console is a **client** of pgRDF; it ships no extension code. The contract
it targets is the v0.6.14 surface — `pgrdf.version()`, `pgrdf.sparql()`,
`pgrdf.parse_turtle()`, `pgrdf.add_graph()` / `drop_graph()`, `pgrdf.materialize()`.
See [`vendor/pgRDF.SOURCE`](./vendor/pgRDF.SOURCE).
