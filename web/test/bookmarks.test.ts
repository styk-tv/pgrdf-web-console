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
  assert.deepEqual(readBookmarks(s), [{ id: "ok", name: "n", trail: [{ kind: "schema" }], selected: null, lens: null, at: 0 }]);
  m.set(BOOKMARKS_KEY, "{");
  assert.deepEqual(readBookmarks(s), []);
  assert.deepEqual(cleanBookmarks("x"), []);
  const full = { getItem: () => null, setItem: () => { throw new Error("quota"); } };
  assert.equal(writeBookmarks(l, full), false);
});
