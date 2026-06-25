import test from "node:test";
import assert from "node:assert/strict";

import {
  buildGraphQuickQueries,
  classifyGraph,
  normalizeSparqlRows,
} from "./console-helpers.ts";

test("normalizeSparqlRows extracts columns, rows, and null-only warnings", () => {
  const normalized = normalizeSparqlRows([
    { sparql: { g: "http://example.org/demo", s: "http://example.org/alice", o: null } },
    { sparql: { g: "http://example.org/demo", s: "http://example.org/bob", o: "Bob" } },
  ]);

  assert.deepEqual(
    normalized.cols.map((column) => ({ key: column.v, type: column.type })),
    [
      { key: "g", type: "iri" },
      { key: "s", type: "iri" },
      { key: "o", type: "lit" },
    ],
  );
  assert.deepEqual(normalized.rows, [
    ["http://example.org/demo", "http://example.org/alice", null],
    ["http://example.org/demo", "http://example.org/bob", "Bob"],
  ]);
  assert.equal(normalized.allProjectedValuesNull, false);
});

test("normalizeSparqlRows flags executor-null results", () => {
  const normalized = normalizeSparqlRows([
    { sparql: { s: null, p: null, o: null } },
    { sparql: { s: null, p: null, o: null } },
  ]);

  assert.equal(normalized.allProjectedValuesNull, true);
  assert.deepEqual(normalized.rows, [
    [null, null, null],
    [null, null, null],
  ]);
});

test("classifyGraph infers a graph type from the IRI", () => {
  assert.equal(classifyGraph("http://example.org/demo/foaf-file"), "data");
  assert.equal(classifyGraph("http://example.org/demo/inferred"), "inferred");
  assert.equal(classifyGraph("http://example.org/demo/shapes"), "shape");
});

test("buildGraphQuickQueries returns graph-scoped SPARQL snippets", () => {
  const queries = buildGraphQuickQueries({
    graphId: 7100,
    iri: "http://example.org/demo/foaf-file",
    label: "demo/foaf-file",
  });

  assert.deepEqual(
    queries.map((query) => query.key),
    ["browse", "subjects", "predicates", "count"],
  );
  assert.match(queries[0].sparql, /GRAPH <http:\/\/example\.org\/demo\/foaf-file>/);
  assert.match(queries[3].sparql, /COUNT\(\*\) AS \?triples/);
});
