import { test } from "node:test";
import assert from "node:assert/strict";
import { isolate, sectionIds, widen, SECTION_HOPS } from "../src/graph/section.js";

// a — b — c — d, and e on its own branch from a.
const model = {
  key: "m",
  nodes: ["a", "b", "c", "d", "e"].map((id) => ({ id })),
  edges: [
    { id: "ab", from: "a", to: "b" },
    { id: "cb", from: "c", to: "b" },
    { id: "cd", from: "c", to: "d" },
    { id: "ae", from: "a", to: "e" },
  ],
};

test("a section is its seeds and what lies within some hops, either way along a link", () => {
  assert.deepEqual([...sectionIds(model, ["b"], 1)].sort(), ["a", "b", "c"]);
  assert.deepEqual([...sectionIds(model, ["b"], 2)].sort(), ["a", "b", "c", "d", "e"]);
  assert.deepEqual([...sectionIds(model, ["gone"], 2)], []);
});

test("the cut model keeps only the links inside it, and says how much it set aside", () => {
  const m = isolate(model, { seeds: ["d"], hops: 1 });
  assert.deepEqual(m.nodes.map((n: { id: string }) => n.id), ["c", "d"]);
  assert.deepEqual(m.edges.map((e: { id: string }) => e.id), ["cd"]);
  assert.deepEqual(m.section, { shown: 2, of: 5 });
  assert.notEqual(m.key, model.key);
  // No section, or one whose seeds are gone: the whole model.
  assert.equal(isolate(model, null), model);
  assert.equal(isolate(model, { seeds: ["zz"], hops: 1 }), model);
});

test("o on a new box starts a section there; o again goes one more hop, up to a limit", () => {
  let s = widen(null, "b");
  assert.deepEqual(s, { seeds: ["b"], hops: 1 });
  for (let i = 0; i < 10; i++) s = widen(s, "b");
  assert.equal(s!.hops, SECTION_HOPS);
  assert.deepEqual(widen(s, "d"), { seeds: ["d"], hops: 1 });
  assert.equal(widen(null, null), null);
});
