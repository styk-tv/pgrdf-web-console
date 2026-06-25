import { test, expect } from "@playwright/test";

import { resolveUiVersion } from "../../src/ui-version.ts";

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

test("workbench shell exposes mode presets and manual panel toggles", async ({ page }) => {
  await page.goto(APP_URL);

  const expectedUiVersion = await resolveUiVersion();
  const topBar = page.locator(".head");
  const panelButtons = page.locator(".panel-strip button");
  const panelIcons = page.locator(".panel-strip .panel-icon");
  const readPanelIconColors = () =>
    panelIcons.evaluateAll((icons) => icons.map((icon) => getComputedStyle(icon).color));
  const expectUniformGrayIcons = (colors) => {
    expect(new Set(colors).size).toBe(1);
    colors.forEach((color) => {
      const match = color.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
      expect(match).not.toBeNull();
      expect(match?.[1]).toBe(match?.[2]);
      expect(match?.[2]).toBe(match?.[3]);
    });
  };

  await expect(topBar.getByRole("button", { name: /^Run/ })).toBeVisible();
  await expect(topBar.getByRole("button", { name: "Copy query" })).toHaveCount(0);
  await expect(topBar.getByRole("button", { name: "SQL" })).toHaveCount(0);
  expect(expectedUiVersion).not.toBeNull();
  await expect(topBar.getByText(`pgRDF.Web v${expectedUiVersion}`, { exact: true })).toBeVisible();

  await expect(page.getByRole("button", { name: "Browse", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Compose", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Inspect", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Explorer", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "SPARQL", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "SQL", exact: true })).toBeVisible();
  await expect(panelButtons).toHaveText(["Left", "Bottom", "Inspector"]);
  expectUniformGrayIcons(await readPanelIconColors());

  await page.getByRole("button", { name: "Inspect", exact: true }).click();
  await expect(page.locator("[data-shell-mode='inspect']")).toBeVisible();
  await expect(page.locator("[data-panel='right']")).toBeVisible();
  expectUniformGrayIcons(await readPanelIconColors());

  await page.getByRole("button", { name: "Browse", exact: true }).click();
  await page.getByRole("button", { name: "Toggle left panel" }).click();
  await expect(page.locator("[data-panel='left']")).toBeHidden();
});

test("narrow layout keeps the center visible and collapses the inspector first", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto(APP_URL);

  await expect(page.locator("[data-panel='center']")).toBeVisible();
  await expect(page.locator("[data-panel='right']")).toBeHidden();
  await expect(page.locator("[data-panel='bottom']")).toBeVisible();
  await expect(page.getByRole("button", { name: "Toggle inspector" })).toBeVisible();
});

test("compose mode keeps the center workspace scrollable when content exceeds the fold", async ({ page }) => {
  await page.setViewportSize({ width: 1344, height: 768 });
  await page.goto(`${APP_URL}?graph=7200&mode=compose`);

  const center = page.locator("[data-panel='center']");
  const clippedSection = page.getByText("Selected graph scope", { exact: true });

  await expect(center).toBeVisible();
  await expect(page.getByRole("heading", { name: "core.ttl" })).toBeVisible();
  await expect(clippedSection).not.toBeInViewport();

  await center.hover();
  await page.mouse.wheel(0, 600);

  await expect.poll(async () => center.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  await expect(clippedSection).toBeInViewport();
});

test("bottom results rows settle below the sticky header when scrolled", async ({ page }) => {
  await page.setViewportSize({ width: 1311, height: 759 });
  await page.goto(`${APP_URL}?graph=7202&mode=compose`);

  const results = page.locator(".results");

  await expect(results).toBeVisible();
  await results.evaluate((node) => {
    node.scrollBy({ top: 300, behavior: "instant" });
  });

  const readGeometry = async () => page.evaluate(() => {
    const resultsNode = document.querySelector(".results");
    const headerCell = document.querySelector(".results thead th");
    const rows = Array.from(document.querySelectorAll(".results tbody tr"));

    if (!resultsNode || !headerCell) {
      return null;
    }

    const headerRect = headerCell.getBoundingClientRect();
    const resultsRect = resultsNode.getBoundingClientRect();
    const firstRowBelowHeader = rows
      .map((row, index) => ({
        index: index + 1,
        top: row.getBoundingClientRect().top,
        bottom: row.getBoundingClientRect().bottom,
      }))
      .find((row) => row.bottom > headerRect.bottom + 0.5 && row.top < resultsRect.bottom);

    return {
      headerBottom: headerRect.bottom,
      scrollTop: resultsNode.scrollTop,
      firstRowBelowHeader,
    };
  });

  await expect
    .poll(async () => {
      const geometry = await readGeometry();

      if (!geometry?.firstRowBelowHeader) {
        return Number.POSITIVE_INFINITY;
      }

      return Math.abs(geometry.firstRowBelowHeader.top - geometry.headerBottom);
    })
    .toBeLessThanOrEqual(1);

  const geometry = await readGeometry();

  expect(geometry).not.toBeNull();
  expect(geometry?.scrollTop ?? 0).toBeGreaterThan(0);
  expect(geometry?.firstRowBelowHeader).not.toBeUndefined();
  expect(Math.abs((geometry?.firstRowBelowHeader?.top ?? 0) - (geometry?.headerBottom ?? 0))).toBeLessThanOrEqual(1);
});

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

test("selected graph and inspected resource expose progression actions", async ({ page }) => {
  await page.goto(APP_URL);

  const rail = page.locator(".progression-rail");

  await expect(rail.getByText("Actions", { exact: true })).toBeVisible();
  await expect(rail.getByRole("button", { name: "Run browse", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Inspect http://example.org/bob" }).first().click();
  await expect(rail.getByRole("button", { name: "Describe", exact: true })).toBeVisible();
  await expect(rail.getByRole("button", { name: "Copy SPARQL", exact: true })).toBeVisible();
});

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
