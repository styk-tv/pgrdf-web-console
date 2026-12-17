# pgRDF Console

A web console for a [pgRDF](https://github.com/styk-tv/pgRDF) database: see every named
graph at a glance, explore one closer, write SPARQL and read the SQL it becomes, and let
agents use the same database through `/mcp`.

It is **one Rust binary**. It serves the UI, a small JSON API (`/api`) and a Model Context
Protocol endpoint (`/mcp`, streamable HTTP). Node is used only to build the UI; the container
image holds the binary alone.

Needs **pgRDF 0.6.42 or later**. The console reads the engine's public SQL surface only.

## Two modes

- **Graph mode** (key `G`): the database as a map.
  - Every graph is a box, grouped by namespace. A namespace of more than 12 graphs starts folded.
  - Select a graph and press `↵` to see its classes and predicates. Go closer to a class's
    instances, then to one term's links in and out.
  - Panels sit on the window's edges and fold to an icon. The stage can be dragged, zoomed,
    pinned and fitted to the window.
- **Text mode** (key `X`): the workbench. It has the SPARQL editor, the generated SQL, a
  triples browser and the lifecycle actions (materialize, validate and so on).

Both modes have a dark and a light theme (key `T`). Press `?` in graph mode for every key and
for what each light means.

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
checks at start that it is connected as that role.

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

```sh
docker build -t pgrdf-console --build-arg VERSION=0.5.0 .
docker run --rm --read-only -p 127.0.0.1:3303:3303 \
  -e PGRDF_HOST=db.example -e PGRDF_PORT=5432 -e PGRDF_DB=pgrdf \
  -e PGRDF_INSTANCE=my-bench -e PGRDF_PASSWORD=change-me \
  -e PGRDF_POSTURE=read-only -e CONSOLE_ALLOW_REMOTE=1 \
  -e CONSOLE_PUBLIC_URL=http://localhost:3303 \
  pgrdf-console
```

The image runs as non-root on a distroless base, and its root filesystem can be read-only.
`--health` is a built-in health probe.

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
  - `src/graph/`: graph mode;
  - `src/text/`: text mode;
  - `src/lib/`: the API client and shared helpers.
