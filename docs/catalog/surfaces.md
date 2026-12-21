# What each surface is

A reference to the console's surfaces: what each one is, what it reads, and what it never does. The [catalog](index.md) shows them; this page names them. Console 0.5.0 on pgRDF 0.6.44, written 2026-12-21 from the code.

The console serves a designed copy of this page at `/docs/surfaces.html` (from `web/public/docs/`). Change both together.

Three words are used throughout:

- **Summary.** The console keeps a per-graph summary of the classes and predicates in use, with counts. It is computed once per graph content and cached, and it is read on demand.
- **Lifecycle.** The console tracks each graph through ingested → materialized → validated → locked. This is the console's own record, kept in the database. The engine separately records materialization freshness (current, stale, never or unknown), and the console gates on that record rather than on its own.
- **Refusal and fault.** A refusal is a typed "no" with a cure. It comes either from the console's own policy (wrong order, read-only door, a size cap) or from the engine, which sends an SQLSTATE. A fault means something broke. A fault is never a judgment.

## Two modes

- **Graph mode** is the stage. Graphs, classes and terms are drawn as boxes with right-angle links. Panels fold to an icon rail on the left and right edges, and a deck sits at the bottom. Press <kbd>G</kbd> to enter it.
- **Text mode** is the workbench. It has a graph list, a graph browser with its summary, and six tabs below: SPARQL, generated SQL, Results, JSON-LD, Parse and Status. Press <kbd>X</kbd> to enter it. Both modes read the same API. Switching keeps the graph in focus, the selection and the lens.

## Levels of graph mode

The trail at the top names the level you are on. Under the trail, a quiet line says what the level holds and what it does not draw. For example: "class map · 59 classes · 103 links · 4 predicates folded, 1 hidden".

| Level | What it is | What it reads |
|---|---|---|
| **Catalog** | Every graph as a box, grouped under namespace hubs that open and fold. A box is sized by its triples. Dashed lines are `owl:imports`. | The engine's graph inventory: counts, locks, freshness. `owl:imports` comes from one SPARQL read per catalog. |
| **Class map** (<kbd>m</kbd>) | One graph's classes as boxes, linked by the predicates between their instances. Subclass links read top to bottom. Classes with instances but no link to another class are drawn too. | The engine's class map for that graph, filtered by the predicate flags. |
| **Two lists** | Up to 60 classes and 60 predicates, biggest first, in two columns. When the list is cut it says "the N biggest". A field narrows both lists. | The summary. |
| **Class** | A class's instances, 40 at a time. A "+ N more" box reads the next page; click it, press <kbd>↵</kbd> or zoom in on it. At most 400 are shown. | SPARQL, paged with OFFSET. |
| **Term** | A term with its links in and out, grouped by predicate. Each predicate shows its true count ("12 of 340"). Literals and blank nodes are told apart exactly. <kbd>e</kbd> expands a box in place, and <kbd>h</kbd> adds a hop, up to 3. The card shows the term's own words: its label and comment or definition. | SPARQL, capped per predicate. |
| **Rows** | Query results with subject, predicate and object, drawn as a small graph (up to 150 rows). | The results already held; no new read. |
| **Diff** (<kbd>⇧</kbd>-click two graphs) | What only A holds, what only B holds, and what both share, by predicate and by type, largest change first. You can then page through the rows themselves. The method note is the engine's own, printed as it gives it. | The engine's diff summary and diff rows. Blank nodes are compared as whole components. |

The **predicate flags** decide what a level draws. Each predicate is shown, folded to a count, or hidden. A preset (data, schema or all) sets the defaults, and your own choices override it. Flags are kept per graph in this browser. They never depend on the window size.

## Panels

**Left edge**

- **Graphs.** Every graph, filterable, in one keyboard list (<kbd>↑</kbd>/<kbd>↓</kbd>, <kbd>↵</kbd>). Selecting a graph selects its box.
- **Quick queries.** Ready-made SPARQL for what is in focus: the graph, the class or the term. Each is described, and a heavy one warns before it reads a whole large graph. They also appear as chips in the top bar, on keys <kbd>1</kbd>–<kbd>9</kbd>.
- **SHACL layers.** A shapes graph, read layer by layer. It shows:
  - how many shapes it has and how many have a target
  - which data graphs hold what those shapes target ("where these apply")
  - the verdicts already recorded against it, failing ones first
  - every constraint group, including the empty ones ("none in this graph")
  - a validate button that needs a data graph, takes two clicks because it writes a verdict, and is disabled on a read-only door

  The lens is turned on from here.
- **Predicates.** The flags for the level on the stage, with counts and a filter. Each predicate is set to show, fold or hide.
- **View.** Spacing, motion, wheel behaviour, tone (several light and dark tones), switches for the import lines and the overview map, "unpin every box" and "lay out afresh".

**Right edge**

- **Places.** Saved places, each with the trail, the selection, the view and the lens on at the time. Also the last 20 levels visited in this tab. Places can be saved to a JSON file and read back, and "copy the address" copies the place's link. <kbd>b</kbd> saves the current place; <kbd>⇧B</kbd> opens this panel.
- **MCP · agents.** Turns `/mcp` on or off at runtime. Shows:
  - how many agents were active in the last 5 minutes
  - the agents seen since the console started (kept in memory, up to 256)
  - each agent's card: name and version, what the name rests on ("it said so (clientInfo)", "its User-Agent" or "its address only"), protocol revision, address, login subject when logins are on, first and last seen, requests, in flight, refused, cancelled, faults, and the tools it called
  - the URL and a ready `claude mcp add` line
- **Door.** What this console is connected to: the door's name and posture (read-only or not), the engine version and whether it is citable, the PostgreSQL version, the role connected as and whether it is confirmed, the minimum engine version it requires and whether it is met, the console version, and totals (graphs, asserted, inferred, terms).
- **Calls.** The last 40 tool calls through either door, the UI's `/api` or `/mcp`. Each shows the tool, which door, elapsed time, and a light for running, done, refused or fault.
- **Log.** Every notice the console showed, newest first.

**Bottom deck**

- **Query.** A SPARQL editor, with the SQL it becomes beside it.
- **Results.** The rows, sortable by column, with a field to narrow them. The header says how many result IRIs are drawn on the stage. <kbd>↵</kbd> on an IRI cell goes there. Buttons: "draw on the stage" and "csv". The csv button saves the rows shown, in their order, as a file; it is export only.

**On the stage**

- **Card.** The selected box's facts and links. Every name in it is a link that moves the stage.
- **Lens.** A shapes graph laid over any level:
  - targeted classes are ringed, with badges per constraint kind
  - constrained links are dashed
  - the card says what the shapes ask of the selected box
  - failing focus nodes show red once a validation has run

  The pill walks the marks. The lens is kept for this tab.
- **Overview map** (<kbd>⇧M</kbd>). The whole drawing in a small frame, with the view rectangle on it. It sits in the corner with the fewest boxes under it.
- **Sections** (<kbd>o</kbd>). Keeps the selection and its links and fades the rest. <kbd>⇧O</kbd> shows everything again.
- **Help** (<kbd>?</kbd>). Every key on one card.

## The MCP surface

`/mcp` is served by the same binary as the UI and `/api`, on the same port.

**Transport**
- MCP over streamable HTTP, stateless: there is no session id.
- Answers are JSON. A tool that reports progress streams it as server-sent events.
- `GET /mcp` answers 405.
- Protocol revisions accepted: 2024-11-05, 2025-03-26, 2025-06-18, 2025-11-25 and 2026-07-28.
- It offers tools only: no prompts and no resources. The tool list may be cached for an hour.

**Exposure**
- `/mcp` can be switched off at runtime. While off it answers 503 with `Retry-After: 60` and JSON-RPC error −32003, which carries the cure.
- Only a caller on this machine may flip the switch, plus any address range the operator allows. When logins are on, a token with the admin scope is needed instead.

**Hosts and logins**
- Requests for any host name other than local names (and any the operator adds) are refused with 403.
- Logins are off by default. When they are on, the console is an OAuth 2.1 resource server: keys come from a JWKS, RS256, ES256 and EdDSA are accepted, HS* is refused, and it publishes protected-resource metadata. Both `/api` and `/mcp` then need a bearer token.

**Agents**
- Each agent is named by the `clientInfo` it sends. Without one, it is named by its User-Agent, and without that by its address. The agent card says which.

**Cancellation**
- A client's cancel, or a dropped connection, stops a call that is in flight.

**Read-only door**
- A read-only door still lists all 22 tools and refuses each write when it is called.

### The 22 tools

**Reads**

| Tool | What it is |
|---|---|
| `pgrdf_status` | The engine's identity: version, build id and installed extension version. The bench is citable only when all three agree. Also the totals, and the last query's completeness figures. |
| `pgrdf_graphs` | Every graph: asserted and inferred counts, lock state and reason, materialization freshness (the engine's record), and the console's lifecycle state. Also storage partitions that SPARQL cannot see. |
| `pgrdf_profile` | A census of **one graph**: distinct counts, term-position integrity, and histograms of predicates and `rdf:type`, paged by rank or narrowed by namespace. |
| `pgrdf_shapes` | A shapes graph's SHACL surface: node shapes, their targets, property-shape counts, and `sh:in` lists resolved. It flags shapes with no target, because they judge nothing. |
| `pgrdf_query` | Read-only SPARQL: SELECT, ASK, CONSTRUCT and DESCRIBE. Completeness is reported per call, and `complete=true` turns a truncated answer into a typed refusal (54000). With no GRAPH clause it reads the union of all graphs. |
| `pgrdf_explain` | A dry run that shows the parsed algebra and the SQL it would run. A clean parse is evidence that the query will run, not proof. |
| `pgrdf_export` | A graph as canonical N-Triples, byte-sorted and asserted only (inferred rows are derived again, not exported). Comes with the engine's digests and a check of the bytes. |
| `pgrdf_fingerprint` | Graph identity from the engine's digests, each labelled with its method. Comparing two graphs gives IDENTICAL (equal bytes), ISOMORPHIC (equal RDFC-1.0 digest, so the same graph) or DIFFERENT. |
| `pgrdf_reload` | Always a typed refusal: a compiled binary cannot swap itself in place. It names the running version and whether the binary on disk has changed. |

**Writes**

| Tool | What it is |
|---|---|
| `pgrdf_graph_create` | Creates a graph by IRI. Running it again on an existing graph changes nothing. |
| `pgrdf_import` | Loads RDF (Turtle, N-Triples, N-Quads or TriG) from text, a local file the console reads, or an https URL the console fetches; the database itself never fetches. Optionally admits the source only if its exact bytes match a given sha256. The graph lands *ingested*. |
| `pgrdf_carve` | Copies a subgraph into an existing graph, either by predicate or as the neighbourhood of seeds up to N hops. The graph lands *ingested*. |
| `pgrdf_graph_op` | Copy, move (only into an empty graph), clear, drop (inferred rows need `cascade`), or unlock (a reason is required). |
| `pgrdf_update` | SPARQL UPDATE. A locked graph refuses (55P03). Every graph it touches drops back to *ingested*. |
| `pgrdf_derive` | Runs a CONSTRUCT and stores its rows in a named destination graph, which lands *ingested*. |
| `pgrdf_materialize` | Forward-chaining inference into the same graph, with profile owl-rl (the default) or rdfs. The engine records freshness at that moment. The graph becomes *materialized*. |
| `pgrdf_validate` | SHACL, strict. Needs the engine's freshness to be *current* and the lifecycle in order. The verdict is *conforms*, *violations* or *VACUOUS*. VACUOUS is the console's own verdict. It means the engine conformed, the console counted zero focus nodes, and the shapes declare no other kind of target, so nothing was checked. A conforming run advances the graph to *validated* unless it is VACUOUS. A VACUOUS run doesn't undo an earlier *validated*. Out of order, the refusal names two cures: materialize first, or (the owner's choice) validate as loaded with `as_loaded=true`. That run has no order or freshness gate. Its answer carries the engine's materialization state and says whether the derived facts were worked out, and the lifecycle does not move. |
| `pgrdf_checkpoint` | Freezes a validated graph. The engine's manifest becomes the record: three digests, each labelled with its method, plus counts and the engine's identity. The engine's lock then refuses every write. |
| `pgrdf_admit` | One source through import → materialize → validate → checkpoint. Stops at the first refusal, with that stage's evidence, and stops at a VACUOUS validate. |

**Writes only with certain arguments**

| Tool | What it is |
|---|---|
| `pgrdf_backup` | Backups of graph content kept outside the database: export, manifest and verify. Only `action=restore` writes, and it imports the copy beside the original, never over it. |
| `pgrdf_modules` | An index of the ontology modules the console is set up to load. `load=true` imports one. |
| `pgrdf_sync` | Scans folders for `.ttl` files, hashes each one, and reports new, changed and unchanged files against what was imported. `import=true` imports the new and changed ones again. Locked graphs are reported and never touched. |

### What an answer can be

- **A result.** It may be empty, and empty is an answer.
- **A policy refusal.** The console's own rule declined. It names the rule and the cure.
- **An engine refusal.** It carries the engine's SQLSTATE and the cure, for example:
  - 55P03: graph locked
  - 22023: unknown profile
  - 54000: incomplete under `complete=true`
  - 0A000: unsupported

  Some engine errors arrive as XX000 although pgRDF names them as deliberate refusals: a parse error, a file that could not be opened, a shapes graph that declares no SHACL target, an unenforced constraint component, the loader not preloaded, and a canonicalization budget exceeded. The console reads these by the start of their message and reports them as refusals with a label.
- **A fault.** Something broke. Any other XX000 is a fault.
