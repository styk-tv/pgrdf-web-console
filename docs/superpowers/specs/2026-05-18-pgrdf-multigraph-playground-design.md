# pgRDF Multi-Graph Playground Design

Date: 2026-05-18
Status: Approved for planning

## Summary

The local pgRDF workbench will evolve from a small seeded demo into a multi-graph playground for loading, browsing, testing, and transforming RDF sources. Instead of merging all ontology content into one graph, each vendored ontology, dropped file, and imported URL will land in its own named graph. A mutable working graph will be the main execution surface for query runs, validation, materialization, link addition, and reset-driven experimentation.

This design keeps source graphs easy to inspect in isolation, makes reset semantics cheap and predictable, and gives the UI a clear model for graph grouping and graph-specific actions.

## Goals

- Vendor the pgRDF ontology bundle into this repo so the workbench is locally reproducible.
- Load vendored ontologies into separate named graphs with stable identities.
- Add per-source graph creation for local file imports and URL imports.
- Introduce mutable working graphs for experiments and UI demos.
- Expand the UI into a graph playground built around load, erase/reset, materialize, link/add, and browse.
- Add browser-driven testing that exercises the real UI controls against a live local server.

## Non-Goals

- Building a general-purpose RDF authoring product.
- Supporting multi-user coordination, auth, or remote storage backends.
- Implementing a true reverse-materialization primitive inside pgRDF.
- Replacing pgRDF-native graph metadata with an external graph store.

## User Experience

### Sidebar

The left sidebar becomes a grouped graph inventory with sections for:

- Baseline
- Ontologies
- Imports
- Working
- Shapes and inference helpers

Each graph row shows label, graph IRI, triple count, mutability, and source type. Selecting a row opens that graph in isolation by default.

### Main Graph View

The main pane keeps the current graph summary and raw quad preview, but expands into a playground surface with five primary action pillars:

- Load
- Erase / reset
- Materialize
- Link / add
- Browse

The current graph detail area also shows provenance, source file or source URL, graph class, and whether the graph is mutable or read-only.

### Browse

Browse is the default exploration mode. It includes:

- Quick queries for triples, counts, top subjects, top predicates, classes, properties, shapes, and graph-scoped samples.
- Raw quad preview with inferred flag plus resolved term text where available, not only numeric IDs.
- Semantic catalog browsing for classes, properties, and shapes.
- Click-through element detail with related actions.
- Cross-reference drilldown for inbound and outbound links on a chosen IRI.
- One-click "use query" and "run query" shortcuts from graph and element views.

### Load

Load supports three inputs:

- Vendored ontologies copied from the sibling pgRDF repo into this repo.
- Local file import, where the uploaded or dropped file is copied into a local workspace folder first.
- URL import, where the fetched source is copied into a local workspace folder before parsing.

Every load path produces a new named graph with stored provenance.

### Erase / Reset

Reset is a first-class workflow for mutable graphs. The UI supports:

- Clear working graph
- Restore working graph from saved recipe
- Rebuild working graph from selected source graphs
- Drop imported working graphs created only for temporary experiments

Reset means restoring known state, not attempting to remove inferred triples surgically.

### Materialize

Materialization is exposed as an explicit action on mutable working graphs, with:

- RDFS materialization
- OWL-RL materialization

The UI shows the report returned by pgRDF and then keeps the resulting graph available for browsing and query inspection.

### Link / Add

The playground allows lightweight mutation flows on working graphs:

- Add a single triple manually
- Add a small Turtle block
- Copy a selected resource neighborhood into a working graph
- Create graph-to-graph stitching triples for exploration

These actions are deliberately lightweight and aimed at testing the UI and graph behavior, not building a full editor.

## Data Model

### Graph Classes

The app manages five graph classes:

- `baseline`: small seeded demo graphs already used by the console
- `ontology`: one named graph per vendored ontology file
- `import`: one named graph per locally copied file import or URL import
- `working`: mutable scratch graphs used for query runs and transformations
- `helper`: shapes and inference demo graphs

### App-Owned Registry

The workbench adds an app-owned registry schema inside Postgres so the UI can track graph metadata that pgRDF itself does not model. The primary table is `pgrdf_console.graph_registry`. It stores:

- graph id
- graph IRI
- display label
- graph class
- source kind
- local path
- original URL when applicable
- mutable flag
- snapshot graph id when present
- recipe JSON for reset and rebuild
- created and updated timestamps

This registry complements `pgrdf._pgrdf_graphs`; it does not replace pgRDF's graph catalog.

### Identity Strategy

System graphs keep stable IDs:

- `7100` data baseline
- `7101` inferred demo
- `7102` shapes demo

Vendored ontologies receive stable deterministic IDs in the `7200` to `7299` range so tests and UI defaults stay reproducible. Imported graphs allocate from `7300` to `7399`. Working graphs allocate from `7400` to `7499`. Optional snapshot graphs allocate from `7500` to `7599`.

## Local Assets

### Vendored Ontologies

The upstream ontology manifest and Turtle files are copied into this repo under a stable local directory that mirrors the upstream pgRDF fixture structure:

- `fixtures/ontologies.manifest.json`
- `fixtures/ontologies/*.ttl`

Bootstrap and test code only read from these local copies.

### Imported Source Copies

Dropped files and fetched URLs are also copied into repo-local storage before parsing:

- `fixtures/imports/files/...`
- `fixtures/imports/urls/...`

This makes imported graphs inspectable and reproducible during local workbench testing.

## Bootstrap and Runtime Flow

### Bootstrap

Bootstrap performs the following steps:

1. Ensure the pgRDF extension exists.
2. Ensure app-owned registry tables exist.
3. Ensure baseline and helper graphs exist and are seeded.
4. Ensure vendored ontology graphs exist and are loaded from local Turtle files.
5. Ensure at least one default working graph exists.
6. Return grouped graph inventory, default selected graph, default working graph, executor state, and runtime stats.

### Working Graph Lifecycle

Working graphs are the main mutation surface. A working graph can be created from:

- an empty graph
- a copy of one source graph
- a merge of several source graphs
- a saved working recipe

Reset uses one of two strategies:

- clear and rebuild from the saved recipe
- restore from a snapshot graph when the app has one

This is the supported replacement for a hypothetical "unmaterialize" action.

## API Design

### Server Structure

The current `src/server.ts` should delegate to an extracted app-server module so both tests and the CLI entrypoint use the same route surface. The missing `src/app-server.ts` referenced by `src/app-server.test.ts` should be added and become the main HTTP composition layer.

### Required Routes

- `GET /api/bootstrap`
- `GET /api/graphs`
- `GET /api/graphs/:id`
- `GET /api/graphs/:id/catalog`
- `GET /api/graphs/:id/elements/:kind?iri=...`
- `GET /api/graphs/:id/references?iri=...`
- `POST /api/query`
- `POST /api/import/file`
- `POST /api/import/url`
- `POST /api/graphs/:id/reset`
- `POST /api/graphs/:id/materialize`
- `POST /api/graphs/:id/merge`
- `POST /api/graphs/:id/link`
- `POST /api/graphs/:id/clear`
- `GET /api/runtime-stats`

### Query Scope

Query execution defaults to the selected graph, but the API can also accept an explicit graph scope so a working graph can be built or inspected from several source graphs while still keeping graph identity visible in the results.

## Error Handling

- Failed local copy, fetch, or parse operations return actionable UI-visible errors without corrupting existing graphs.
- Mutable graph actions validate that the target graph is writable before mutation.
- Reset actions fail closed if recipe or snapshot metadata is missing.
- Browser-visible status panes should show both error text and the last successful query or action context.
- Long-running actions should surface start, completion, duration, and row or triple deltas where available.

## Testing Strategy

### Test-First Changes

Implementation will follow TDD. Tests should be added before production code for:

- vendored ontology bootstrap into separate graphs
- grouped graph inventory returned by bootstrap
- working-graph create, merge, materialize, reset, and link flows
- raw quad preview and semantic catalog coverage on ontology graphs
- file import and URL import provenance handling

### Browser Test Sweep

Add a real browser-based smoke that runs against the local app URL and exercises:

- graph-group navigation in the sidebar
- graph selection
- quick query use and run flows
- bottom-panel tab switching
- raw quad preview visibility
- element drilldown and cross-reference navigation
- materialize action on a working graph
- reset action on a working graph
- query execution and rendered result verification

Only add `data-testid` hooks where current selectors are too brittle for reliable automation.

## Open Decisions Resolved In This Design

- Ontologies are loaded into separate named graphs, not merged into the main baseline graph.
- Working graphs are the default mutation surface.
- Reset is implemented as restore or rebuild, not reverse-materialization.
- File and URL imports always create a local isolated copy before parsing.
- The UI is optimized for graph browsing and experimentation first, not generic editing.

## Implementation Notes

- Preserve the current baseline demo graphs because they provide a fast small-data sanity path.
- Expand the existing quick-query and graph-detail model rather than replacing it.
- Reuse pgRDF-native graph operations such as `copy_graph`, `clear_graph`, `drop_graph`, `move_graph`, `validate`, and `materialize`.
- Keep source graphs read-mostly to make the playground safe and predictable.
