# pgRDF Workbench Shell Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a calmer, bookmarkable pgRDF workbench shell with hybrid modes, panel toggles, persisted layout preferences, lightweight client-side navigation, progression actions, and copyable code blocks without breaking the current graph playground.

**Architecture:** Keep the existing static React shell and API surface, but split shell concerns from query-editor concerns. Introduce a dedicated shell state module, move reference inspection into a true right-side panel, and layer responsive behavior, URL state, progression actions, and code-card affordances on top of the current graph and query flows instead of replacing them.

**Tech Stack:** React 18 UMD + Babel in the browser, static JSX modules loaded by `src/ui/index.html`, existing Node server routes, Playwright browser tests, `localStorage`, browser history API

---

## Execution Notes

- Start the app server before running any Playwright command in this plan: `npm run app`
- This repository may already be dirty. Use focused `git diff -- <paths>` checkpoints after each task. Only commit if the user explicitly asks or you are executing from an isolated clean worktree.
- Keep shell mode names separate from the existing query/editor mode. Use `shellMode` for `browse|compose|inspect` and rename the current `mode` state to something explicit such as `surfaceMode`.

## File Map

- Create: `src/ui/workbench-state.jsx`
- Create: `src/ui/components/workbench-shell.jsx`
- Create: `src/ui/components/progression-rail.jsx`
- Create: `src/ui/components/code-block-card.jsx`
- Modify: `src/ui/index.html`
- Modify: `src/ui/app.jsx`
- Modify: `src/ui/components/topbar.jsx`
- Modify: `src/ui/components/sidebar.jsx`
- Modify: `src/ui/components/browser.jsx`
- Modify: `src/ui/components/bottom.jsx`
- Modify: `src/ui/styles.css`
- Create: `tests/ui/workbench-shell.spec.ts`
- Modify: `tests/ui/playground.spec.ts`

### Task 1: Establish Shell State, Separate Modes, and Expose Real Shell Panels

**Files:**
- Create: `src/ui/workbench-state.jsx`
- Modify: `src/ui/index.html`
- Modify: `src/ui/app.jsx`
- Modify: `src/ui/components/browser.jsx`
- Modify: `src/ui/components/bottom.jsx`
- Modify: `src/ui/styles.css`
- Test: `tests/ui/workbench-shell.spec.ts`

- [ ] **Step 1: Write the failing browser test**

```ts
import { test, expect } from "@playwright/test";

const APP_URL = "http://127.0.0.1:3301/";

test("workbench shell restores persisted shell mode and panel visibility from localStorage", async ({ page }) => {
  await page.goto(APP_URL);

  await page.evaluate(() => {
    localStorage.setItem(
      "pgrdf.workbench.shell.v1",
      JSON.stringify({
        shellMode: "compose",
        panels: { left: true, right: false, bottom: true },
        panelOverrides: { right: false },
        sizes: { left: 260, right: 320, bottom: 280 },
      }),
    );
  });

  await page.reload();

  await expect(page.locator("[data-shell-mode='compose']")).toBeVisible();
  await expect(page.locator("[data-panel='left']")).toBeVisible();
  await expect(page.locator("[data-panel='right']")).toBeHidden();
  await expect(page.locator("[data-panel='bottom']")).toBeVisible();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx playwright test tests/ui/workbench-shell.spec.ts`
Expected: FAIL because the app does not expose shell mode markers, persisted shell state, or a dedicated right-side panel yet.

- [ ] **Step 3: Write minimal implementation**

Create `src/ui/workbench-state.jsx` with normalized shell layout helpers:

```jsx
const STORAGE_KEY = "pgrdf.workbench.shell.v1";

const DEFAULT_SHELL_LAYOUT = {
  shellMode: "browse",
  panels: { left: true, right: true, bottom: true },
  panelOverrides: {},
  sizes: { left: 260, right: 360, bottom: 280 },
};

const MODE_PRESETS = {
  browse: { left: true, right: true, bottom: true },
  compose: { left: true, right: false, bottom: true },
  inspect: { left: false, right: true, bottom: true },
};

function normalizeLayout(raw = {}) {
  return {
    ...DEFAULT_SHELL_LAYOUT,
    ...raw,
    panels: { ...DEFAULT_SHELL_LAYOUT.panels, ...(raw.panels || {}) },
    panelOverrides: { ...(raw.panelOverrides || {}) },
    sizes: { ...DEFAULT_SHELL_LAYOUT.sizes, ...(raw.sizes || {}) },
  };
}

function readStoredLayout() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? normalizeLayout(JSON.parse(raw)) : DEFAULT_SHELL_LAYOUT;
  } catch {
    return DEFAULT_SHELL_LAYOUT;
  }
}

function writeStoredLayout(layout) {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(normalizeLayout(layout)));
}

window.WorkbenchState = {
  STORAGE_KEY,
  DEFAULT_SHELL_LAYOUT,
  MODE_PRESETS,
  normalizeLayout,
  readStoredLayout,
  writeStoredLayout,
};
```

Update `src/ui/index.html` only with modules that exist in this task:

```html
const mods = [
  "data.jsx", "tweaks-panel.jsx",
  "components/topbar.jsx", "components/sidebar.jsx", "components/canvas.jsx",
  "components/bottom.jsx", "components/browser.jsx", "workbench-state.jsx", "app.jsx"
];
```

Update `src/ui/app.jsx` so it:

- reads `window.WorkbenchState.readStoredLayout()` once during boot
- stores `shellMode` separately from the current query/editor mode
- renames the current `mode` state to an explicit `surfaceMode`
- renders explicit shell regions with `data-panel="left|center|right|bottom"`
- moves focus/reference state up from `GraphDetailView` so the right inspector can become a real panel
- writes normalized shell layout back to `localStorage` in an effect

Use an app shell shape like:

```jsx
const storedLayout = window.WorkbenchState.readStoredLayout();
const [shellLayout, setShellLayout] = useStateA(storedLayout);
const [shellMode, setShellMode] = useStateA(storedLayout.shellMode);
const [surfaceMode, setSurfaceMode] = useStateA("visual");
const [focusIri, setFocusIri] = useStateA(null);

return (
  <div className="app">
    <TopBar ... />
    <SubBar surfaceMode={surfaceMode} setSurfaceMode={handleSurfaceModeChange} ... />
    <div className="app-shell" data-shell-mode={shellMode}>
      <aside data-panel="left" hidden={!shellLayout.panels.left}>...</aside>
      <section data-panel="center">...</section>
      <aside data-panel="right" hidden={!shellLayout.panels.right}>...</aside>
      <div data-panel="bottom" hidden={!shellLayout.panels.bottom}>...</div>
    </div>
  </div>
);
```

Update `src/ui/components/browser.jsx` to extract the current reference inspector into a reusable component:

```jsx
function ReferenceInspector({ graph, focusIri, references, loading, error, onInspect }) {
  // reuse the existing reference-shell markup here
}

function GraphDetailView({ graph, focusIri, onInspectReference, ...rest }) {
  // keep graph summary, quick queries, raw preview, and status in center
  // remove the embedded reference-shell from this component
}

window.GraphDetailView = GraphDetailView;
window.ReferenceInspector = ReferenceInspector;
```

Update `src/ui/components/bottom.jsx` to accept shell-driven visibility and height without assuming it owns layout:

```jsx
function BottomPanel({ ..., height, hidden = false }) {
  if (hidden) {
    return <div className="bottom" data-collapsed="true" style={{ height: 40 }}>...</div>;
  }

  return <div className="bottom" style={{ height }}>...</div>;
}
```

Add the minimum CSS needed for `.app-shell` and hidden shell regions so the test can target them.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx playwright test tests/ui/workbench-shell.spec.ts`
Expected: PASS for reading persisted shell layout and exposing stable shell panel markers.

- [ ] **Step 5: Checkpoint the focused diff**

Run: `git diff -- src/ui/index.html src/ui/workbench-state.jsx src/ui/app.jsx src/ui/components/browser.jsx src/ui/components/bottom.jsx src/ui/styles.css tests/ui/workbench-shell.spec.ts`
Expected: diff only shows shell layout extraction, separate shell mode state, and the new right inspector panel boundary.

### Task 2: Add Hybrid Mode Presets and Manual Panel Toggle Chrome

**Files:**
- Create: `src/ui/components/workbench-shell.jsx`
- Modify: `src/ui/index.html`
- Modify: `src/ui/app.jsx`
- Modify: `src/ui/components/topbar.jsx`
- Modify: `src/ui/styles.css`
- Test: `tests/ui/workbench-shell.spec.ts`

- [ ] **Step 1: Write the failing browser test**

```ts
test("workbench shell exposes mode presets and manual panel toggles", async ({ page }) => {
  await page.goto(APP_URL);

  await expect(page.getByRole("button", { name: "Browse", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Compose", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Inspect", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Inspect", exact: true }).click();
  await expect(page.locator("[data-shell-mode='inspect']")).toBeVisible();
  await expect(page.locator("[data-panel='right']")).toBeVisible();

  await page.getByRole("button", { name: "Browse", exact: true }).click();
  await page.getByRole("button", { name: "Toggle left panel" }).click();
  await expect(page.locator("[data-panel='left']")).toBeHidden();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx playwright test tests/ui/workbench-shell.spec.ts`
Expected: FAIL because the new shell state exists, but no visible shell controls drive it yet.

- [ ] **Step 3: Write minimal implementation**

Create `src/ui/components/workbench-shell.jsx`:

```jsx
function WorkbenchShell({ shellMode, panels, onSelectMode, onTogglePanel }) {
  const MODES = ["browse", "compose", "inspect"];

  return (
    <div className="workbench-shell">
      <div className="mode-strip" role="tablist" aria-label="Workbench modes">
        {MODES.map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={shellMode === mode ? "true" : "false"}
            onClick={() => onSelectMode(mode)}
          >
            {mode[0].toUpperCase() + mode.slice(1)}
          </button>
        ))}
      </div>
      <div className="panel-strip">
        <button type="button" aria-label="Toggle left panel" onClick={() => onTogglePanel("left")}>Left</button>
        <button type="button" aria-label="Toggle inspector" onClick={() => onTogglePanel("right")}>Inspector</button>
        <button type="button" aria-label="Toggle bottom tray" onClick={() => onTogglePanel("bottom")}>Bottom</button>
      </div>
    </div>
  );
}

window.WorkbenchShell = WorkbenchShell;
```

Update `src/ui/index.html` to load the new component after `workbench-state.jsx`:

```html
"components/bottom.jsx", "components/browser.jsx", "workbench-state.jsx",
"components/workbench-shell.jsx", "app.jsx"
```

Update `src/ui/app.jsx` so shell mode presets and manual overrides remain separate:

```jsx
function handleShellModeChange(nextMode) {
  const preset = window.WorkbenchState.MODE_PRESETS[nextMode] || window.WorkbenchState.MODE_PRESETS.browse;

  setShellMode(nextMode);
  setShellLayout((current) => ({
    ...current,
    shellMode: nextMode,
    panels: {
      ...current.panels,
      ...preset,
    },
  }));
}

function togglePanel(panelKey) {
  setShellLayout((current) => {
    return {
      ...current,
      panels: {
        ...current.panels,
        [panelKey]: !(current.panels?.[panelKey] ?? true),
      },
    }
  });
}
```

Render `WorkbenchShell` between the top bar and the existing `SubBar`, and rename `SubBar` props in `src/ui/components/topbar.jsx` from `mode/setMode` to `surfaceMode/setSurfaceMode` so shell mode and query/editor mode are not conflated.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx playwright test tests/ui/workbench-shell.spec.ts`
Expected: PASS for visible shell controls, shell mode changes, and manual panel toggles.

- [ ] **Step 5: Checkpoint the focused diff**

Run: `git diff -- src/ui/index.html src/ui/components/workbench-shell.jsx src/ui/app.jsx src/ui/components/topbar.jsx src/ui/styles.css tests/ui/workbench-shell.spec.ts`
Expected: diff shows shell controls, mode preset resolution, and the `surfaceMode` rename without touching unrelated server files.

### Task 3: Enforce Center-Anchored Responsive Behavior and Tray Compaction

**Files:**
- Modify: `src/ui/index.html`
- Modify: `src/ui/app.jsx`
- Modify: `src/ui/components/bottom.jsx`
- Modify: `src/ui/styles.css`
- Test: `tests/ui/workbench-shell.spec.ts`

- [ ] **Step 1: Write the failing browser test**

```ts
test("narrow layout keeps the center visible and collapses the inspector first", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto(APP_URL);

  await expect(page.locator("[data-panel='center']")).toBeVisible();
  await expect(page.locator("[data-panel='right']")).toBeHidden();
  await expect(page.locator("[data-panel='bottom']")).toBeVisible();
  await expect(page.getByRole("button", { name: "Toggle inspector" })).toBeVisible();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx playwright test tests/ui/workbench-shell.spec.ts`
Expected: FAIL because the current shell does not derive panel visibility from viewport width yet.

- [ ] **Step 3: Write minimal implementation**

Update `src/ui/index.html` to use a real responsive viewport:

```html
<meta name="viewport" content="width=device-width, initial-scale=1"/>
```

In `src/ui/app.jsx`, derive effective panel visibility from viewport width without mutating the stored preferences:

```jsx
function deriveResponsivePanels(panels, width) {
  if (width <= 960) {
    return { ...panels, left: false, right: false };
  }

  if (width <= 1180) {
    return { ...panels, right: false };
  }

  return panels;
}
```

Track viewport width with a resize effect, then compute:

```jsx
const responsivePanels = deriveResponsivePanels(resolvedPanels, viewportWidth);
const bottomCollapsed = viewportWidth <= 1180 && shellMode !== "compose";
```

Update `src/ui/components/bottom.jsx` so collapsed tray mode keeps only the tab strip and status alive:

```jsx
function BottomPanel({ ..., collapsed = false }) {
  return (
    <div className="bottom" data-collapsed={collapsed ? "true" : "false"} style={{ height: collapsed ? 40 : height }}>
      <div className="bottom-tabs">...</div>
      {!collapsed && <div className="bottom-body">...</div>}
    </div>
  );
}
```

Update `src/ui/styles.css` so the center column is always the primary surface:

```css
.app-shell {
  display: grid;
  grid-template-columns: var(--left-w, 260px) minmax(0, 1fr) var(--right-w, 360px);
  grid-template-rows: minmax(0, 1fr) auto;
  grid-template-areas:
    "left center right"
    "left bottom right";
}

.app-shell[data-right-open="false"] {
  grid-template-columns: var(--left-w, 260px) minmax(0, 1fr);
  grid-template-areas:
    "left center"
    "left bottom";
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx playwright test tests/ui/workbench-shell.spec.ts`
Expected: PASS for auto-collapsing the inspector first while keeping the center workspace and bottom tray accessible.

- [ ] **Step 5: Checkpoint the focused diff**

Run: `git diff -- src/ui/index.html src/ui/app.jsx src/ui/components/bottom.jsx src/ui/styles.css tests/ui/workbench-shell.spec.ts`
Expected: diff only adds responsive collapse logic, tray compaction, and the corrected viewport meta tag.

### Task 4: Add Lightweight URL Navigation and Browser History Restore

**Files:**
- Modify: `src/ui/workbench-state.jsx`
- Modify: `src/ui/app.jsx`
- Modify: `src/ui/components/sidebar.jsx`
- Modify: `src/ui/components/browser.jsx`
- Modify: `src/ui/components/topbar.jsx`
- Test: `tests/ui/workbench-shell.spec.ts`

- [ ] **Step 1: Write the failing browser test**

```ts
test("graph and focus restore from URL state and browser history", async ({ page }) => {
  await page.goto(APP_URL);

  await page.getByTitle("http://example.org/demo/data").click();
  await page.getByRole("button", { name: "Inspect http://example.org/bob" }).first().click();

  await expect(page).toHaveURL(/graph=7100/);
  await expect(page).toHaveURL(/focus=http%3A%2F%2Fexample.org%2Fbob/);

  await page.reload();
  await expect(page.locator(".reference-summary")).toHaveText("http://example.org/bob");

  await page.goBack();
  await expect(page.locator(".reference-summary")).not.toHaveText("http://example.org/bob");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx playwright test tests/ui/workbench-shell.spec.ts`
Expected: FAIL because graph selection and reference focus are not mirrored into URL state today.

- [ ] **Step 3: Write minimal implementation**

Extend `src/ui/workbench-state.jsx` with URL helpers:

```jsx
function readUrlState() {
  const params = new URLSearchParams(window.location.search);
  return {
    graphId: params.get("graph") ? Number(params.get("graph")) : null,
    focus: params.get("focus"),
    shellMode: params.get("mode"),
  };
}

function writeUrlState(next, { replace = false } = {}) {
  const params = new URLSearchParams(window.location.search);

  next.graphId != null ? params.set("graph", String(next.graphId)) : params.delete("graph");
  next.focus ? params.set("focus", next.focus) : params.delete("focus");
  next.shellMode && next.shellMode !== DEFAULT_SHELL_LAYOUT.shellMode
    ? params.set("mode", next.shellMode)
    : params.delete("mode");

  const method = replace ? "replaceState" : "pushState";
  window.history[method](next, "", `${window.location.pathname}?${params.toString()}`);
}
```

Update `src/ui/app.jsx` so:

- initial boot reads URL state before falling back to `body.selectedGraphId`
- graph selection writes `graph`
- inspected resource selection writes `focus`
- shell mode writes `mode` only when it differs from the default shell mode
- `popstate` restores graph and focus without a full page reload

Thread the lifted focus handler through `src/ui/components/sidebar.jsx` and `src/ui/components/browser.jsx` so every inspector click uses the same `onInspectReference` path.

Update `src/ui/components/topbar.jsx` so the breadcrumb/path line can show `shellMode / graph / focus` without conflating it with the query/editor tabs.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx playwright test tests/ui/workbench-shell.spec.ts`
Expected: PASS for reload persistence and browser history restoration of graph and reference focus.

- [ ] **Step 5: Checkpoint the focused diff**

Run: `git diff -- src/ui/workbench-state.jsx src/ui/app.jsx src/ui/components/sidebar.jsx src/ui/components/browser.jsx src/ui/components/topbar.jsx tests/ui/workbench-shell.spec.ts`
Expected: diff only adds URL read/write helpers, lifted focus wiring, and history restoration logic.

### Task 5: Add a Contextual Progression Rail and Deterministic Snippet Generation

**Files:**
- Create: `src/ui/components/progression-rail.jsx`
- Modify: `src/ui/index.html`
- Modify: `src/ui/app.jsx`
- Modify: `src/ui/styles.css`
- Modify: `tests/ui/playground.spec.ts`
- Test: `tests/ui/workbench-shell.spec.ts`

- [ ] **Step 1: Write the failing browser test**

```ts
test("selected graph and inspected resource expose progression actions", async ({ page }) => {
  await page.goto(APP_URL);

  const rail = page.locator(".progression-rail");

  await expect(rail.getByText("Next actions")).toBeVisible();
  await expect(rail.getByRole("button", { name: "Run browse", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Inspect http://example.org/bob" }).first().click();
  await expect(rail.getByRole("button", { name: "Describe", exact: true })).toBeVisible();
  await expect(rail.getByRole("button", { name: "Copy SPARQL", exact: true })).toBeVisible();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx playwright test tests/ui/workbench-shell.spec.ts tests/ui/playground.spec.ts`
Expected: FAIL because there is no progression rail or context-driven action strip yet.

- [ ] **Step 3: Write minimal implementation**

Create `src/ui/components/progression-rail.jsx`:

```jsx
function buildProgressionActions({ graph, focusIri, quickQueries }) {
  if (focusIri) {
    const describeSparql = `DESCRIBE <${focusIri}>`;
    return [
      { key: "describe", label: "Describe", kind: "run-query", sparql: describeSparql },
      { key: "copy-sparql", label: "Copy SPARQL", kind: "copy-query", sparql: describeSparql },
    ];
  }

  return [
    ...(quickQueries || []).slice(0, 3).map((query, index) => ({
      key: query.key,
      label: index === 0 ? "Run browse" : query.label,
      kind: "run-query",
      sparql: query.sparql,
    })),
    ...(graph?.kind === "working"
      ? [{ key: "materialize-rdfs", label: "Materialize RDFS", kind: "materialize", profile: "rdfs" }]
      : []),
  ];
}

function ProgressionRail({ actions, onAction }) {
  return (
    <div className="progression-rail">
      <div className="progression-head">Next actions</div>
      <div className="progression-actions">
        {actions.map((action) => (
          <button key={action.key} type="button" onClick={() => onAction(action)}>
            {action.label}
          </button>
        ))}
      </div>
    </div>
  );
}

window.ProgressionRail = ProgressionRail;
window.buildProgressionActions = buildProgressionActions;
```

Update `src/ui/index.html` to load the new module.

Update `src/ui/app.jsx` so:

- the active graph/focus produces `progressionActions`
- the app can either run a query immediately, copy generated SPARQL, or trigger materialization
- generated SPARQL snippets are stored in one place for the later code-card task

Render the rail near the top of the center surface, above `GraphDetailView`, and update `tests/ui/playground.spec.ts` to keep covering the current browse flow through the new shell.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx playwright test tests/ui/workbench-shell.spec.ts tests/ui/playground.spec.ts`
Expected: PASS for progression-action visibility and basic action handling.

- [ ] **Step 5: Checkpoint the focused diff**

Run: `git diff -- src/ui/index.html src/ui/components/progression-rail.jsx src/ui/app.jsx src/ui/components/browser.jsx src/ui/components/sidebar.jsx src/ui/styles.css tests/ui/workbench-shell.spec.ts tests/ui/playground.spec.ts`
Expected: diff only shows the progression rail, deterministic action mapping, and matching UI-test updates.

### Task 6: Add Reusable Code Block Cards and Shared Copy/Use Flows

**Files:**
- Create: `src/ui/components/code-block-card.jsx`
- Modify: `src/ui/index.html`
- Modify: `src/ui/app.jsx`
- Modify: `src/ui/components/bottom.jsx`
- Modify: `src/ui/styles.css`
- Test: `tests/ui/workbench-shell.spec.ts`

- [ ] **Step 1: Write the failing browser test**

```ts
test("generated code blocks support copy and use flows", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(APP_URL);

  await page.getByRole("button", { name: "Inspect http://example.org/bob" }).first().click();
  await page.locator(".progression-rail").getByRole("button", { name: "Describe", exact: true }).click();

  const card = page.locator(".code-block-card").first();

  await card.getByRole("button", { name: "Copy SPARQL", exact: true }).click();

  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  expect(clipboard).toContain("DESCRIBE <http://example.org/bob>");

  await card.getByRole("button", { name: "Use query", exact: true }).click();
  await expect(page.locator("textarea.editor-textarea")).toContainText("DESCRIBE <http://example.org/bob>");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx playwright test tests/ui/workbench-shell.spec.ts`
Expected: FAIL because generated snippets and SQL are not presented as reusable code cards yet.

- [ ] **Step 3: Write minimal implementation**

Create `src/ui/components/code-block-card.jsx`:

```jsx
function CodeBlockCard({ title, description, language, value, onUse, onRun, onCopy }) {
  return (
    <section className="code-block-card">
      <div className="code-block-head">
        <div>
          <div className="code-block-title">{title}</div>
          <div className="code-block-description">{description}</div>
        </div>
        <span className="code-block-lang">{language}</span>
      </div>
      <pre className="code-block-body"><code>{value}</code></pre>
      <div className="code-block-actions">
        {onUse && <button type="button" onClick={onUse}>Use query</button>}
        {onRun && <button type="button" onClick={onRun}>Run</button>}
        <button type="button" onClick={() => onCopy(value)}>Copy {language}</button>
      </div>
    </section>
  );
}

window.CodeBlockCard = CodeBlockCard;
```

Update `src/ui/index.html` to load the new component.

Update `src/ui/app.jsx` with one shared clipboard helper and one shared `generatedSnippet` object:

```jsx
const [generatedSnippet, setGeneratedSnippet] = useStateA(null);

async function copyToClipboard(value) {
  if (!value) return;
  await navigator.clipboard?.writeText(value);
}
```

Update `src/ui/app.jsx` so progression-generated SPARQL snippets render as `CodeBlockCard` in the center shell, and update `src/ui/components/bottom.jsx` so the SQL tab shows a `CodeBlockCard` instead of the old read-only SQL viewer.

Use the card actions to wire:

- `Use query` -> load generated SPARQL into the editor and switch the bottom tab to `sparql`
- `Run` -> load generated SPARQL, execute it, and switch to `results`
- `Copy SPARQL` / `Copy SQL` -> shared clipboard helper

- [ ] **Step 4: Run test to verify it passes**

Run: `npx playwright test tests/ui/workbench-shell.spec.ts`
Expected: PASS for copy and use flows on generated SPARQL cards.

- [ ] **Step 5: Checkpoint the focused diff**

Run: `git diff -- src/ui/index.html src/ui/components/code-block-card.jsx src/ui/app.jsx src/ui/components/bottom.jsx src/ui/components/browser.jsx src/ui/styles.css tests/ui/workbench-shell.spec.ts`
Expected: diff only shows reusable code-card UI, shared clipboard wiring, and generated snippet actions.

## Self-Review

### Spec coverage

- Hybrid shell: covered by Tasks 1-2.
- `localStorage` persistence: covered by Tasks 1-2.
- Center-anchored responsive behavior: covered by Task 3.
- Bookmarkable navigation: covered by Task 4.
- Progression rail and autoqueries: covered by Task 5.
- Copyable code blocks: covered by Task 6.
- Browser-test verification: covered across Tasks 1-6.

No shell-level spec requirements are currently uncovered.

### Placeholder scan

- No `TODO`, `TBD`, or "implement later" placeholders remain.
- Every task names exact files and verification commands.
- Each task ends with a focused diff checkpoint instead of a mandatory commit because this repository may already be dirty during execution.

### Type consistency

- Shell mode names remain `browse`, `compose`, and `inspect`.
- The existing query/editor mode is explicitly renamed to `surfaceMode` so it does not conflict with shell mode.
- Panel keys remain `left`, `right`, and `bottom`.
- URL state uses `graph`, `focus`, and `mode`.
- Generated snippet actions consistently use `sparql` payloads and `kind` discriminators.

No naming contradictions remain in this plan.
