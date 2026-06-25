import { type Sql } from "postgres";

import { type SparqlJsonRow } from "./console-helpers.ts";

export type CatalogItemKind = "class" | "property" | "shape";

export type WorkbenchValue = string | number | boolean | null;

export type WorkbenchRow = Record<string, WorkbenchValue>;

export type GraphCatalogItem = {
  kind: CatalogItemKind;
  graphId: number;
  graphIri: string;
  iri: string;
  label: string;
  count: number;
};

export type GraphOperation = {
  key: string;
  label: string;
  description: string;
  kind: "validate" | "materialize" | "stats";
  graphId: number;
  shapesGraphId?: number | null;
  profile?: "rdfs" | "owl-rl";
};

export type GraphCatalog = {
  graphId: number;
  graphIri: string;
  classes: GraphCatalogItem[];
  properties: GraphCatalogItem[];
  shapes: GraphCatalogItem[];
  operations: GraphOperation[];
};

export type ElementAction = {
  key: string;
  label: string;
  description: string;
  kind: "sparql" | "validate" | "materialize";
  graphId: number;
  sparql?: string;
  shapesGraphId?: number | null;
  profile?: "rdfs" | "owl-rl";
};

export type ElementCard = {
  key: string;
  title: string;
  summary: string;
  rows: WorkbenchRow[];
  emptyText?: string;
};

export type ElementDetail = {
  graphId: number;
  graphIri: string;
  kind: CatalogItemKind;
  iri: string;
  label: string;
  summary: string;
  cards: ElementCard[];
  actions: ElementAction[];
};

export type ValidationReport = {
  mode: string;
  conforms: boolean | null;
  results?: Array<Record<string, unknown>>;
  [key: string]: unknown;
};

export type MaterializationReport = {
  profile: string;
  [key: string]: unknown;
};

export type RuntimeStats = Record<string, unknown>;

export type GraphReferences = {
  graphId: number;
  graphIri: string;
  iri: string;
  outbound: Array<{
    predicate: WorkbenchValue;
    object: WorkbenchValue;
  }>;
  inbound: Array<{
    subject: WorkbenchValue;
    predicate: WorkbenchValue;
  }>;
};

type GraphRef = {
  graphId: number;
  iri: string;
};

function numberFrom(value: string | number | bigint | null | undefined): number {
  if (typeof value === "number") {
    return value;
  }

  if (typeof value === "bigint") {
    return Number(value);
  }

  if (typeof value === "string") {
    return Number(value);
  }

  return 0;
}

function labelFromIri(iri: string): string {
  const trimmed = iri.replace(/[\/#]+$/, "");
  const hashPart = trimmed.split("#").at(-1) ?? trimmed;
  const slashPart = hashPart.split("/").at(-1) ?? hashPart;

  return slashPart || iri;
}

function isShapeGraphIri(iri: string): boolean {
  const lower = iri.toLowerCase();
  return lower.includes("shape") || lower.includes("shacl");
}

function graphPattern(graphIri: string, pattern: string): string {
  return `GRAPH <${graphIri}> { ${pattern} }`;
}

function emptyRowsSummary(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export class PgrdfSemanticWorkbench {
  constructor(private readonly sql: Sql) {}

  async getGraphCatalog(graphId: number): Promise<GraphCatalog | null> {
    const [graph, graphs] = await Promise.all([
      this.resolveGraph(graphId),
      this.listGraphs(),
    ]);

    if (!graph) {
      return null;
    }

    const graphIdByIri = new Map(graphs.map((entry) => [entry.iri, entry.graphId]));
    const shapeGraphId = graphs.find((entry) => isShapeGraphIri(entry.iri))?.graphId ?? null;

    const [classes, properties, shapes] = await Promise.all([
      this.queryCatalogItems(
        graph,
        "class",
        `SELECT ?class (COUNT(DISTINCT ?instance) AS ?count)
WHERE {
  ${graphPattern(graph.iri, "?instance a ?class")}
}
GROUP BY ?class
ORDER BY DESC(?count) ?class
LIMIT 40`,
        "class",
      ),
      this.queryCatalogItems(
        graph,
        "property",
        `SELECT ?property (COUNT(*) AS ?count)
WHERE {
  ${graphPattern(graph.iri, "?subject ?property ?object")}
}
GROUP BY ?property
ORDER BY DESC(?count) ?property
LIMIT 60`,
        "property",
      ),
      this.queryShapeCatalog(graphIdByIri),
    ]);

    return {
      graphId: graph.graphId,
      graphIri: graph.iri,
      classes,
      properties,
      shapes,
      operations: buildGraphOperations(graph.graphId, shapeGraphId),
    };
  }

  async getElementDetail(
    graphId: number,
    kind: CatalogItemKind,
    iri: string,
  ): Promise<ElementDetail | null> {
    const [graph, graphs] = await Promise.all([
      this.resolveGraph(graphId),
      this.listGraphs(),
    ]);

    if (!graph) {
      return null;
    }

    const shapeGraphId = graphs.find((entry) => isShapeGraphIri(entry.iri))?.graphId ?? null;
    const defaultDataGraphId =
      graphs.find((entry) => !isShapeGraphIri(entry.iri) && entry.graphId !== graph.graphId)?.graphId
      ?? graphs.find((entry) => !isShapeGraphIri(entry.iri))?.graphId
      ?? null;

    switch (kind) {
      case "class":
        return this.buildClassDetail(graph, iri, shapeGraphId);
      case "property":
        return this.buildPropertyDetail(graph, iri, shapeGraphId);
      case "shape":
        return this.buildShapeDetail(graph, iri, defaultDataGraphId);
      default:
        return null;
    }
  }

  async validateGraph(
    dataGraphId: number,
    shapesGraphId: number,
    mode = "native",
  ): Promise<ValidationReport> {
    const rows = await this.sql.unsafe<{ report: ValidationReport }[]>(
      "SELECT pgrdf.validate($1::bigint, $2::bigint, $3::text) AS report",
      [dataGraphId, shapesGraphId, mode],
    );

    return rows[0]?.report ?? { mode, conforms: null, results: [] };
  }

  async materializeGraph(
    graphId: number,
    profile: "rdfs" | "owl-rl" = "owl-rl",
  ): Promise<MaterializationReport> {
    const rows = await this.sql.unsafe<{ report: MaterializationReport }[]>(
      "SELECT pgrdf.materialize($1::bigint, $2::text) AS report",
      [graphId, profile],
    );

    return rows[0]?.report ?? { profile };
  }

  async getRuntimeStats(): Promise<RuntimeStats> {
    const rows = await this.sql.unsafe<{ stats: RuntimeStats }[]>(
      "SELECT pgrdf.stats() AS stats",
    );

    return rows[0]?.stats ?? {};
  }

  async getReferences(graphId: number, iri: string): Promise<GraphReferences | null> {
    const graph = await this.resolveGraph(graphId);
    if (!graph) {
      return null;
    }

    const [outboundRows, inboundRows] = await Promise.all([
      this.sparqlBindings(
        `SELECT ?predicate ?object
WHERE {
  ${graphPattern(graph.iri, `<${iri}> ?predicate ?object`)}
}
ORDER BY ?predicate ?object
LIMIT 25`,
      ),
      this.sparqlBindings(
        `SELECT ?subject ?predicate
WHERE {
  ${graphPattern(graph.iri, `?subject ?predicate <${iri}>`)}
}
ORDER BY ?subject ?predicate
LIMIT 25`,
      ),
    ]);

    return {
      graphId: graph.graphId,
      graphIri: graph.iri,
      iri,
      outbound: outboundRows.map((row) => ({
        predicate: (row.predicate as WorkbenchValue) ?? null,
        object: (row.object as WorkbenchValue) ?? null,
      })),
      inbound: inboundRows.map((row) => ({
        subject: (row.subject as WorkbenchValue) ?? null,
        predicate: (row.predicate as WorkbenchValue) ?? null,
      })),
    };
  }

  private async buildClassDetail(
    graph: GraphRef,
    iri: string,
    shapesGraphId: number | null,
  ): Promise<ElementDetail> {
    const [countRows, sampleRows, propertyRows, shapeRows] = await Promise.all([
      this.sparqlBindings(
        `SELECT (COUNT(DISTINCT ?instance) AS ?count)
WHERE {
  ${graphPattern(graph.iri, `?instance a <${iri}>`)}
}`,
      ),
      this.sparqlBindings(
        `SELECT ?instance
WHERE {
  ${graphPattern(graph.iri, `?instance a <${iri}>`)}
}
ORDER BY ?instance
LIMIT 12`,
      ),
      this.sparqlBindings(
        `SELECT ?property (COUNT(*) AS ?count)
WHERE {
  ${graphPattern(graph.iri, `?instance a <${iri}> . ?instance ?property ?value`)}
}
GROUP BY ?property
ORDER BY DESC(?count) ?property
LIMIT 12`,
      ),
      this.sparqlBindings(
        `PREFIX sh: <http://www.w3.org/ns/shacl#>
SELECT ?shape ?shapeGraph
WHERE {
  GRAPH ?shapeGraph {
    ?shape a sh:NodeShape ;
           sh:targetClass <${iri}> .
  }
}
ORDER BY ?shapeGraph ?shape
LIMIT 20`,
      ),
    ]);

    const count = numberFrom(countRows[0]?.count as string | number | bigint | null | undefined);
    const label = labelFromIri(iri);

    return {
      graphId: graph.graphId,
      graphIri: graph.iri,
      kind: "class",
      iri,
      label,
      summary: `${emptyRowsSummary(count, "instance")} in ${labelFromIri(graph.iri)}`,
      actions: [
        {
          key: "browse-instances",
          label: "Browse instances",
          description: "List the instances currently typed as this class.",
          kind: "sparql",
          graphId: graph.graphId,
          sparql: `SELECT ?instance
WHERE {
  ${graphPattern(graph.iri, `?instance a <${iri}>`)}
}
ORDER BY ?instance
LIMIT 50`,
        },
        {
          key: "top-properties",
          label: "Top properties",
          description: "Count the properties used by instances of this class.",
          kind: "sparql",
          graphId: graph.graphId,
          sparql: `SELECT ?property (COUNT(*) AS ?count)
WHERE {
  ${graphPattern(graph.iri, `?instance a <${iri}> . ?instance ?property ?value`)}
}
GROUP BY ?property
ORDER BY DESC(?count) ?property
LIMIT 25`,
        },
        ...(shapesGraphId == null
          ? []
          : [{
              key: "validate-graph",
              label: "Validate graph",
              description: "Run SHACL Core validation for this graph against the loaded shapes graph.",
              kind: "validate" as const,
              graphId: graph.graphId,
              shapesGraphId,
            }]),
      ],
      cards: [
        {
          key: "sample-instances",
          title: "Sample instances",
          summary: emptyRowsSummary(sampleRows.length, "instance"),
          rows: sampleRows.map((row) => ({
            instance: (row.instance as string | number | boolean | null) ?? null,
          })),
          emptyText: "No instances are currently typed as this class.",
        },
        {
          key: "top-properties",
          title: "Top properties",
          summary: emptyRowsSummary(propertyRows.length, "property"),
          rows: propertyRows.map((row) => ({
            property: (row.property as string | number | boolean | null) ?? null,
            count: numberFrom(row.count as string | number | bigint | null | undefined),
          })),
          emptyText: "No properties were found for this class in the selected graph.",
        },
        {
          key: "related-shapes",
          title: "Related shapes",
          summary: emptyRowsSummary(shapeRows.length, "shape"),
          rows: shapeRows.map((row) => ({
            shape: (row.shape as string | number | boolean | null) ?? null,
            shapeGraph: (row.shapeGraph as string | number | boolean | null) ?? null,
          })),
          emptyText: "No SHACL shapes currently target this class.",
        },
      ],
    };
  }

  private async buildPropertyDetail(
    graph: GraphRef,
    iri: string,
    shapesGraphId: number | null,
  ): Promise<ElementDetail> {
    const [countRows, sampleRows, subjectClassRows, shapeRows] = await Promise.all([
      this.sparqlBindings(
        `SELECT (COUNT(*) AS ?count)
WHERE {
  ${graphPattern(graph.iri, `?subject <${iri}> ?object`)}
}`,
      ),
      this.sparqlBindings(
        `SELECT ?subject ?object
WHERE {
  ${graphPattern(graph.iri, `?subject <${iri}> ?object`)}
}
ORDER BY ?subject ?object
LIMIT 12`,
      ),
      this.sparqlBindings(
        `SELECT ?class (COUNT(DISTINCT ?subject) AS ?count)
WHERE {
  ${graphPattern(graph.iri, `?subject <${iri}> ?object . ?subject a ?class`)}
}
GROUP BY ?class
ORDER BY DESC(?count) ?class
LIMIT 12`,
      ),
      this.sparqlBindings(
        `PREFIX sh: <http://www.w3.org/ns/shacl#>
SELECT ?shape ?shapeGraph
WHERE {
  GRAPH ?shapeGraph {
    ?shape a sh:NodeShape ;
           sh:property ?constraint .
    ?constraint sh:path <${iri}> .
  }
}
ORDER BY ?shapeGraph ?shape
LIMIT 20`,
      ),
    ]);

    const count = numberFrom(countRows[0]?.count as string | number | bigint | null | undefined);
    const label = labelFromIri(iri);

    return {
      graphId: graph.graphId,
      graphIri: graph.iri,
      kind: "property",
      iri,
      label,
      summary: `${emptyRowsSummary(count, "statement")} in ${labelFromIri(graph.iri)}`,
      actions: [
        {
          key: "browse-statements",
          label: "Browse statements",
          description: "List statements that use this property in the selected graph.",
          kind: "sparql",
          graphId: graph.graphId,
          sparql: `SELECT ?subject ?object
WHERE {
  ${graphPattern(graph.iri, `?subject <${iri}> ?object`)}
}
ORDER BY ?subject ?object
LIMIT 50`,
        },
        {
          key: "subject-classes",
          label: "Subject classes",
          description: "Show which classes most often use this property.",
          kind: "sparql",
          graphId: graph.graphId,
          sparql: `SELECT ?class (COUNT(DISTINCT ?subject) AS ?count)
WHERE {
  ${graphPattern(graph.iri, `?subject <${iri}> ?object . ?subject a ?class`)}
}
GROUP BY ?class
ORDER BY DESC(?count) ?class
LIMIT 25`,
        },
        ...(shapesGraphId == null
          ? []
          : [{
              key: "validate-graph",
              label: "Validate graph",
              description: "Run SHACL Core validation for the selected graph.",
              kind: "validate" as const,
              graphId: graph.graphId,
              shapesGraphId,
            }]),
      ],
      cards: [
        {
          key: "sample-statements",
          title: "Sample statements",
          summary: emptyRowsSummary(sampleRows.length, "statement"),
          rows: sampleRows.map((row) => ({
            subject: (row.subject as string | number | boolean | null) ?? null,
            object: (row.object as string | number | boolean | null) ?? null,
          })),
          emptyText: "No statements currently use this property.",
        },
        {
          key: "subject-classes",
          title: "Subject classes",
          summary: emptyRowsSummary(subjectClassRows.length, "class"),
          rows: subjectClassRows.map((row) => ({
            class: (row.class as string | number | boolean | null) ?? null,
            count: numberFrom(row.count as string | number | bigint | null | undefined),
          })),
          emptyText: "No typed subjects currently use this property.",
        },
        {
          key: "related-shapes",
          title: "Related shapes",
          summary: emptyRowsSummary(shapeRows.length, "shape"),
          rows: shapeRows.map((row) => ({
            shape: (row.shape as string | number | boolean | null) ?? null,
            shapeGraph: (row.shapeGraph as string | number | boolean | null) ?? null,
          })),
          emptyText: "No SHACL shapes currently constrain this property.",
        },
      ],
    };
  }

  private async buildShapeDetail(
    graph: GraphRef,
    iri: string,
    defaultDataGraphId: number | null,
  ): Promise<ElementDetail> {
    const [targetRows, propertyRows] = await Promise.all([
      this.sparqlBindings(
        `PREFIX sh: <http://www.w3.org/ns/shacl#>
SELECT ?targetClass
WHERE {
  ${graphPattern(graph.iri, `<${iri}> sh:targetClass ?targetClass`)}
}
ORDER BY ?targetClass`,
      ),
      this.sparqlBindings(
        `PREFIX sh: <http://www.w3.org/ns/shacl#>
SELECT ?path ?minCount ?datatype ?nodeKind
WHERE {
  ${graphPattern(graph.iri, `<${iri}> sh:property ?constraint .
    OPTIONAL { ?constraint sh:path ?path }
    OPTIONAL { ?constraint sh:minCount ?minCount }
    OPTIONAL { ?constraint sh:datatype ?datatype }
    OPTIONAL { ?constraint sh:nodeKind ?nodeKind }`)}
}
ORDER BY ?path
LIMIT 20`,
      ),
    ]);

    return {
      graphId: graph.graphId,
      graphIri: graph.iri,
      kind: "shape",
      iri,
      label: labelFromIri(iri),
      summary: `${emptyRowsSummary(propertyRows.length, "constraint")} in ${labelFromIri(graph.iri)}`,
      actions: [
        ...(defaultDataGraphId == null
          ? []
          : [{
              key: "validate-default-graph",
              label: "Validate default data graph",
              description: "Run SHACL Core validation using this shape graph against the default demo data graph.",
              kind: "validate" as const,
              graphId: defaultDataGraphId,
              shapesGraphId: graph.graphId,
            }]),
      ],
      cards: [
        {
          key: "target-classes",
          title: "Target classes",
          summary: emptyRowsSummary(targetRows.length, "target"),
          rows: targetRows.map((row) => ({
            targetClass: (row.targetClass as string | number | boolean | null) ?? null,
          })),
          emptyText: "This shape does not currently declare a target class.",
        },
        {
          key: "property-constraints",
          title: "Property constraints",
          summary: emptyRowsSummary(propertyRows.length, "constraint"),
          rows: propertyRows.map((row) => ({
            path: (row.path as string | number | boolean | null) ?? null,
            minCount: (row.minCount as string | number | boolean | null) ?? null,
            datatype: (row.datatype as string | number | boolean | null) ?? null,
            nodeKind: (row.nodeKind as string | number | boolean | null) ?? null,
          })),
          emptyText: "This shape does not currently declare any property constraints.",
        },
      ],
    };
  }

  private async queryCatalogItems(
    graph: GraphRef,
    kind: CatalogItemKind,
    sparql: string,
    key: "class" | "property",
  ): Promise<GraphCatalogItem[]> {
    const rows = await this.sparqlBindings(sparql);

    return rows
      .map((row) => {
        const iri = row[key];
        if (typeof iri !== "string") {
          return null;
        }

        return {
          kind,
          graphId: graph.graphId,
          graphIri: graph.iri,
          iri,
          label: labelFromIri(iri),
          count: numberFrom(row.count as string | number | bigint | null | undefined),
        } satisfies GraphCatalogItem;
      })
      .filter((item): item is GraphCatalogItem => item != null);
  }

  private async queryShapeCatalog(
    graphIdByIri: Map<string, number>,
  ): Promise<GraphCatalogItem[]> {
    const rows = await this.sparqlBindings(
      `PREFIX sh: <http://www.w3.org/ns/shacl#>
SELECT ?shape ?shapeGraph (COUNT(?constraint) AS ?count)
WHERE {
  GRAPH ?shapeGraph {
    ?shape a sh:NodeShape .
    OPTIONAL { ?shape sh:property ?constraint }
  }
}
GROUP BY ?shape ?shapeGraph
ORDER BY ?shapeGraph ?shape
LIMIT 40`,
    );

    return rows
      .map((row) => {
        const shape = row.shape;
        const shapeGraph = row.shapeGraph;

        if (typeof shape !== "string" || typeof shapeGraph !== "string") {
          return null;
        }

        return {
          kind: "shape",
          graphId: graphIdByIri.get(shapeGraph) ?? 0,
          graphIri: shapeGraph,
          iri: shape,
          label: labelFromIri(shape),
          count: numberFrom(row.count as string | number | bigint | null | undefined),
        } satisfies GraphCatalogItem;
      })
      .filter((item): item is GraphCatalogItem => item != null);
  }

  private async resolveGraph(graphId: number): Promise<GraphRef | null> {
    const rows = await this.sql.unsafe<
      Array<{ graph_id: string | number; iri: string }>
    >(
      `SELECT graph_id, iri
       FROM pgrdf._pgrdf_graphs
       WHERE graph_id = $1::bigint`,
      [graphId],
    );

    const row = rows[0];

    return row
      ? {
          graphId: numberFrom(row.graph_id),
          iri: row.iri,
        }
      : null;
  }

  private async listGraphs(): Promise<GraphRef[]> {
    const rows = await this.sql.unsafe<
      Array<{ graph_id: string | number; iri: string }>
    >(
      `SELECT graph_id, iri
       FROM pgrdf._pgrdf_graphs
       WHERE graph_id <> 0
       ORDER BY graph_id`,
    );

    return rows.map((row) => ({
      graphId: numberFrom(row.graph_id),
      iri: row.iri,
    }));
  }

  private async sparqlBindings(query: string): Promise<WorkbenchRow[]> {
    const rows = await this.sql.unsafe<SparqlJsonRow[]>(
      "SELECT * FROM pgrdf.sparql($1::text)",
      [query],
    );

    return rows.map((row) => row.sparql);
  }
}

function buildGraphOperations(
  graphId: number,
  shapesGraphId: number | null,
): GraphOperation[] {
  return [
    ...(shapesGraphId == null
      ? []
      : [{
          key: "validate",
          label: "Validate graph",
          description: "Run SHACL Core validation against the loaded shapes graph.",
          kind: "validate" as const,
          graphId,
          shapesGraphId,
        }]),
    {
      key: "materialize-rdfs",
      label: "Materialize RDFS",
      description: "Write the RDFS closure back into this graph.",
      kind: "materialize",
      graphId,
      profile: "rdfs",
    },
    {
      key: "materialize-owl-rl",
      label: "Materialize OWL-RL",
      description: "Write the OWL 2 RL closure back into this graph.",
      kind: "materialize",
      graphId,
      profile: "owl-rl",
    },
    {
      key: "runtime-stats",
      label: "Runtime stats",
      description: "Inspect pgRDF cache and runtime statistics.",
      kind: "stats",
      graphId,
    },
  ];
}
