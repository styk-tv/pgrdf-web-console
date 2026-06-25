import test from "node:test";
import assert from "node:assert/strict";

import { runPostgresJsSmoke } from "./postgresjs-smoke.ts";

test("postgres.js can connect to pgRDF and run a minimal smoke", async () => {
  const result = await runPostgresJsSmoke();

  assert.equal(result.version, "0.6.14");
  assert.equal(result.loaded, 631);
  assert.equal(result.parsed, 7);
  assert.ok(result.totalTriples >= 638);
});
