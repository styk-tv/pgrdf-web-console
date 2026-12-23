# pgRDF Console

A web console for a [pgRDF](https://github.com/styk-tv/pgRDF) database: see every named
graph at a glance, explore one closer, write SPARQL and read the SQL it becomes, and let
agents use the same database through `/mcp`.

It is **one Rust binary**. It serves the UI, a small JSON API (`/api`) and a Model Context
Protocol endpoint (`/mcp`, streamable HTTP). Node is used only to build the UI; the container
image holds the binary alone.

Needs **pgRDF 0.6.42 or later**. The console reads the engine's public SQL surface only.

## Three modes

- **Records** (key `R`): what the database means, in plain words, for the people who keep
  it. The home lists every collection with what it holds, its state and its last check, and
  says how each answer was read. A collection's page lists the types it defines, its fields and
  links, and its records by type. A type's page shows what a record of it holds, and names where
  each field comes from: a rule, the vocabulary, the records themselves (counted once and kept),
  or the fields any record may use. "RDF names" puts the RDF term beside each word, and the
  search (key `/`) looks through the names and definitions in every collection. Records only
  reads; it never changes the data.
- **Graph mode** (key `G`): the database as a map.
  - Every graph is a box, grouped by namespace. A namespace of more than 12 graphs starts
    folded; zooming in on it opens it, and zooming far out folds it again. Dashed lines are
    `owl:imports`; green and red lines are the engine's validation verdicts.
  - Select a graph to see its counts, inferences, verdict, history and its biggest classes
    (read on the spot when no summary is held yet); select a namespace to list its graphs,
    biggest first. `↵` goes closer: its class map (or its class and predicate lists, key `m`:
    up to 60 of each in columns, biggest first; a field narrows them),
    then a class's instances (40 at a time; `↵` on "+ N more", or zooming in on it, reads the
    next page), then one term's links in and out. `⌫` goes back. A line under the trail says
    what the level holds; its "hidden" or "folded" count opens the predicates panel. A class
    map draws every class that has instances, including classes with no link to another class.
    Where you are is in the address, so a reload or a shared link lands in the same place.
  - A selected class or term shows its own words in its card: its label, definition and
    comment.
  - On a term, `e` (or a double-click) draws its links beside it and `h` adds one more hop.
    The predicates panel hides or shows each predicate, on a term and on a class map. On a
    class map, `e` draws a few of a class's instances beside it.
  - `o` keeps only the selection and what is near it; `⇧O` shows everything again.
  - `⇧click` a second graph to compare the two: what only one of them holds, by predicate.
  - The **SHACL panel** shows a shapes graph's constraints layer by layer, and "where these
    apply" lists the graphs holding what the shapes target. Its lens marks the classes and
    named nodes those shapes target wherever they appear, with a badge per layer, and dashes
    the links and predicates they constrain. A box's card says what the shapes ask of it, and
    so do the rows of a constrained predicate; the line under the trail says when the shapes
    judge the class or term in view. On the catalog it rings the graphs where the shapes apply.
    The panel also lists the verdicts the engine recorded against the shapes, failing ones
    first; the record keeps how many results, not which nodes. A field narrows a long list of
    constraints to the ones that hold its words. A judged graph's card can open its class map
    "with its lens": the lens of the shapes that judged it. The address carries the lens, so a
    copied link brings it along. The lens stays on across a
    reload in the same tab, and a saved place keeps its lens. It only reads: nothing is
    validated or written.
  - A level inside a graph that holds inferred triples says so on its line ("incl. N
    inferred"): its counts and links include them, since SPARQL cannot yet tell an inferred
    triple from a stored one.
  - `i` goes to any IRI (straight there when one graph holds it), or finds a term by its label
    in the graph in focus. `1`–`9` run ready-made queries; their rows land in the results
    deck, where they can be sorted, narrowed, drawn on the stage or saved as CSV. A term
    already on the stage is marked, and the results say how many are.
  - `b` saves the current place (level, selection and view) by name; `⇧B` lists your places.
    Each place keeps what its level held when saved. Places can be exported to a JSON file
    and imported again, and the address of the place on the stage can be copied. The places
    panel also lists the levels visited in this tab.
  - The **view panel** sets the spacing (`[` and `]`), the camera's motion, what the wheel
    does, the colour tone and which lines are drawn. It can also unpin every box or lay a
    level out afresh. `⇧M` shows an overview map while part of the drawing is out of sight.
  - The stage follows a trackpad (two fingers move, pinch zooms), a mouse and touch. Drag a
    box to pin it. The stage can be saved as SVG. Each box is a named button for screen
    readers, and the graph list works from the keyboard (`/`, then `↓` and `↵`).
  - Panels sit on the window's edges and fold to an icon, and remember it. Clicking a panel's
    title gives it the room in a crowded dock. On a phone, one panel at a time slides over the
    stage.
- **Text mode** (key `X`): the workbench. It has the SPARQL editor, the generated SQL, a
  triples browser and the lifecycle actions (materialize, validate and so on). Its reference
  inspector can open a term "on the map", in graph mode, and the graph's header can open its
  class map there.

The switch at the top reads records · graph · text (keys `R` `G` `X`) and keeps your place: the
collection, class or term you are on opens in the mode you switch to.

All modes have a dark and a light theme (key `T`); graph mode has a few tones of each, and
Records follows the tone you pick there. Press
`?` in graph mode for every key and for what each colour and line means.

## Agents: `/mcp`

The console exposes pgRDF's tools to agents over MCP: status, graphs, query, explain, shapes,
validate, materialize, import, export and more.

```sh
claude mcp add --transport http pgrdf http://127.0.0.1:3301/mcp
```

The **MCP panel** in graph mode shows:

- how many agents are active;
- for each agent, what the console knows about it: client name and version (and whether the
  client said so or it was guessed), protocol revision, address, login subject when logins
  are on, first and last seen, and calls per tool, in flight, refused and cancelled.

`/mcp` can be switched off and on while the console runs. When off, it answers `503`. Who may
switch it:

- with logins off, a caller on the same machine, or from an address range listed in
  `CONSOLE_MCP_SWITCH_FROM` (comma-separated, e.g. `172.17.0.0/16,fd00::/8`). The request must
  still come directly, not through a proxy, and name a loopback host such as `localhost`;
- with logins on, a token carrying `CONSOLE_MCP_ADMIN_SCOPE` (`CONSOLE_MCP_SWITCH_FROM` is then
  ignored).

## Run it

You need a pgRDF database and a role for the console named `pgrdf_mcp__<instance>`. The console
checks that it is connected as that role and refuses every call otherwise. Create the role as
a superuser, in the database that holds pgRDF:

```sh
psql -v role=pgrdf_mcp__my_bench -f console/doors/role-read-only.sql   # reads only
psql -v role=pgrdf_mcp__my_bench -f console/doors/role-full.sql        # then this, for a console that writes
```

```sh
cp console/doors/example.env console/doors/my-bench.env   # fill in the database and password
console/run.sh my-bench                                   # builds the UI and the server, then serves
```

Then open the address it prints (by default <http://127.0.0.1:3301/>). Every setting is
described in [`console/doors/example.env`](console/doors/example.env).

- `console/doors/*.env` files hold a password. Git ignores them, except `example.env`.
- `CONSOLE_RELEASE=1 console/run.sh my-bench` runs the optimised build, with the UI built in.
- For live reload while working on the UI, run the console, then `npm run dev` in `web/`
  (on :5173, proxied to the console).

### In a container

**With PostgreSQL and pgRDF, in one `docker run`.** The
[oci-germination](https://github.com/sporaxis-com/oci-germination#pgrdf-with-its-console-one-docker-run)
project publishes an attested image that holds PostgreSQL 18, pgRDF and this console, already
connected to each other:

```sh
docker run -d --name pgrdf -p 127.0.0.1:3303:3303 ghcr.io/sporaxis-com/ociger-pg18-pgrdf-console:v0.1.0
```

Then open <http://localhost:3303/>; agents connect to `http://localhost:3303/mcp`. The console
in it is read-only and asks for no login, so keep the port on `127.0.0.1`. Its page has the
digests and how to verify them.

**The console alone**, to put in front of a database you already run:

Released images are on GHCR, for linux/amd64 and linux/arm64, and need no login to pull.
[`LATEST.md`](LATEST.md) names the newest version and its digests:

```sh
docker pull ghcr.io/styk-tv/pgrdf-console:0.5.4
```

They are built, gated and attested on CI only. [`PROVENANCE.md`](PROVENANCE.md) has the rules
and how to verify an image. To build one yourself (then use `pgrdf-console` as the image name
below):

```sh
docker build -t pgrdf-console --build-arg VERSION=0.5.5 --build-arg REVISION=$(git rev-parse HEAD) .
docker run --rm --read-only -p 127.0.0.1:3303:3303 \
  -e PGRDF_HOST=db.example -e PGRDF_PORT=5432 -e PGRDF_DB=pgrdf \
  -e PGRDF_INSTANCE=my-bench -e PGRDF_PASSWORD=change-me \
  -e PGRDF_POSTURE=read-only -e CONSOLE_ALLOW_REMOTE=1 \
  -e CONSOLE_PUBLIC_URL=http://localhost:3303 \
  pgrdf-console
```

The image runs as non-root on a distroless base, and its root filesystem can be read-only.
`--health` is a built-in health probe: it asks the running server's `/api/health` over plain
TCP, so it works in an image with no shell, no curl and no CA certificates. It says the server
answers, not that the database does; `/api/door` reports the database. `--version` prints the
name and version and exits.

The console may start before its PostgreSQL. It stays up, says once in its log why the database
did not answer, and keeps asking (every 30 seconds at the slowest) until it does; the log then
says `database: pgRDF … · answered on try N`. Requests connect on their own, so nothing needs a
restart.

The console listens on `0.0.0.0` only if one of these holds:

- logins are on (OAuth, with the issuer's JWKS); or
- the door is read-only and `CONSOLE_ALLOW_REMOTE=1` is set.

The [`Dockerfile`](Dockerfile) header lists the details.

Through Docker's port mapping the console sees the bridge's gateway (e.g. `172.17.0.1`), not
loopback, so with logins off the page on the host cannot switch `/mcp` until you add the
bridge's subnet: `-e CONSOLE_MCP_SWITCH_FROM=172.17.0.0/16` (`docker network inspect bridge`
shows it). Every container on that network may then switch it too.

## Safety

- **Logins.** They are off by default. With `CONSOLE_AUTH=oauth`, every `/mcp` call and every
  `/api` call except health and the login settings needs a bearer token. The token must come
  from the configured issuer and is checked against its JWKS. The page itself stays public,
  so a person can sign in.
- **Write tools.** A read-only door (`PGRDF_POSTURE=read-only`) lists the write tools as
  unavailable.
- **Host names.** The server answers only to loopback host names unless others are listed in
  `CONSOLE_ALLOWED_HOSTS`.
- **The `/mcp` switch.** With logins off, only a direct caller on loopback, or in a range listed
  in `CONSOLE_MCP_SWITCH_FROM`, using a loopback host name, may switch `/mcp` off and on.
  A malformed range stops the start.
- **Browser.** The UI loads nothing from other origins: no CDN and no web fonts. The content
  security policy allows scripts from the console itself only.

## Develop

```sh
cd console && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
cd web && npm test && npm run build
```

Layout:

- `console/` holds the server. All SQL lives in `console/src/core`; the HTTP and MCP layers
  in `console/src/server` reach the database only through the core's tool calls.
- `web/` holds the UI (Vite and React):
  - `src/records/`: Records;
  - `src/graph/`: graph mode;
  - `src/text/`: text mode;
  - `src/lib/`: the API client and shared helpers.

## Licence

MIT. See [`LICENSE`](LICENSE).
