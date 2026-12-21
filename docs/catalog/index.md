# The pgRDF Console

*What it shows, and how · console 0.5.0 · pgRDF 0.6.44 · pictures taken 2026-12-21*

A web console for a pgRDF database, taken apart into the things it does: every named graph at a glance, a graph's classes and terms one step closer, SPARQL and the SQL it becomes, shapes laid over the data, two graphs compared, and the agents that reach the same database through MCP. Each part has a picture in a dark and a light theme, and the keys that get there.

[![Two modes, one console](img/0-1-two-modes.dark.jpg)](0-at-a-glance.md#0-1-two-modes)

<a id="ways-to-read-it"></a>

## Ways to read it

**In five minutes.** What the console is, the catalog, and one graph's class map.  
[0.1 Two modes, one console](0-at-a-glance.md#0-1-two-modes) · [1.1 Every graph as a box](1-catalog.md#1-1-graphs-as-boxes) · [2.1 The class map](2-inside-a-graph.md#2-1-class-map)

**Explore your data.** From a graph to its classes, a class to its instances, an instance to its links.  
[2.1 The class map](2-inside-a-graph.md#2-1-class-map) · [2.2 The two lists](2-inside-a-graph.md#2-2-two-lists) · [2.3 A class's instances, page by page](2-inside-a-graph.md#2-3-instances) · [2.4 A term and its links](2-inside-a-graph.md#2-4-term) · [2.5 Choose which predicates to draw](2-inside-a-graph.md#2-5-predicate-flags)

**Ask questions.** Ready-made queries, the results deck, results drawn on the map, and going straight to an IRI.  
[3.1 Ready-made queries](3-ask.md#3-1-quick-queries) · [3.2 The results deck](3-ask.md#3-2-results) · [3.3 Results drawn on the map](3-ask.md#3-3-rows-on-the-map) · [3.4 Go to any IRI, or find by name](3-ask.md#3-4-go-to)

**Check data against its shapes.** Read a shapes graph layer by layer, then lay it over the data as a lens. Read-only.  
[4.1 A shapes graph, layer by layer](4-shapes.md#4-1-shacl-panel) · [4.2 The lens](4-shapes.md#4-2-lens) · [4.3 What the shapes ask](4-shapes.md#4-3-lens-rules)

**Let agents in.** Turn MCP on and off, and see which agents connect and what they call.  
[6.1 The MCP panel](6-agents.md#6-1-mcp-panel)

**Write SPARQL, read the SQL.** The workbench: editor, generated SQL, triples browser, lifecycle actions.  
[8.1 A graph in the workbench](8-workbench.md#8-1-browse) · [8.2 SPARQL and the SQL it becomes](8-workbench.md#8-2-sparql)

<a id="all-it-holds"></a>

## All it holds

### [§0 At a glance](0-at-a-glance.md)

*What is the console?*

- [0.1 Two modes, one console](0-at-a-glance.md#0-1-two-modes) — Graph mode draws the database as a map you move through; text mode is the workbench for writing SPARQL and reading the SQL it becomes.

### [§1 The catalog](1-catalog.md)

*What is in my database?*

- [1.1 Every graph as a box](1-catalog.md#1-1-graphs-as-boxes) — Each named graph is a box sized by its triples, grouped by namespace around the database.
- [1.2 A graph's card](1-catalog.md#1-2-graph-card) — Select a graph to see its counts, asserted and inferred, its lifecycle (imported, materialized, validated, locked), what it imports and what imports it, and its biggest classes as links straight to their instances.
- [1.3 A namespace's card](1-catalog.md#1-3-namespace-card) — Select a namespace to list its graphs, biggest first.

### [§2 Inside a graph](2-inside-a-graph.md)

*What does this graph hold?*

- [2.1 The class map](2-inside-a-graph.md#2-1-class-map) — ↵ on a graph opens its class map: every class that has instances, with the links between them drawn at right angles around the boxes.
- [2.2 The two lists](2-inside-a-graph.md#2-2-two-lists) — m switches the class map for two lists: the graph's classes and predicates in columns, biggest first, up to 60 of each.
- [2.3 A class's instances, page by page](2-inside-a-graph.md#2-3-instances) — ↵ on a class draws its instances, 40 at a time.
- [2.4 A term and its links](2-inside-a-graph.md#2-4-term) — ↵ on any term draws its links in and out, a box per predicate with the values it leads to.
- [2.5 Choose which predicates to draw](2-inside-a-graph.md#2-5-predicate-flags) — The predicates panel shows, folds or hides each predicate on a term or a class map, with presets that fold the W3C vocabularies.

### [§3 Ask](3-ask.md)

*How do I query it?*

- [3.1 Ready-made queries](3-ask.md#3-1-quick-queries) — With a graph in focus, the top bar and the queries panel offer ready-made queries for it: browse triples, classes by instances, predicates by use and more.
- [3.2 The results deck](3-ask.md#3-2-results) — Rows land in the deck at the bottom.
- [3.3 Results drawn on the map](3-ask.md#3-3-rows-on-the-map) — Rows with a subject, predicate and object can be drawn on the stage as a small graph of their own, to see the shape of an answer rather than read it.
- [3.4 Go to any IRI, or find by name](3-ask.md#3-4-go-to) — i opens a field: paste an IRI to go straight to it (or choose among the graphs that hold it), or type part of a label to find matching terms in the graph in focus.

### [§4 Shapes](4-shapes.md)

*Does my data meet its rules?*

- [4.1 A shapes graph, layer by layer](4-shapes.md#4-1-shacl-panel) — The SHACL panel reads a shapes graph's constraints layer by layer, lists the data graphs where they apply, and lists the verdicts the engine has recorded against them, failing ones first.
- [4.2 The lens](4-shapes.md#4-2-lens) — Turn a shapes graph into a lens and lay it over the data: the classes its shapes target are ringed with a badge per layer, the links they constrain are dashed, and a box's card says what the shapes ask of it.
- [4.3 What the shapes ask](4-shapes.md#4-3-lens-rules) — On a term, the predicates a shape constrains are marked, and the results of a constrained predicate carry its rule (minCount, datatype and so on), so the rows can be read against it.

### [§5 Compare](5-compare.md)

*What differs between two graphs?*

- [5.1 Two graphs side by side](5-compare.md#5-1-diff) — ⇧-click a second graph to compare the two: per predicate and per class, what only one of them holds, with the rows a click away.

### [§6 Agents](6-agents.md)

*Who uses my database through MCP?*

- [6.1 The MCP panel](6-agents.md#6-1-mcp-panel) — The console serves pgRDF's tools to agents over MCP.
- [6.2 An agent's card](6-agents.md#6-2-agent-card) — Click an agent and its card says everything the console knows about it: its name and what that name rests on (it said so in clientInfo, or only its User-Agent, or only its address), the protocol revision, where it called from, its login when logins are on, first and last seen, requests, in flight, refused, cancelled and faults, and its calls per tool.

### [§7 Getting around](7-getting-around.md)

*How do I move, and keep my place?*

- [7.1 Every key on one card](7-getting-around.md#7-1-help) — ? shows every key, grouped by what it does, and what each colour and line on the map means.
- [7.2 The view panel](7-getting-around.md#7-2-view) — Spacing, the camera's motion, what the wheel does, colour tones, which lines are drawn, and an overview map while part of the drawing is out of sight.
- [7.3 Places](7-getting-around.md#7-3-places) — b saves where you are (level, selection, view and lens) by name; the places panel lists them and the levels visited in this tab.
- [7.4 On a phone](7-getting-around.md#7-4-phone) — On a narrow screen one panel at a time slides over the stage, the card becomes a sheet, and touch moves and pinches the map.
- [7.5 The overview map](7-getting-around.md#7-5-overview) — When the drawing is bigger than the window, a small map of all of it shows the part in view as a frame.
- [7.6 A section](7-getting-around.md#7-6-sections) — o keeps the selection and its links and fades the rest out.

### [§8 The workbench](8-workbench.md)

*Where do I write SPARQL and read the SQL?*

- [8.1 A graph in the workbench](8-workbench.md#8-1-browse) — Text mode lists the graphs on the left; a graph shows its summary, how it was built, ready-made queries, a preview of its triples and its top classes, with lifecycle actions above.
- [8.2 SPARQL and the SQL it becomes](8-workbench.md#8-2-sparql) — Write SPARQL, run it, and read the SQL pgRDF turns it into, side by side.

### [§9 Running it](9-running.md)

*What is it connected to?*

- [9.1 The door panel](9-running.md#9-1-door) — The database the console is connected to: engine and PostgreSQL versions, the role it uses, the version floor it needs, and the totals of graphs, triples and terms.
- [9.2 Calls through both doors](9-running.md#9-2-calls) — Every tool call, newest first, whether it came from the console's own pages (API) or from an agent (MCP): the tool, the door, how long it took, and a light for running, done, refused or fault.
- [9.3 The log](9-running.md#9-3-log) — Every notice the console showed, newest first and timed, so a message that faded from the screen is still there to read.

<a id="by-capability"></a>

## By pgRDF capability

What the engine does behind each part. The console reads pgRDF's public SQL surface and nothing else.

<a id="cap-inventory"></a>

### Named graphs and their lifecycle

Every named graph with its asserted and inferred counts, how it was built (import, materialize, validate, lock), its imports, and what has been done to it and when.

Engine: `pgrdf.graph_inventory`, `pgrdf.graph_totals`, `pgrdf.graph_acts`, `pgrdf.graph_activity`  
Shown in: [1.1 Every graph as a box](1-catalog.md#1-1-graphs-as-boxes) · [1.2 A graph's card](1-catalog.md#1-2-graph-card) · [1.3 A namespace's card](1-catalog.md#1-3-namespace-card) · [8.1 A graph in the workbench](8-workbench.md#8-1-browse)

<a id="cap-sparql"></a>

### SPARQL, translated to SQL

Every level past the catalog is a SPARQL read that pgRDF turns into one SQL statement over its own tables. The workbench shows that SQL beside the query.

Engine: `pgrdf.sparql`, `pgrdf.sparql_sql`, `pgrdf.sparql_parse`  
Shown in: [2.1 The class map](2-inside-a-graph.md#2-1-class-map) · [2.2 The two lists](2-inside-a-graph.md#2-2-two-lists) · [2.3 A class's instances, page by page](2-inside-a-graph.md#2-3-instances) · [2.4 A term and its links](2-inside-a-graph.md#2-4-term) · [2.5 Choose which predicates to draw](2-inside-a-graph.md#2-5-predicate-flags) · [3.1 Ready-made queries](3-ask.md#3-1-quick-queries) · [3.2 The results deck](3-ask.md#3-2-results) · [3.3 Results drawn on the map](3-ask.md#3-3-rows-on-the-map) · [3.4 Go to any IRI, or find by name](3-ask.md#3-4-go-to) · [8.2 SPARQL and the SQL it becomes](8-workbench.md#8-2-sparql)

<a id="cap-materialization"></a>

### Asserted and inferred triples

pgRDF keeps what was loaded apart from what reasoning added. The catalog and the workbench show both counts and when a graph was last materialized.

Engine: `pgrdf.graph_inventory`, `pgrdf.materialize`  
Shown in: [1.2 A graph's card](1-catalog.md#1-2-graph-card) · [8.1 A graph in the workbench](8-workbench.md#8-1-browse)

<a id="cap-shacl"></a>

### SHACL shapes

Shapes graphs read as data: their targets and constraints, which SHACL features the engine supports, and the verdicts recorded against them. The lens lays them over the data without validating or writing anything.

Engine: `pgrdf.shacl_capability`, `pgrdf.graph_acts`, `pgrdf.sparql`  
Shown in: [4.1 A shapes graph, layer by layer](4-shapes.md#4-1-shacl-panel) · [4.2 The lens](4-shapes.md#4-2-lens) · [4.3 What the shapes ask](4-shapes.md#4-3-lens-rules)

<a id="cap-diff"></a>

### Graph diff

Two graphs compared by the engine: a summary per predicate and per class, then the rows only one side holds.

Engine: `pgrdf.graph_diff_summary`, `pgrdf.graph_diff`  
Shown in: [5.1 Two graphs side by side](5-compare.md#5-1-diff)

<a id="cap-mcp"></a>

### pgRDF's tools over MCP

The same reads and writes, served to agents as 22 MCP tools (read-only unless a tool says it writes), with each call counted per agent.

Engine: `MCP: pgrdf_status, pgrdf_graphs, pgrdf_query, pgrdf_shapes, pgrdf_explain …`  
Shown in: [6.1 The MCP panel](6-agents.md#6-1-mcp-panel) · [6.2 An agent's card](6-agents.md#6-2-agent-card) · [9.2 Calls through both doors](9-running.md#9-2-calls)

<a id="cap-door"></a>

### The surface and its version

What the engine is, which version and build, what the connected role may do, and the totals of the database.

Engine: `pgrdf.version`, `pgrdf.build_id`, `pgrdf.surface`, `pgrdf.stats`  
Shown in: [9.1 The door panel](9-running.md#9-1-door) · [9.2 Calls through both doors](9-running.md#9-2-calls)

<a id="on-itself"></a>

## The catalog, on itself

The console is one Rust binary. It serves the UI, a small JSON API and an MCP endpoint, and reads pgRDF's public SQL surface only. It needs pgRDF 0.6.42 or later.

The pictures were taken on a local database holding public vocabularies (W3C PROV, SHACL, DCAT, OWL, RDFS and others) and a small example.org demo pair of data and shapes. What they show is what the console draws for those graphs; nothing was staged by hand.

Every picture was taken twice, in the dark theme and in the light one (key T).

Two pictures are made from others: §0.1 sets the class map (§2.1) and the workbench (§8.1) side by side, and §7.4 was taken in a 390 × 650 frame, the size of a phone held upright.

Pictures are `img/<part>.<theme>.jpg` (1152 × 650 unless the part says otherwise), with 480-pixel thumbnails in `img/thumbs/` and 960-pixel WebP copies for the web in `img/web/`. The pages are written from `features.json` by `build.mjs`; edit the manifest, not the pages.

[What each surface is](surfaces.md) names every level, panel and MCP tool in words: what it is, what it reads, and what it never does. It is written by hand, not from the manifest.
