import { test, expect } from "@playwright/test";

const APP_URL = "http://127.0.0.1:3301/";

test("playground groups ontology graphs and runs a browse query", async ({ page }) => {
  await page.goto(APP_URL);
  const rail = page.locator(".progression-rail");
  const bottomTabs = page.locator(".bottom-tabs");

  await expect(page.getByText("Ontologies")).toBeVisible();
  await page.getByTitle("https://conceptkernel.org/ontology/v3.7/core.ttl").click();
  await rail.getByRole("button", { name: "Run browse", exact: true }).click();

  await expect(page.getByText("Results")).toBeVisible();
  await expect(page.getByText("Raw quad preview")).toBeVisible();
  await page.getByText("generated SQL").click();
  await expect(page.getByText(/SELECT/i).first()).toBeVisible();
  await page.getByText("Status", { exact: true }).click();
  await expect(page.getByText(/rows:/i)).toBeVisible();
  await bottomTabs.getByText("SPARQL", { exact: true }).click();
  await expect(page.locator("textarea.editor-textarea")).toBeVisible();

  await page.getByTitle("http://example.org/demo/inferred").click();
  await page.getByRole("button", { name: "Materialize RDFS" }).click();
  await expect(page.getByText(/materialized rdfs/i)).toBeVisible();
});

test("playground drills from preview rows into graph references", async ({ page }) => {
  await page.goto(APP_URL);

  await expect(page.getByText("Raw quad preview")).toBeVisible();
  await page.getByRole("button", { name: "Inspect http://example.org/bob" }).first().click();

  const inspector = page.locator(".reference-shell");

  await expect(page.getByText("Reference inspector")).toBeVisible();
  await expect(page.locator(".reference-summary")).toHaveText("http://example.org/bob");
  await expect(page.getByText("Outbound references")).toBeVisible();
  await expect(page.getByText("Inbound references")).toBeVisible();
  await expect(
    inspector.getByRole("row", { name: "Inspect http://xmlns.com/foaf/0.1/name Bob" }),
  ).toBeVisible();
  await expect(
    inspector.getByRole("row", { name: "Inspect http://example.org/alice Inspect http://xmlns.com/foaf/0.1/knows" }),
  ).toBeVisible();
});
