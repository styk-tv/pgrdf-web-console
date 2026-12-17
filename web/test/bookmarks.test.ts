import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BOOKMARKS_KEY, MAX_BOOKMARKS, addBookmark, cleanBookmarks, isHere, readBookmarks, removeBookmark, renameBookmark, suggestName, writeBookmarks,
} from "../src/graph/bookmarks.js";

const schema = [{ kind: "schema", graph: "urn:g" }];
const iri = [...schema, { kind: "iri", graph: "urn:g", iri: "urn:x" }];

test("saving a place puts it first; the same place again replaces it", () => {
  let l = addBookmark([], { name: "classes of g", trail: schema }, 1);
  l = addBookmark(l, { name: "x", trail: iri, selected: "o:urn:y" }, 2);
  assert.deepEqual(l.map((b) => b.name), ["x", "classes of g"]);
  l = addBookmark(l, { name: "classes again", trail: schema }, 3);
  assert.deepEqual(l.map((b) => b.name), ["classes again", "x"]);
  // A different selection on the same level is a different place.
  l = addBookmark(l, { name: "x too", trail: iri, selected: "o:urn:z" }, 4);
  assert.equal(l.length, 3);
  assert.equal(addBookmark([], { name: "  ", trail: [] }).at(0)?.name, "a place");
});

test("rename, remove, and is-here", () => {
  let l = addBookmark([], { name: "a", trail: iri, selected: "s" }, 1);
  const id = l[0].id;
  l = renameBookmark(l, id, "  better  ");
  assert.equal(l[0].name, "better");
  assert.equal(renameBookmark(l, id, " ")[0].name, "better");
  assert.ok(isHere(l[0], iri, "s"));
  assert.ok(!isHere(l[0], iri, null));
  assert.ok(!isHere(l[0], schema, "s"));
  assert.deepEqual(removeBookmark(l, id), []);
});

test("a suggested name says where and what", () => {
  assert.equal(suggestName([], null), "catalog");
  assert.equal(suggestName(["g", "foaf:Person"], "alice"), "alice · foaf:Person");
});

test("bookmarks round-trip, keep at most the cap, and junk is dropped", () => {
  const m = new Map<string, string>();
  const s = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  let l: ReturnType<typeof addBookmark> = [];
  for (let i = 0; i < MAX_BOOKMARKS + 5; i++) l = addBookmark(l, { name: `p${i}`, trail: [{ kind: "schema", graph: `urn:${i}` }] }, i);
  assert.equal(l.length, MAX_BOOKMARKS);
  assert.ok(writeBookmarks(l, s));
  assert.equal(readBookmarks(s).length, MAX_BOOKMARKS);
  assert.equal(readBookmarks(s)[0].name, `p${MAX_BOOKMARKS + 4}`);
  m.set(BOOKMARKS_KEY, JSON.stringify([{ id: 1 }, null, { id: "ok", name: "n", trail: [{ kind: "schema" }, 7], selected: 3 }]));
  assert.deepEqual(readBookmarks(s), [{ id: "ok", name: "n", trail: [{ kind: "schema" }], selected: null, lens: null, line: null, at: 0 }]);
  m.set(BOOKMARKS_KEY, "{");
  assert.deepEqual(readBookmarks(s), []);
  assert.deepEqual(cleanBookmarks("x"), []);
  const full = { getItem: () => null, setItem: () => { throw new Error("quota"); } };
  assert.equal(writeBookmarks(l, full), false);
});

test("places travel as a file: exported, read back, merged without duplicates", async () => {
  const { exportBookmarks, importBookmarks, addBookmark, PLACES_FILE } = await import("../src/graph/bookmarks.js");
  const here = addBookmark([], { name: "prov", trail: [{ kind: "schema", graph: "urn:g" }], selected: "class:urn:c" }, 1);
  const text = exportBookmarks(here, new Date(0));
  assert.equal(JSON.parse(text).kind, PLACES_FILE);
  // Read into an empty browser: the same place comes back.
  const back = importBookmarks([], text);
  assert.equal(back.added, 1);
  assert.deepEqual(back.list.map((b: { name: string; selected: string }) => [b.name, b.selected]), [["prov", "class:urn:c"]]);
  // Read again where it already is: still one place, counted as updated, not added.
  const again = importBookmarks(back.list, text);
  assert.equal(again.list.length, 1);
  assert.deepEqual([again.added, again.updated], [0, 1]);
  // A bare list works too; junk does not, and says so.
  assert.equal(importBookmarks([], JSON.stringify(JSON.parse(text).places)).added, 1);
  assert.equal(importBookmarks(here, "{").error, "not a JSON file");
  assert.equal(importBookmarks(here, '{"kind":"other"}').error, "no places in this file");
  // A trail level that is not a place (drawn rows) is dropped on the way in.
  const rows = JSON.stringify([{ id: "x", name: "r", trail: [{ kind: "schema", graph: "urn:g" }, { kind: "rows" }], at: 2 }]);
  assert.deepEqual(importBookmarks([], rows).list[0].trail, [{ kind: "schema", graph: "urn:g" }]);
});

test("a place keeps what its level held when saved; old places have no line", () => {
  const [b] = addBookmark([], { name: "x", trail: [{ kind: "schema", graph: "urn:g" }], line: "  class map · 59 classes · 103 links  " }, 5);
  assert.equal(b.line, "class map · 59 classes · 103 links");
  assert.equal(cleanBookmarks([{ ...b }])[0].line, "class map · 59 classes · 103 links", "kept through a read");
  assert.equal(cleanBookmarks([{ id: "a", name: "old", trail: [] }])[0].line, null);
  assert.equal(cleanBookmarks([{ id: "a", name: "odd", trail: [], line: 7 }])[0].line, null, "only text is a line");
});

test('a place keeps the lens it was saved with (its shapes graph), through a clean', async () => {
  const { addBookmark, cleanBookmarks } = await import('../src/graph/bookmarks.js');
  const list = addBookmark([], { name: 'alice', trail: [{ kind: 'schema', graph: 'urn:g' }], lens: 'urn:shapes' }, 1000);
  assert.equal(list[0].lens, 'urn:shapes');
  assert.equal(cleanBookmarks(JSON.parse(JSON.stringify(list)))[0].lens, 'urn:shapes');
  assert.equal(addBookmark([], { name: 'x', trail: [] }, 1000)[0].lens, null);
});

test('a places file carries each place\'s lens: export, then import into an empty list', async () => {
  const { addBookmark, exportBookmarks, importBookmarks } = await import('../src/graph/bookmarks.js');
  const list = addBookmark([], { name: 'alice', trail: [{ kind: 'schema', graph: 'urn:g' }, { kind: 'iri', graph: 'urn:g', iri: 'urn:alice' }], selected: 'c', lens: 'urn:shapes' }, 1000);
  const back = importBookmarks([], exportBookmarks(list, new Date(2000)));
  assert.equal(back.error, null);
  assert.equal(back.added, 1);
  assert.equal(back.list[0].lens, 'urn:shapes');
  assert.equal(back.list[0].selected, 'c');
  const bad = importBookmarks([], JSON.stringify([{ id: 'x', name: 'n', trail: [{ kind: 'schema', graph: 'urn:g' }], lens: { not: 'a name' } }]));
  assert.equal(bad.list[0].lens, null, 'a lens that is not a graph name is dropped');
});
