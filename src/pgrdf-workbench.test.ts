import test from "node:test";
import assert from "node:assert/strict";

import { PgrdfConsoleService } from "./pgrdf-console.ts";

test("pgRDF console exposes a graph-scoped semantic catalog and class detail", { concurrency: false }, async () => {
  const service = new PgrdfConsoleService();

  try {
    await service.bootstrap();

    const graphs = await service.listGraphs();
    const graphIris = graphs.map((graph) => graph.iri);
    assert.ok(graphIris.includes("http://example.org/demo/data"));
    assert.ok(graphIris.includes("http://example.org/demo/inferred"));
    assert.ok(graphIris.includes("http://example.org/demo/shapes"));
    assert.ok(graphIris.includes("https://conceptkernel.org/ontology/v3.7/core.ttl"));
    assert.ok(graphIris.includes("https://www.w3.org/ns/prov.ttl"));
    assert.ok(graphs.some((graph) => graph.kind === "ontology"));

    const catalog = await service.getGraphCatalog(7100);
    assert.ok(
      catalog.classes.some((item) =>
        item.iri === "http://xmlns.com/foaf/0.1/Person" && item.count === 3
      ),
    );
    assert.ok(
      catalog.properties.some((item) =>
        item.iri === "http://xmlns.com/foaf/0.1/name" && item.count === 5
      ),
    );
    assert.ok(
      catalog.properties.some((item) =>
        item.iri === "http://example.org/age" && item.count === 3
      ),
    );

    const detail = await service.getElementDetail(
      7100,
      "class",
      "http://xmlns.com/foaf/0.1/Person",
    );

    assert.ok(detail);
    assert.equal(detail?.kind, "class");
    assert.equal(detail?.label, "Person");
    assert.ok(detail?.actions.some((action) => action.key === "browse-instances"));
    assert.ok(detail?.actions.some((action) => action.key === "top-properties"));
    assert.ok(
      detail?.actions.some((action) =>
        action.sparql?.includes("GRAPH <http://example.org/demo/data>"),
      ),
    );
    assert.ok(
      detail?.cards.some((card) =>
        card.key === "sample-instances" &&
        card.rows?.some((row) => row.instance === "http://example.org/alice"),
      ),
    );
    assert.ok(
      detail?.cards.some((card) =>
        card.key === "related-shapes" &&
        card.rows?.some((row) => row.shape === "http://example.org/PersonShape"),
      ),
    );
  } finally {
    await service.close();
  }
});

test("pgRDF console can validate data graphs and materialize inferred graphs", { concurrency: false }, async () => {
  const service = new PgrdfConsoleService();

  try {
    await service.bootstrap();

    const validation = await service.validateGraph(7100, 7102);
    assert.equal(validation.mode, "native");
    assert.equal(validation.conforms, true);
    assert.ok(Array.isArray(validation.results));
    assert.equal(validation.results.length, 0);
    assert.equal(validation.data_graph_id, 7100);
    assert.equal(validation.shapes_graph_id, 7102);

    const materialized = await service.materializeGraph(7101, "rdfs");
    assert.equal(materialized.profile, "rdfs");
    assert.ok(Number(materialized.inferred_triples_written) >= 2);

    const inferredCatalog = await service.getGraphCatalog(7101);
    assert.ok(
      inferredCatalog.classes.some((item) =>
        item.iri === "http://example.org/Person" && item.count === 2
      ),
    );
    assert.ok(
      inferredCatalog.classes.some((item) =>
        item.iri === "http://example.org/Agent" && item.count === 2
      ),
    );
  } finally {
    await service.close();
  }
});

test("bootstrap re-seeds demo graphs cleanly across fresh service instances", { concurrency: false }, async () => {
  let expectedInferredTriples: number | null = null;

  for (let iteration = 1; iteration <= 3; iteration += 1) {
    const service = new PgrdfConsoleService();

    try {
      await service.bootstrap();

      const validation = await service.validateGraph(7100, 7102);
      assert.equal(validation.conforms, true, `validation drifted on iteration ${iteration}`);

      const materialized = await service.materializeGraph(7101, "rdfs");
      const inferredTriples = Number(materialized.inferred_triples_written);
      assert.ok(inferredTriples >= 3, `unexpected materialization on iteration ${iteration}: ${JSON.stringify(materialized)}`);

      if (expectedInferredTriples == null) {
        expectedInferredTriples = inferredTriples;
      } else {
        assert.equal(
          inferredTriples,
          expectedInferredTriples,
          `materialization drifted on iteration ${iteration}: ${JSON.stringify(materialized)}`,
        );
      }
    } finally {
      await service.close();
    }
  }
});

test("graph detail resolves preview ids and exposes inbound and outbound references", { concurrency: false }, async () => {
  const service = new PgrdfConsoleService();

  try {
    await service.bootstrap();

    const graph = await service.getGraph(7100);
    assert.ok(graph);
    assert.ok(
      graph.previewRows.some((row) =>
        row.subject === "http://example.org/bob" &&
        row.predicate === "http://xmlns.com/foaf/0.1/name" &&
        row.object === "Bob"
      ),
    );

    const references = await service.getReferences(7100, "http://example.org/bob");
    assert.ok(
      references.outbound.some((row) =>
        row.predicate === "http://xmlns.com/foaf/0.1/name" &&
        row.object === "Bob"
      ),
    );
    assert.ok(
      references.inbound.some((row) =>
        row.subject === "http://example.org/alice" &&
        row.predicate === "http://xmlns.com/foaf/0.1/knows"
      ),
    );
  } finally {
    await service.close();
  }
});
