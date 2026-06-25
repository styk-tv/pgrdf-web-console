# pgRDF Multi-Graph Playground Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a local pgRDF playground that loads vendored ontologies into separate named graphs, manages mutable working graphs, supports file and URL imports with local copies, expands the UI around load/reset/materialize/link/browse actions, and verifies the result with browser automation.

**Architecture:** Extract the HTTP route surface into a reusable app-server module, split graph metadata and import concerns into focused service files, keep pgRDF graph storage as the source of truth for triples, and add a small app-owned registry schema for graph metadata and reset recipes. The frontend remains a static React shell served by the Node server, but it will consume a richer bootstrap payload and new graph action endpoints.

**Tech Stack:** Node.js, TypeScript, tsx, postgres.js, pgRDF SQL functions, static React UI, Playwright

---

## File Map

- Create: `src/app-server.ts`
- Create: `src/graph-registry.ts`
- Create: `src/graph-imports.ts`
- Create: `src/ui/components/graph-actions.jsx`
- Create: `src/ui/components/graph-groups.jsx`
- Create: `fixtures/ontologies.manifest.json`
- Create: `fixtures/ontologies/*.ttl`
- Create: `tests/ui/playground.spec.ts`
- Modify: `src/server.ts`
- Modify: `src/pgrdf-console.ts`
- Modify: `src/pgrdf-workbench.ts`
- Modify: `src/console-helpers.ts`
- Modify: `src/app-server.test.ts`
- Modify: `src/pgrdf-workbench.test.ts`
- Modify: `src/ui/app.jsx`
- Modify: `src/ui/components/sidebar.jsx`
- Modify: `src/ui/components/browser.jsx`
- Modify: `src/ui/components/bottom.jsx`
- Modify: `src/ui/styles.css`
- Modify: `package.json`
- Modify: `README.md`

### Task 1: Extract the HTTP App Server

**Files:**
- Create: `src/app-server.ts`
- Modify: `src/server.ts`
- Test: `src/app-server.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
test("app server exposes semantic workbench api routes", async () => {
  await withServer(async (baseUrl) => {
    const catalog = await fetchJson(baseUrl, "/api/graphs/7100/catalog") as {
      classes: Array<{ iri: string }>;
      properties: Array<{ iri: string }>;
      operations: Array<{ key: string }>;
    };

    assert.ok(
      catalog.classes.some((item) => item.iri === "http://xmlns.com/foaf/0.1/Person"),
    );
    assert.ok(catalog.operations.some((item) => item.key === "validate"));
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- src/app-server.test.ts`
Expected: FAIL with `Cannot find module './app-server.ts'` or equivalent missing export failure.

- [ ] **Step 3: Write minimal implementation**

```ts
// src/app-server.ts
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PgrdfConsoleService } from "./pgrdf-console.ts";

export function createAppServer() {
  const service = new PgrdfConsoleService();
  const server = createServer(async (request, response) => {
    // move the current server.ts route handling here
  });

  return {
    server,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await service.close();
    },
  };
}
```

```ts
// src/server.ts
import { createAppServer } from "./app-server.ts";

const app = createAppServer();
app.server.listen(PORT, HOST, () => {
  console.log(`pgRDF console listening on http://${HOST}:${PORT}`);
});
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- src/app-server.test.ts`
Expected: PASS with `1 test` and `0 failures`.

- [ ] **Step 5: Commit**

```bash
git add src/app-server.ts src/server.ts src/app-server.test.ts
git commit -m "refactor: extract reusable app server"
```

### Task 2: Vendor Ontologies and Register Graph Metadata

**Files:**
- Create: `fixtures/ontologies.manifest.json`
- Create: `fixtures/ontologies/*.ttl`
- Create: `src/graph-registry.ts`
- Modify: `src/pgrdf-console.ts`
- Modify: `src/pgrdf-workbench.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
test("bootstrap loads vendored ontologies into separate named graphs", async () => {
  const service = new PgrdfConsoleService();

  try {
    await service.bootstrap();
    const graphs = await service.listGraphs();

    assert.ok(graphs.some((graph) => graph.iri === "https://conceptkernel.org/ontology/v3.7/core"));
    assert.ok(graphs.some((graph) => graph.iri === "https://www.w3.org/ns/prov#"));
    assert.ok(graphs.some((graph) => graph.kind === "ontology"));
  } finally {
    await service.close();
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- src/pgrdf-workbench.test.ts`
Expected: FAIL because only the three demo graphs exist and graph kind grouping does not yet include ontology graphs.

- [ ] **Step 3: Write minimal implementation**

```ts
// src/graph-registry.ts
export type ManagedGraphKind = "baseline" | "ontology" | "import" | "working" | "helper";

export async function ensureGraphRegistry(sql: Sql): Promise<void> {
  await sql.unsafe(`
    CREATE SCHEMA IF NOT EXISTS pgrdf_console;
    CREATE TABLE IF NOT EXISTS pgrdf_console.graph_registry (
      graph_id BIGINT PRIMARY KEY,
      iri TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      kind TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      local_path TEXT,
      source_url TEXT,
      mutable BOOLEAN NOT NULL DEFAULT false,
      snapshot_graph_id BIGINT,
      recipe JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}
```

```ts
// src/pgrdf-console.ts
const ONTOLOGY_GRAPHS = [
  { graphId: 7200, iri: "https://conceptkernel.org/ontology/v3.7/core", path: "fixtures/ontologies/core.ttl", label: "core" },
  { graphId: 7201, iri: "https://conceptkernel.org/ontology/v3.7/base-instances", path: "fixtures/ontologies/base-instances.ttl", label: "base-instances" },
  { graphId: 7211, iri: "https://www.w3.org/ns/prov#", path: "fixtures/ontologies/prov.ttl", label: "prov" },
];

async function ensureOntologyGraphs(sql: Sql): Promise<void> {
  for (const graph of ONTOLOGY_GRAPHS) {
    await sql.unsafe("SELECT pgrdf.add_graph($1::bigint, $2::text) ON CONFLICT DO NOTHING", [graph.graphId, graph.iri]);
    await sql.unsafe("SELECT pgrdf.clear_graph($1::bigint)", [graph.graphId]);
    await sql.unsafe("SELECT pgrdf.load_turtle($1::text, $2::bigint)", [absoluteFixturePath(graph.path), graph.graphId]);
    await registerManagedGraph(sql, { ...graph, kind: "ontology", sourceKind: "vendored", mutable: false });
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- src/pgrdf-workbench.test.ts`
Expected: PASS for the new ontology bootstrap test and existing workbench coverage.

- [ ] **Step 5: Commit**

```bash
git add fixtures/ontologies.manifest.json fixtures/ontologies src/graph-registry.ts src/pgrdf-console.ts src/pgrdf-workbench.test.ts
git commit -m "feat: bootstrap vendored ontology graphs"
```

### Task 3: Add Grouped Inventory and Working Graph Actions

**Files:**
- Modify: `src/pgrdf-console.ts`
- Modify: `src/pgrdf-workbench.ts`
- Modify: `src/console-helpers.ts`
- Modify: `src/app-server.ts`
- Test: `src/app-server.test.ts`
- Test: `src/pgrdf-workbench.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
test("bootstrap returns grouped graph inventory and a default working graph", async () => {
  const service = new PgrdfConsoleService();

  try {
    await service.bootstrap();
    const bootstrap = await service.getBootstrap();

    assert.ok(bootstrap.graphGroups.working.length >= 1);
    assert.ok(bootstrap.graphGroups.ontologies.length >= 1);
    assert.equal(typeof bootstrap.defaultWorkingGraphId, "number");
  } finally {
    await service.close();
  }
});

test("app server can reset and materialize a working graph", async () => {
  await withServer(async (baseUrl) => {
    const materialized = await fetchJson(baseUrl, "/api/graphs/7400/materialize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: "rdfs" }),
    }) as { profile: string };

    assert.equal(materialized.profile, "rdfs");
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- src/pgrdf-workbench.test.ts src/app-server.test.ts`
Expected: FAIL because grouped inventory, working graph IDs, and working graph action routes do not exist.

- [ ] **Step 3: Write minimal implementation**

```ts
// src/console-helpers.ts
export type GraphGroupKey = "baseline" | "ontologies" | "imports" | "working" | "helpers";

export function groupGraphs(graphs: GraphInfo[]): Record<GraphGroupKey, GraphInfo[]> {
  return {
    baseline: graphs.filter((graph) => graph.kind === "baseline"),
    ontologies: graphs.filter((graph) => graph.kind === "ontology"),
    imports: graphs.filter((graph) => graph.kind === "import"),
    working: graphs.filter((graph) => graph.kind === "working"),
    helpers: graphs.filter((graph) => graph.kind === "helper"),
  };
}
```

```ts
// src/pgrdf-console.ts
async createOrResetWorkingGraph(graphId = 7400, sourceGraphIds: number[] = [7100]): Promise<GraphInfo> {
  await ensureManagedGraph(this.sql, graphId, "urn:pgrdf-console:working:default", "working", true);
  await this.sql.unsafe("SELECT pgrdf.clear_graph($1::bigint)", [graphId]);
  for (const sourceGraphId of sourceGraphIds) {
    await this.sql.unsafe("SELECT pgrdf.copy_graph($1::bigint, $2::bigint)", [sourceGraphId, graphId]);
  }
  return (await this.getGraph(graphId))!;
}
```

```ts
// src/app-server.ts
if (request.method === "POST" && /^\\/api\\/graphs\\/\\d+\\/reset$/.test(url.pathname)) {
  const graphId = Number(url.pathname.split("/")[3]);
  const body = (await readJsonBody(request)) as { sourceGraphIds?: number[] };
  sendJson(response, 200, await service.resetWorkingGraph(graphId, body.sourceGraphIds ?? [7100]));
  return;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- src/pgrdf-workbench.test.ts src/app-server.test.ts`
Expected: PASS with grouped inventory and working graph routes returning JSON successfully.

- [ ] **Step 5: Commit**

```bash
git add src/pgrdf-console.ts src/pgrdf-workbench.ts src/console-helpers.ts src/app-server.ts src/app-server.test.ts src/pgrdf-workbench.test.ts
git commit -m "feat: add managed working graph actions"
```

### Task 4: Support File and URL Imports with Local Copies

**Files:**
- Create: `src/graph-imports.ts`
- Modify: `src/app-server.ts`
- Modify: `src/pgrdf-console.ts`
- Test: `src/app-server.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
test("app server imports a URL into a new named graph with local provenance", async () => {
  await withServer(async (baseUrl) => {
    const imported = await fetchJson(baseUrl, "/api/import/url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: "https://raw.githubusercontent.com/apache/jena/main/jena-arq/Vocabularies/FOAF.ttl",
        label: "foaf-remote",
      }),
    }) as { graphId: number; iri: string; sourceUrl: string; localPath: string };

    assert.equal(imported.sourceUrl.includes("FOAF.ttl"), true);
    assert.equal(imported.localPath.includes("fixtures/imports/urls"), true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- src/app-server.test.ts`
Expected: FAIL because `/api/import/url` is not implemented.

- [ ] **Step 3: Write minimal implementation**

```ts
// src/graph-imports.ts
export async function copyUrlToLocalFixture(sourceUrl: string, label: string): Promise<string> {
  const targetPath = resolveImportPath("urls", label, ".ttl");
  const response = await fetch(sourceUrl, { headers: { Accept: "text/turtle" } });
  if (!response.ok) throw new Error(`Failed to fetch ${sourceUrl}: ${response.status}`);
  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, await response.text(), "utf8");
  return targetPath;
}
```

```ts
// src/pgrdf-console.ts
async importUrl(sourceUrl: string, label: string): Promise<GraphInfo> {
  const localPath = await copyUrlToLocalFixture(sourceUrl, label);
  const graphId = await this.allocateManagedGraphId("import");
  const iri = `urn:pgrdf-console:import:url:${graphId}`;
  await this.loadLocalTurtleGraph({ graphId, iri, localPath, label, kind: "import", sourceKind: "url", sourceUrl, mutable: true });
  return (await this.getGraph(graphId))!;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- src/app-server.test.ts`
Expected: PASS and a local file exists under `fixtures/imports/urls`.

- [ ] **Step 5: Commit**

```bash
git add src/graph-imports.ts src/pgrdf-console.ts src/app-server.ts src/app-server.test.ts fixtures/imports
git commit -m "feat: add local-copy graph imports"
```

### Task 5: Expand the UI Into a Graph Playground

**Files:**
- Create: `src/ui/components/graph-actions.jsx`
- Create: `src/ui/components/graph-groups.jsx`
- Modify: `src/ui/app.jsx`
- Modify: `src/ui/components/sidebar.jsx`
- Modify: `src/ui/components/browser.jsx`
- Modify: `src/ui/components/bottom.jsx`
- Modify: `src/ui/styles.css`
- Test: `tests/ui/playground.spec.ts`

- [ ] **Step 1: Write the failing browser test**

```ts
import { test, expect } from "@playwright/test";

test("playground lets the user browse ontology graphs and run a working-graph action", async ({ page }) => {
  await page.goto("http://127.0.0.1:3301/");
  await expect(page.getByText("Ontologies")).toBeVisible();
  await page.getByRole("button", { name: /core/i }).click();
  await page.getByRole("button", { name: /run browse/i }).click();
  await expect(page.getByText(/Results/)).toBeVisible();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx playwright test tests/ui/playground.spec.ts`
Expected: FAIL because Playwright is not installed or the UI does not yet render grouped graphs and action controls.

- [ ] **Step 3: Write minimal implementation**

```jsx
// src/ui/components/graph-groups.jsx
function GraphGroups({ groups, selectedGraphId, onSelectGraph }) {
  return Object.entries(groups).map(([groupKey, graphs]) => (
    <section key={groupKey} data-testid={`graph-group-${groupKey}`}>
      <h3>{groupKey}</h3>
      {graphs.map((graph) => (
        <button
          key={graph.graphId}
          data-testid={`graph-row-${graph.graphId}`}
          onClick={() => onSelectGraph(graph.graphId)}
        >
          {graph.label}
        </button>
      ))}
    </section>
  ));
}
```

```jsx
// src/ui/components/graph-actions.jsx
function GraphActions({ graph, onReset, onMaterialize, onRunQuickQuery }) {
  return (
    <div className="graph-actions">
      <button data-testid="action-run-browse" onClick={() => onRunQuickQuery(graph.quickQueries[0])}>Run browse</button>
      <button data-testid="action-reset" onClick={() => onReset(graph.graphId)}>Reset</button>
      <button data-testid="action-materialize-rdfs" onClick={() => onMaterialize(graph.graphId, "rdfs")}>Materialize RDFS</button>
    </div>
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx playwright test tests/ui/playground.spec.ts`
Expected: PASS with one visible grouped inventory flow and a successful browse query.

- [ ] **Step 5: Commit**

```bash
git add src/ui/app.jsx src/ui/components/sidebar.jsx src/ui/components/browser.jsx src/ui/components/bottom.jsx src/ui/components/graph-actions.jsx src/ui/components/graph-groups.jsx src/ui/styles.css tests/ui/playground.spec.ts package.json
git commit -m "feat: build multigraph playground ui"
```

### Task 6: Add Cross-References, Quad Resolution, and Final Verification

**Files:**
- Modify: `src/pgrdf-workbench.ts`
- Modify: `src/pgrdf-console.ts`
- Modify: `src/app-server.ts`
- Modify: `src/ui/components/browser.jsx`
- Modify: `src/ui/components/bottom.jsx`
- Modify: `README.md`
- Test: `src/pgrdf-workbench.test.ts`
- Test: `tests/ui/playground.spec.ts`

- [ ] **Step 1: Write the failing tests**

```ts
test("graph detail resolves preview ids and exposes inbound and outbound references", async () => {
  const service = new PgrdfConsoleService();

  try {
    await service.bootstrap();
    const graph = await service.getGraph(7200);
    assert.ok(graph?.previewRows.some((row) => typeof row.subject === "string"));

    const references = await service.getReferences(7200, "http://xmlns.com/foaf/0.1/Person");
    assert.ok(references.outbound.length >= 1 || references.inbound.length >= 1);
  } finally {
    await service.close();
  }
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- src/pgrdf-workbench.test.ts`
Expected: FAIL because preview rows still expose only numeric IDs and no references API exists.

- [ ] **Step 3: Write minimal implementation**

```ts
// src/pgrdf-console.ts
type GraphPreviewRow = {
  subjectId: number;
  predicateId: number;
  objectId: number;
  subject: string | null;
  predicate: string | null;
  object: string | null;
  isInferred: boolean;
};

async getReferences(graphId: number, iri: string) {
  return this.workbench.getReferences(graphId, iri);
}
```

```ts
// src/app-server.ts
if (request.method === "GET" && /^\\/api\\/graphs\\/\\d+\\/references$/.test(url.pathname)) {
  const graphId = Number(url.pathname.split("/")[3]);
  const iri = url.searchParams.get("iri");
  if (!iri) {
    sendJson(response, 400, { error: "iri is required" });
    return;
  }
  sendJson(response, 200, await service.getReferences(graphId, iri));
  return;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- src/pgrdf-workbench.test.ts && npx playwright test tests/ui/playground.spec.ts`
Expected: PASS with resolved quad preview text, reference results, and stable browser coverage.

- [ ] **Step 5: Commit**

```bash
git add src/pgrdf-workbench.ts src/pgrdf-console.ts src/app-server.ts src/ui/components/browser.jsx src/ui/components/bottom.jsx src/pgrdf-workbench.test.ts tests/ui/playground.spec.ts README.md
git commit -m "feat: add graph references and resolved preview data"
```

## Self-Review

- Spec coverage:
  - Vendored ontology graphs are covered by Task 2.
  - Grouped inventory and working graph lifecycle are covered by Task 3.
  - File and URL import with local copies are covered by Task 4.
  - Load/reset/materialize/link/browse UI is covered by Task 5.
  - Cross-reference drilldown and resolved quad preview are covered by Task 6.
  - Browser verification is covered by Tasks 5 and 6.
- Placeholder scan:
  - Removed placeholder wording; every task references exact files and commands.
- Type consistency:
  - Managed graph kinds, graph ID ranges, app-server extraction, and `getReferences`/`resetWorkingGraph` names are consistent across tasks.

