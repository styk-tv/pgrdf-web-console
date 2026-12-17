import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS, PREFS_KEY, clean, readPrefs, writePrefs } from "../src/graph/prefs.js";

const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
};

test("nothing stored gives the defaults; reduced motion starts still", () => {
  assert.deepEqual(clean(null), DEFAULTS);
  assert.equal(clean(null, true).motion, "still");
  assert.equal(clean({ motion: "brisk" }, true).motion, "brisk");
});

test("values out of range or unknown fall back", () => {
  const p = clean({ spacing: 9, motion: "wild", wheel: "sideways", labels: "yes", imports: false });
  assert.equal(p.spacing, 2.2);
  assert.equal(p.motion, "calm");
  assert.equal(p.wheel, "auto");
  assert.equal(p.labels, true);
  assert.equal(p.imports, false);
  assert.equal(clean({ spacing: 0.1 }).spacing, 0.6);
  assert.equal(clean({ spacing: 1.33 }).spacing, 1.3);
});

test("preferences round-trip through the store, and a broken value is ignored", () => {
  const s = memory();
  writePrefs({ ...DEFAULTS, spacing: 1.6, wheel: "zoom", grid: false }, s);
  const p = readPrefs(s);
  assert.equal(p.spacing, 1.6);
  assert.equal(p.wheel, "zoom");
  assert.equal(p.grid, false);
  s.m.set(PREFS_KEY, "{not json");
  assert.equal(readPrefs(s).spacing, 1);
  // A store that throws does not break anything.
  const bad = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("full"); } };
  assert.equal(readPrefs(bad).spacing, 1);
  writePrefs(DEFAULTS, bad);
});

test('an updater function is never stored as if it were the prefs', async () => {
  const { clean, DEFAULTS } = await import('../src/graph/prefs.js');
  // clean() of a function falls back to the defaults: callers must resolve updaters first.
  assert.deepEqual(clean(() => ({ spacing: 2 })), { ...DEFAULTS });
  assert.equal(clean({ ...DEFAULTS, schemaView: 'lists', spacing: 1.7 }).schemaView, 'lists');
  assert.equal(clean({ schemaView: 'nonsense' }).schemaView, 'map');
});
