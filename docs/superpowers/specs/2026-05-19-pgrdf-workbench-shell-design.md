# pgRDF Workbench Shell Design

Date: 2026-05-19
Status: Approved for planning

## Summary

The current pgRDF workbench already has a strong visual language, but it exposes too many active surfaces at once. This redesign turns the UI into a calmer, mode-based workbench with manual panel overrides, responsive collapse rules, lightweight navigation, and progression-oriented actions that help users move from one graph task to the next without loading the entire interface into view or memory.

This sub-project is intentionally focused on the client shell, not on the whole platform. It should make the current graph browsing, querying, materialization, and reference-inspection features feel ordered, resumable, and bookmarkable before the product grows further.

## Goals

- Reduce interface chaos without removing power-user workflows.
- Use a hybrid shell: named modes establish sensible defaults, and users can override panel visibility manually.
- Keep the center graph or browser surface anchored and protected on smaller screens.
- Persist user layout preferences in `localStorage`.
- Use lightweight client-side navigation so a user can bookmark the current graph, class, resource, or drilldown.
- Add progression flows from graph -> query -> related element -> next query -> mutation or validation action.
- Add copyable code blocks for generated SPARQL, SQL, Turtle snippets, and other query helpers.
- Avoid rendering every heavy pane at once; collapsed panes should be lazy-mounted or discarded.
- Align the workbench with the pgRDF documentation mental model: storage, query, materialize, validate.

## Non-Goals

- Rebuilding the server or replacing the existing graph APIs.
- Building a general-purpose visual query builder in this phase.
- Adding freeform AI orchestration as the primary interaction model.
- Solving every persona-specific workflow in one pass.
- Replacing the documentation site or duplicating its full content inside the workbench.

## Product Framing

The workbench should feel like a light semantic cockpit for four overlapping audiences already named in `pgrdf.styk.tv`:

- `Project managers` need a quick operational view of what graphs exist, what changed, what worked, and what to do next.
- `Data scientists` need query-first flows, generated code blocks, result-driven next queries, and copy actions.
- `Ontologists` need class or property inspection, reference traversal, materialization, and validation workflows.
- `Platform engineers` need graph lifecycle controls, SQL or SPARQL diagnostics, and runtime visibility.

The UI should not fork into four separate applications. Instead, it should expose one shell that changes emphasis through modes, progression actions, and persisted preferences.

## User Experience

### Shell Model

The shell uses three named modes:

- `Browse` is the default. It favors graph browsing, graph summaries, quick exploration, and reference inspection.
- `Compose` favors SPARQL or SQL work, generated code blocks, result sets, and copy-first workflows.
- `Inspect` favors class, property, shape, and resource detail with drilldown into related elements.

Each mode applies a baseline panel arrangement, but the user can then override that layout manually with panel toggles. The system remembers both the last selected mode and the user's manual overrides.

### Panel Model

The workbench has four structural regions:

- `Left panel`: graph inventory, grouped navigation, filters, quick graph actions, and optional contextual shortcuts.
- `Center surface`: the protected primary workspace. Depending on context, this shows the graph browser, graph detail view, or a focused inspection surface.
- `Right panel`: detail inspector for selected resources, classes, properties, references, or workflow summaries.
- `Bottom tray`: SPARQL editor, generated SQL, code blocks, results, parse view, and status.

This is a `hybrid` model:

- modes set the default layout
- users toggle panels on or off
- the center surface remains primary
- inactive panels should not stay fully expanded in DOM and memory forever

### Responsive Behavior

Smaller resolutions are a hard requirement, not a secondary polish pass. The default responsive rules are:

- Keep the center surface visible at all times.
- Collapse the right inspector first.
- Compress the bottom area into a tray or peek state before letting it dominate the viewport.
- Keep the left navigation available through a compact toggle or drawer state when width is tight.
- Never render the app as four equally loud panes on a narrow screen.

Collapsed heavy surfaces should be lazy-mounted or discarded so reduced-screen use also reduces UI and memory pressure.

### Persistence Model

State is split into three categories:

- `URL state`: selected graph, focused resource or class, current mode when bookmark-worthy, and other navigation state a user would expect to share or return to.
- `localStorage state`: panel visibility, panel widths and heights, density, last-used mode, collapsed groups, and other layout preferences.
- `Ephemeral state`: loading flags, in-flight actions, transient selections, temporary form input, draft query text that should not pollute bookmarks.

The URL should stay light and stable. The goal is bookmarkable work context, not complete session serialization.

### Navigation Model

Navigation should be browser-native and intentionally minimal:

- a compact breadcrumb or path bar for `mode / graph / focus`
- `history.pushState` or equivalent on graph and focus changes
- browser back and forward support for graph and entity drilldown
- bookmarkable URLs for the current graph and inspected resource or class
- a minimal "recent path" or "back to previous query or resource" affordance inside the app

The interface should avoid a dense tree browser unless the user explicitly opens one. The default should feel light, direct, and resumable.

### Progression Model

The workbench should help users move to the next sensible step. Instead of exposing every operation equally, the UI provides a contextual progression rail made of small deterministic actions such as:

- `Run browse`
- `Use query`
- `Run next query`
- `Jump to class`
- `Jump to related resource`
- `Describe`
- `Construct neighborhood`
- `Materialize RDFS`
- `Materialize OWL-RL`
- `Validate with shapes`
- `Copy SPARQL`
- `Copy SQL`
- `Copy Turtle block`

These actions should be driven by current context:

- selected graph type
- selected resource or class
- current query result
- known quick queries
- existing references data

The first phase should prefer deterministic suggestions and generated templates over opaque "AI magic". A later synthesis layer can build on top of this foundation, but the shell should already feel intelligent through well-chosen defaults.

### Autoqueries

Autoqueries are lightweight query progressions that help users evolve from one inspection step to the next. They should:

- start from a known graph or selected element
- generate a focused SPARQL snippet
- open in the bottom tray with obvious `Use`, `Run`, and `Copy` actions
- be cheap to compute client-side wherever possible

Examples:

- from a data graph: top classes, sample instances, top predicates, counts
- from an ontology graph: classes, properties, subclass relations, domain or range checks
- from a selected resource: inbound links, outbound links, neighborhood describe, nearby types
- from a shapes graph: validate selected data graph, inspect report, jump to violating focus nodes

### Code Blocks

Generated code should be treated as a first-class UI artifact rather than incidental text in one tab. The workbench needs reusable code block cards with:

- title
- short description
- language label
- `Use`
- `Run`
- `Copy`

These cards are used for generated SPARQL, translated SQL, Turtle snippets for link or add flows, and any deterministic query helpers produced by the progression rail.

### Persona Entry Points

Modes should bias the shell for the four audiences already present in the docs:

- `Browse` is the safest default for project managers and general users.
- `Compose` is the preferred entry for data scientists.
- `Inspect` is the preferred entry for ontologists.
- platform engineers can use any mode, but the shell should expose runtime and lifecycle controls without forcing them into a different app.

This keeps the application aligned with pgRDF's documentation and avoids inventing a new conceptual model for the same system.

## Information Architecture

### Center Surface

Only one primary center surface should be active at a time. In the first phase, that is:

- graph detail view
- focused resource or class inspection view
- optional future canvas or visual query surface when enabled

The shell should not try to keep multiple center surfaces equally active.

### Left Navigation

The left side should remain the graph inventory and high-level navigation area, but with better control:

- grouped graphs
- graph filter
- compact mode-aware shortcuts
- collapsible sections
- optional quick actions for the selected graph

This panel should be easy to hide temporarily, especially on smaller screens.

### Right Inspector

The right side becomes a contextual inspector rather than a permanently-open wall of detail. It may show:

- graph metadata
- selected resource details
- class or property details
- inbound and outbound references
- progression summaries
- validation report focus details

It should collapse first when space gets tight.

### Bottom Tray

The bottom area becomes a tray, not a second full application. It is the home for:

- query editor
- generated SQL
- results
- parse view
- status
- reusable code block cards

It should support a compact tab strip or peek state when not actively in use.

## Data and API Implications

The first shell iteration should reuse current APIs as much as possible:

- `GET /api/bootstrap`
- `GET /api/graphs/:id`
- `GET /api/graphs/:id/references`
- `POST /api/query`
- existing graph action endpoints

Progression actions should initially be derived from existing graph metadata, quick queries, selected reference state, and query results. New backend endpoints are optional follow-up work, not required to make the shell coherent.

## Performance and Memory

The redesign should treat UI pressure and memory pressure as the same problem:

- collapsed inspector and bottom surfaces should stop rendering expensive content
- inactive tabs should be cheap
- only the active center surface stays fully alive
- autoqueries and generated code blocks should be created on demand
- heavy panels should restore quickly but not stay fully mounted when discarded

## Testing Strategy

Browser-driven coverage should verify:

- mode switching
- panel toggles
- `localStorage` persistence across reload
- URL restoration of graph and focus state
- browser back and forward behavior
- right-panel collapse on narrower viewport widths
- bottom tray compact and restore behavior
- progression actions opening the expected query or inspection state
- code block copy actions and use or run flows

## Scope for the First Implementation Slice

The first implementation slice should deliver the shell, not every advanced workflow. The target is:

- hybrid mode shell
- persisted layout state
- center-anchored responsive behavior
- lightweight URL navigation
- contextual progression rail
- reusable code block cards
- bottom tray polish
- right inspector collapse behavior

Advanced synthesis, a richer visual canvas workflow, and larger semantic workflow helpers can build on this shell after it lands.

## Decisions Captured

- Use a `hybrid` shell, not a pure panel model and not a pure mode lock.
- Protect the center surface on small screens.
- Persist layout preferences in `localStorage`.
- Keep navigation client-side, bookmarkable, and minimal.
- Use deterministic progression and autoquery actions first.
- Align the workbench with the pgRDF four-pillar and audience model already established in `pgrdf.styk.tv`.
