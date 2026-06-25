import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";

import { createAppServer } from "./app-server.ts";
import { resolveUiVersion } from "./ui-version.ts";

async function withServer(
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = createAppServer();

  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");

  const address = app.server.address();
  assert.ok(address && typeof address === "object");

  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    await fn(baseUrl);
  } finally {
    await app.close();
  }
}

async function fetchJson(
  baseUrl: string,
  pathname: string,
  init?: RequestInit,
): Promise<unknown> {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...init,
    headers: {
      Accept: "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const body = await response.json();

  assert.equal(response.ok, true, JSON.stringify(body));

  return body;
}

test("app server exposes semantic workbench api routes", { concurrency: false }, async () => {
  await withServer(async (baseUrl) => {
    const catalog = await fetchJson(baseUrl, "/api/graphs/7100/catalog") as {
      classes: Array<{ iri: string }>;
      properties: Array<{ iri: string }>;
      operations: Array<{ key: string }>;
    };
    assert.ok(
      catalog.classes.some((item) => item.iri === "http://xmlns.com/foaf/0.1/Person"),
    );
    assert.ok(
      catalog.properties.some((item) => item.iri === "http://xmlns.com/foaf/0.1/name"),
    );
    assert.ok(catalog.operations.some((item) => item.key === "validate"));

    const detail = await fetchJson(
      baseUrl,
      `/api/graphs/7100/elements/class?iri=${encodeURIComponent("http://xmlns.com/foaf/0.1/Person")}`,
    ) as {
      kind: string;
      label: string;
      actions: Array<{ key: string }>;
    };
    assert.equal(detail.kind, "class");
    assert.equal(detail.label, "Person");
    assert.ok(detail.actions.some((item) => item.key === "browse-instances"));

    const validation = await fetchJson(baseUrl, "/api/graphs/7100/validate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ shapesGraphId: 7102 }),
    }) as {
      mode: string;
      conforms: boolean | null;
    };
    assert.equal(validation.mode, "native");
    assert.equal(typeof validation.conforms, "boolean");

    const materialized = await fetchJson(baseUrl, "/api/graphs/7101/materialize", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ profile: "rdfs" }),
    }) as {
      profile: string;
      inferred_triples_written?: number;
    };
    assert.equal(materialized.profile, "rdfs");
    assert.ok(Number(materialized.inferred_triples_written) >= 2);

    const stats = await fetchJson(baseUrl, "/api/runtime-stats") as Record<string, unknown>;
    assert.ok(typeof stats === "object" && stats != null);
  });
});

test("app server bootstrap groups baseline and ontology graphs", { concurrency: false }, async () => {
  const expectedUiVersion = await resolveUiVersion();

  await withServer(async (baseUrl) => {
    const bootstrap = await fetchJson(baseUrl, "/api/bootstrap") as {
      conn?: { uiVersion?: string | null };
      graphGroups?: Record<string, Array<{ iri: string; kind: string }>>;
      graphs?: Array<{ iri: string; kind: string }>;
    };

    assert.equal(bootstrap.conn?.uiVersion ?? null, expectedUiVersion);
    assert.ok(bootstrap.graphGroups);
    assert.ok((bootstrap.graphGroups?.baseline ?? []).some((graph) => graph.iri === "http://example.org/demo/data"));
    assert.ok((bootstrap.graphGroups?.ontologies ?? []).some((graph) => graph.iri === "https://conceptkernel.org/ontology/v3.7/core.ttl"));
    assert.ok((bootstrap.graphGroups?.ontologies ?? []).some((graph) => graph.kind === "ontology"));
  });
});

test("app server imports a URL into a new named graph with local provenance", { concurrency: false }, async () => {
  const upstream = createHttpServer((request, response) => {
    if (request.url !== "/import.ttl") {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("not found");
      return;
    }

    response.writeHead(200, { "Content-Type": "text/turtle; charset=utf-8" });
    response.end(`@prefix foaf: <http://xmlns.com/foaf/0.1/> .
@prefix ex: <http://example.org/import/> .

ex:alice a foaf:Person ;
  foaf:name "Imported Alice" .
`);
  });

  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");

  const address = upstream.address();
  assert.ok(address && typeof address === "object");

  const sourceUrl = `http://127.0.0.1:${address.port}/import.ttl`;
  let importedLocalPath: string | null = null;

  try {
    await withServer(async (baseUrl) => {
      const imported = await fetchJson(baseUrl, "/api/import/url", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          url: sourceUrl,
          label: "imported-foaf",
        }),
      }) as {
        graphId: number;
        kind: string;
        sourceUrl: string;
        localPath: string;
        previewRows: unknown[];
      };

      assert.equal(imported.kind, "import");
      assert.equal(imported.sourceUrl, sourceUrl);
      assert.match(imported.localPath, /fixtures[/\\]imports[/\\]urls/);
      assert.ok(imported.previewRows.length >= 1);

      importedLocalPath = imported.localPath;
      const localCopy = await readFile(imported.localPath, "utf8");
      assert.match(localCopy, /Imported Alice/);

      const bootstrap = await fetchJson(baseUrl, "/api/bootstrap") as {
        graphGroups?: Record<string, Array<{ graphId: number; kind: string }>>;
      };
      assert.ok(
        (bootstrap.graphGroups?.imports ?? []).some((graph) => graph.graphId === imported.graphId),
      );
    });
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    if (importedLocalPath) {
      await rm(importedLocalPath, { force: true });
    }
  }
});

test("app server exposes resolved quad previews and graph references", { concurrency: false }, async () => {
  await withServer(async (baseUrl) => {
    const graph = await fetchJson(baseUrl, "/api/graphs/7100") as {
      previewRows: Array<{
        subject: string | null;
        predicate: string | null;
        object: string | null;
      }>;
    };

    assert.ok(
      graph.previewRows.some((row) =>
        row.subject === "http://example.org/bob" &&
        row.predicate === "http://xmlns.com/foaf/0.1/name" &&
        row.object === "Bob"
      ),
    );

    const references = await fetchJson(
      baseUrl,
      `/api/graphs/7100/references?iri=${encodeURIComponent("http://example.org/bob")}`,
    ) as {
      outbound: Array<{ predicate: string | null; object: string | null }>;
      inbound: Array<{ subject: string | null; predicate: string | null }>;
    };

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
  });
});
