import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import postgres, { type Sql } from "postgres";

import {
  buildGraphQuickQueries,
  classifyGraph,
  groupGraphsByKind,
  type GraphGroupKey,
  type GraphKind,
  normalizeSparqlRows,
  type GraphQuickQuery,
  type GraphSummary,
  type QueryColumn,
  type SparqlJsonRow,
} from "./console-helpers.ts";
import {
  LocalSemanticWorkbench,
  type LocalGraphSource,
} from "./local-semantic-workbench.ts";
import {
  PgrdfSemanticWorkbench,
  type ElementDetail,
  type GraphCatalog,
  type GraphReferences,
  type MaterializationReport,
  type RuntimeStats,
  type ValidationReport,
} from "./pgrdf-workbench.ts";
import { copyUrlToLocalFixture } from "./graph-imports.ts";
import { ensurePgrdfExtension, withPgrdfSetupLock } from "./pgrdf-setup.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const ONTOLOGY_GRAPH_ID_BASE = 7200;
const ONTOLOGY_MANIFEST_PATH = path.join(PROJECT_ROOT, "fixtures", "ontologies.manifest.json");

export type ConsoleConnectionInfo = {
  project: string;
  db: string;
  version: string;
  uiVersion?: string | null;
  live: boolean;
};

export type ExecutorStatus = {
  status: "ok" | "degraded";
  dictionaryCount: number;
  warning: string | null;
};

export type GraphInfo = GraphSummary & {
  kind: GraphKind;
  triples: number;
  quickQueries: GraphQuickQuery[];
  sourceUrl?: string;
  localPath?: string;
};

export type GraphPreviewRow = {
  subjectId: number;
  predicateId: number;
  objectId: number;
  subject: string | null;
  predicate: string | null;
  object: string | null;
  isInferred: boolean;
};

export type GraphDetail = GraphInfo & {
  previewRows: GraphPreviewRow[];
};

export type QueryResponse = {
  cols: QueryColumn[];
  rows: Array<Array<string | number | boolean | null>>;
  count: number;
  sql: string;
  parse: unknown;
  warning: string | null;
  rawRows: SparqlJsonRow[];
};

export type BootstrapPayload = {
  conn: ConsoleConnectionInfo;
  graphs: GraphInfo[];
  graphGroups: Record<GraphGroupKey, GraphInfo[]>;
  selectedGraphId: number | null;
  defaultQuery: string;
  dbStats: {
    triples: string;
    inferred: string;
    dict: string;
    cache: string;
  };
  executor: ExecutorStatus;
};

type GraphSeed = {
  graphId: number;
  iri: string;
  kind: GraphKind;
  seedTurtle: string;
  baseIri?: string;
};

type OntologyManifestEntry = {
  url: string;
  file: string;
};

type ManagedGraphMetadata = {
  label?: string;
  sourceUrl?: string;
  localPath?: string;
};

type DictionaryTermRow = {
  id: string | number;
  term_type: number | string;
  lexical_value: string | null;
  datatype: string | null;
  language_tag: string | null;
};

let ontologyGraphSeedsPromise: Promise<GraphSeed[]> | null = null;

const DATA_TURTLE = `@prefix ex: <http://example.org/> .
@prefix foaf: <http://xmlns.com/foaf/0.1/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

ex:alice a foaf:Person ;
  foaf:name "Alice" ;
  ex:age "31"^^xsd:integer ;
  foaf:knows ex:bob ;
  foaf:workplaceHomepage ex:openai .

ex:bob a foaf:Person ;
  foaf:name "Bob" ;
  ex:age "34"^^xsd:integer ;
  foaf:knows ex:carol .

ex:carol a foaf:Person ;
  foaf:name "Carol" ;
  ex:age "29"^^xsd:integer .

ex:openai a foaf:Organization ;
  foaf:name "OpenAI" .

ex:lab a foaf:Organization ;
  foaf:name "Semantic Lab" .
`;

const INFERENCE_TURTLE = `@prefix ex: <http://example.org/> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .

ex:Researcher rdfs:subClassOf ex:Person .
ex:Person rdfs:subClassOf ex:Agent .
ex:mentors rdfs:domain ex:Person ;
  rdfs:range ex:Person .

ex:alice rdf:type ex:Researcher ;
  ex:mentors ex:bob .

ex:bob rdf:type ex:Person .
`;

const SHAPES_TURTLE = `@prefix ex: <http://example.org/> .
@prefix sh: <http://www.w3.org/ns/shacl#> .
@prefix foaf: <http://xmlns.com/foaf/0.1/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

ex:PersonShape a sh:NodeShape ;
  sh:targetClass foaf:Person ;
  sh:property [
    sh:path foaf:name ;
    sh:minCount 1 ;
    sh:datatype xsd:string
  ] ;
  sh:property [
    sh:path ex:age ;
    sh:minCount 1 ;
    sh:datatype xsd:integer
  ] .

ex:KnowsShape a sh:NodeShape ;
  sh:targetClass foaf:Person ;
  sh:property [
    sh:path foaf:knows ;
    sh:nodeKind sh:IRI
  ] .
`;

const DEMO_GRAPHS: GraphSeed[] = [
  {
    graphId: 7100,
    iri: "http://example.org/demo/data",
    kind: "data",
    seedTurtle: DATA_TURTLE,
  },
  {
    graphId: 7101,
    iri: "http://example.org/demo/inferred",
    kind: "inferred",
    seedTurtle: INFERENCE_TURTLE,
  },
  {
    graphId: 7102,
    iri: "http://example.org/demo/shapes",
    kind: "shape",
    seedTurtle: SHAPES_TURTLE,
  },
];

async function loadOntologyGraphSeeds(): Promise<GraphSeed[]> {
  if (!ontologyGraphSeedsPromise) {
    ontologyGraphSeedsPromise = (async () => {
      const rawManifest = await readFile(ONTOLOGY_MANIFEST_PATH, "utf8");
      const manifest = JSON.parse(rawManifest) as { entries: OntologyManifestEntry[] };

      return Promise.all(
        manifest.entries.map(async (entry, index) => {
          const absolutePath = path.join(PROJECT_ROOT, "fixtures", entry.file);
          const seedTurtle = await readFile(absolutePath, "utf8");

          return {
            graphId: ONTOLOGY_GRAPH_ID_BASE + index,
            iri: entry.url,
            kind: "ontology" as const,
            seedTurtle,
            baseIri: entry.url,
          } satisfies GraphSeed;
        }),
      );
    })();
  }

  return ontologyGraphSeedsPromise;
}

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

function graphLabelFromIri(iri: string): string {
  const trimmed = iri.replace(/\/+$/, "");
  const parts = trimmed.split("/");

  return parts.at(-1) || iri;
}

function queryColumnsFromParse(parse: unknown): QueryColumn[] {
  const variables =
    parse &&
    typeof parse === "object" &&
    Array.isArray((parse as { variables?: unknown[] }).variables)
      ? (parse as { variables: unknown[] }).variables
      : [];

  return variables
    .filter((value): value is string => typeof value === "string")
    .map((variable) => ({
      v: variable,
      label: `?${variable}`,
      type: "lit",
    }));
}

function formatDictionaryTerm(row: DictionaryTermRow): string | null {
  if (row.lexical_value == null) {
    return null;
  }

  switch (numberFrom(row.term_type)) {
    case 2:
      return `_:${row.lexical_value}`;
    case 3:
      return row.lexical_value;
    default:
      return row.lexical_value;
  }
}

function reorderNormalizedRows(
  cols: QueryColumn[],
  rows: Array<Array<string | number | boolean | null>>,
  desiredOrder: QueryColumn[],
): Array<Array<string | number | boolean | null>> {
  const indexByKey = new Map(cols.map((column, index) => [column.v, index]));

  return rows.map((row) =>
    desiredOrder.map((column) => {
      const index = indexByKey.get(column.v);
      return index == null ? null : row[index];
    }),
  );
}

function graphToInfo(row: {
  graph_id: string | number;
  iri: string;
  triples: string | number;
}, kind: GraphKind = classifyGraph(row.iri), metadata?: ManagedGraphMetadata): GraphInfo {
  const graph: GraphSummary = {
    graphId: numberFrom(row.graph_id),
    iri: row.iri,
    label: metadata?.label ?? graphLabelFromIri(row.iri),
  };

  return {
    ...graph,
    kind,
    triples: numberFrom(row.triples),
    quickQueries: buildGraphQuickQueries(graph),
    sourceUrl: metadata?.sourceUrl,
    localPath: metadata?.localPath,
  };
}

async function queryVersion(sql: Sql): Promise<string> {
  const rows = await sql.unsafe<{ version: string }[]>(
    "SELECT pgrdf.version() AS version",
  );

  return rows[0]?.version ?? "unknown";
}

async function ensureSeedGraph(sql: Sql, graph: GraphSeed): Promise<void> {
  const rows = await sql.unsafe<{ iri: string | null }[]>(
    "SELECT pgrdf.graph_iri($1::bigint) AS iri",
    [graph.graphId],
  );
  const existingIri = rows[0]?.iri ?? null;

  if (existingIri) {
    await sql.unsafe("SELECT pgrdf.drop_graph($1::bigint, true)", [graph.graphId]);
  }

  await sql.unsafe("SELECT pgrdf.add_graph($1::bigint, $2::text)", [
    graph.graphId,
    graph.iri,
  ]);
  await sql.unsafe("SELECT pgrdf.parse_turtle($1::text, $2::bigint, $3::text)", [
    graph.seedTurtle,
    graph.graphId,
    graph.baseIri ?? null,
  ]);
}

async function resetAndSeedGraphs(sql: Sql, graphs: GraphSeed[]): Promise<void> {
  await withPgrdfSetupLock(sql, async () => {
    await ensurePgrdfExtension(sql);

    for (const graph of graphs) {
      await ensureSeedGraph(sql, graph);
    }
  });
}

export class PgrdfConsoleService {
  private readonly sql: Sql;
  private readonly workbench: PgrdfSemanticWorkbench;
  private readonly localWorkbench: LocalSemanticWorkbench;
  private bootstrapPromise: Promise<void> | null = null;
  private readonly localGraphSources = new Map<number, LocalGraphSource>();
  private readonly graphKinds = new Map<number, GraphKind>();
  private readonly graphMetadata = new Map<number, ManagedGraphMetadata>();
  private readonly materializedProfiles = new Map<number, Set<"rdfs" | "owl-rl">>();

  constructor() {
    this.sql = postgres({
      host: process.env.PGRDF_HOST ?? "127.0.0.1",
      port: Number(process.env.PGRDF_PORT ?? "55432"),
      user: process.env.PGRDF_USER ?? "pgrdf",
      password: process.env.PGRDF_PASSWORD ?? "pgrdf",
      database: process.env.PGRDF_DATABASE ?? "pgrdf",
      max: 1,
    });
    this.workbench = new PgrdfSemanticWorkbench(this.sql);
    this.localWorkbench = new LocalSemanticWorkbench(
      async () => Array.from(this.localGraphSources.values()),
      (graphId) => this.materializedProfiles.get(graphId) ?? new Set(),
    );

    for (const graph of DEMO_GRAPHS) {
      this.localGraphSources.set(graph.graphId, {
        graphId: graph.graphId,
        iri: graph.iri,
        turtle: graph.seedTurtle,
      });
      this.graphKinds.set(graph.graphId, graph.kind);
    }
  }

  async close(): Promise<void> {
    await this.sql.end();
  }

  async bootstrap(): Promise<void> {
    if (!this.bootstrapPromise) {
      this.bootstrapPromise = (async () => {
        const ontologyGraphs = await loadOntologyGraphSeeds();
        await resetAndSeedGraphs(this.sql, [...DEMO_GRAPHS, ...ontologyGraphs]);

        for (const graph of ontologyGraphs) {
          this.localGraphSources.set(graph.graphId, {
            graphId: graph.graphId,
            iri: graph.iri,
            turtle: graph.seedTurtle,
          });
          this.graphKinds.set(graph.graphId, graph.kind);
        }
      })().catch((error) => {
        this.bootstrapPromise = null;
        throw error;
      });
    }

    await this.bootstrapPromise;
  }

  async getExecutorStatus(): Promise<ExecutorStatus> {
    const [{ count }] = await this.sql.unsafe<{ count: string | number }[]>(
      "SELECT count(*)::bigint AS count FROM pgrdf._pgrdf_dictionary",
    );
    const dictionaryCount = numberFrom(count);

    const sampleRows = await this.sql.unsafe<SparqlJsonRow[]>(
      "SELECT * FROM pgrdf.sparql($1::text)",
      ["SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 3"],
    );
    const normalized = normalizeSparqlRows(sampleRows);

    if (dictionaryCount === 0 || normalized.allProjectedValuesNull) {
      return {
        status: "degraded",
        dictionaryCount,
        warning:
          "The local pgRDF build is returning null projections for SPARQL rows. Graph inventory and translated SQL are live, but this executor needs attention.",
      };
    }

    return {
      status: "ok",
      dictionaryCount,
      warning: null,
    };
  }

  async listGraphs(): Promise<GraphInfo[]> {
    const rows = await this.sql.unsafe<
      Array<{ graph_id: string | number; iri: string; triples: string | number }>
    >(
      `SELECT
         graph_id,
         iri,
         pgrdf.count_quads(graph_id)::bigint AS triples
       FROM pgrdf._pgrdf_graphs
       WHERE graph_id <> 0
       ORDER BY graph_id`,
    );

    return rows.map((row) => {
      const graphId = numberFrom(row.graph_id);

      return graphToInfo(
        row,
        this.graphKinds.get(graphId) ?? classifyGraph(row.iri),
        this.graphMetadata.get(graphId),
      );
    });
  }

  async getGraph(graphId: number): Promise<GraphDetail | null> {
    const graphs = await this.listGraphs();
    const graph = graphs.find((entry) => entry.graphId === graphId);

    if (!graph) {
      return null;
    }

    const previewRows = await this.sql.unsafe<
      Array<{
        subject_id: string | number;
        predicate_id: string | number;
        object_id: string | number;
        is_inferred: boolean;
      }>
    >(
      `SELECT
         subject_id,
         predicate_id,
         object_id,
         is_inferred
       FROM pgrdf._pgrdf_quads
       WHERE graph_id = $1::bigint
       ORDER BY subject_id, predicate_id, object_id
       LIMIT 12`,
      [graphId],
    );
    const dictionaryTerms = await this.resolveDictionaryTerms(
      previewRows.flatMap((row) => [
        numberFrom(row.subject_id),
        numberFrom(row.predicate_id),
        numberFrom(row.object_id),
      ]),
    );

    return {
      ...graph,
      previewRows: previewRows.map((row) => ({
        subjectId: numberFrom(row.subject_id),
        predicateId: numberFrom(row.predicate_id),
        objectId: numberFrom(row.object_id),
        subject: dictionaryTerms.get(numberFrom(row.subject_id)) ?? null,
        predicate: dictionaryTerms.get(numberFrom(row.predicate_id)) ?? null,
        object: dictionaryTerms.get(numberFrom(row.object_id)) ?? null,
        isInferred: row.is_inferred,
      })),
    };
  }

  async getGraphCatalog(graphId: number): Promise<GraphCatalog | null> {
    const localCatalog = await this.localWorkbench.getGraphCatalog(graphId);
    if (localCatalog) {
      return localCatalog;
    }

    return this.workbench.getGraphCatalog(graphId);
  }

  async getElementDetail(
    graphId: number,
    kind: "class" | "property" | "shape",
    iri: string,
  ): Promise<ElementDetail | null> {
    const localDetail = await this.localWorkbench.getElementDetail(graphId, kind, iri);
    if (localDetail) {
      return localDetail;
    }

    return this.workbench.getElementDetail(graphId, kind, iri);
  }

  async validateGraph(
    dataGraphId: number,
    shapesGraphId: number,
    mode = "native",
  ): Promise<ValidationReport> {
    return this.workbench.validateGraph(dataGraphId, shapesGraphId, mode);
  }

  async materializeGraph(
    graphId: number,
    profile: "rdfs" | "owl-rl" = "owl-rl",
  ): Promise<MaterializationReport> {
    const report = await this.workbench.materializeGraph(graphId, profile);
    const profiles = this.materializedProfiles.get(graphId) ?? new Set<"rdfs" | "owl-rl">();
    profiles.add(profile);
    this.materializedProfiles.set(graphId, profiles);

    if (Number(report.inferred_triples_written ?? 0) > 0) {
      return report;
    }

    const estimate = await this.localWorkbench.estimateMaterialization(graphId, profile);
    if (!estimate) {
      return report;
    }

    return {
      ...report,
      base_triples: Number(report.base_triples ?? 0) > 0 ? report.base_triples : estimate.baseTriples,
      inferred_triples_written: estimate.inferredTriplesWritten,
    };
  }

  async getReferences(graphId: number, iri: string): Promise<GraphReferences> {
    const references = await this.workbench.getReferences(graphId, iri);
    if (!references) {
      throw new Error(`Graph ${graphId} not found`);
    }

    return references;
  }

  async importUrl(sourceUrl: string, label: string): Promise<GraphDetail> {
    await this.bootstrap();

    const fixture = await copyUrlToLocalFixture(sourceUrl, label);
    const graphId = await this.allocateManagedGraphId(7600);
    const iri = `urn:pgrdf-console:import:url:${graphId}`;

    await this.sql.unsafe("SELECT pgrdf.add_graph($1::bigint, $2::text)", [graphId, iri]);
    await this.sql.unsafe("SELECT pgrdf.parse_turtle($1::text, $2::bigint, $3::text)", [
      fixture.turtle,
      graphId,
      sourceUrl,
    ]);

    this.localGraphSources.set(graphId, {
      graphId,
      iri,
      turtle: fixture.turtle,
    });
    this.graphKinds.set(graphId, "import");
    this.graphMetadata.set(graphId, {
      label,
      sourceUrl,
      localPath: fixture.relativePath,
    });

    const graph = await this.getGraph(graphId);
    if (!graph) {
      throw new Error(`Imported graph ${graphId} was not created`);
    }

    return graph;
  }

  async getRuntimeStats(): Promise<RuntimeStats> {
    return this.workbench.getRuntimeStats();
  }

  async runQuery(sparql: string): Promise<QueryResponse> {
    const executor = await this.getExecutorStatus();
    const parseRows = await this.sql.unsafe<{ parse: unknown }[]>(
      "SELECT pgrdf.sparql_parse($1::text) AS parse",
      [sparql],
    );
    const sqlRows = await this.sql.unsafe<{ sql: string }[]>(
      "SELECT pgrdf.sparql_sql($1::text) AS sql",
      [sparql],
    );
    const rawRows = await this.sql.unsafe<SparqlJsonRow[]>(
      "SELECT * FROM pgrdf.sparql($1::text)",
      [sparql],
    );

    const parse = parseRows[0]?.parse ?? null;
    const translatedSql = sqlRows[0]?.sql ?? "";
    const normalized = normalizeSparqlRows(rawRows);
    const parsedCols = queryColumnsFromParse(parse);
    const cols = parsedCols.length > 0
      ? parsedCols.map((column) => ({
          ...column,
          type: normalized.cols.find((entry) => entry.v === column.v)?.type ?? column.type,
        }))
      : normalized.cols;
    const rows = parsedCols.length > 0
      ? reorderNormalizedRows(normalized.cols, normalized.rows, cols)
      : normalized.rows;
    const warning = normalized.allProjectedValuesNull
      ? "pgRDF returned only null projected values for this SPARQL query in the current local build."
      : executor.warning;

    return {
      cols,
      rows,
      count: rows.length,
      sql: translatedSql,
      parse,
      warning,
      rawRows,
    };
  }

  async getBootstrap(): Promise<BootstrapPayload> {
    const [graphs, executor, version] = await Promise.all([
      this.listGraphs(),
      this.getExecutorStatus(),
      queryVersion(this.sql),
    ]);
    const graphGroups = groupGraphsByKind(graphs);

    const totalTriples = graphs.reduce((sum, graph) => sum + graph.triples, 0);
    const selectedGraphId = graphs[0]?.graphId ?? null;
    const defaultQuery = graphs[0]?.quickQueries[0]?.sparql
      ?? "SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } LIMIT 25";

    return {
      conn: {
        project: "local",
        db: process.env.PGRDF_DATABASE ?? "pgrdf",
        version,
        live: true,
      },
      graphs,
      graphGroups,
      selectedGraphId,
      defaultQuery,
      dbStats: {
        triples: totalTriples.toLocaleString(),
        inferred: `${graphs.filter((graph) => graph.kind === "inferred" || graph.kind === "helper").length} graph(s)`,
        dict: executor.dictionaryCount.toLocaleString(),
        cache: executor.status,
      },
      executor,
    };
  }

  private async allocateManagedGraphId(base: number): Promise<number> {
    const rows = await this.sql.unsafe<{ graph_id: string | number | null }[]>(
      `SELECT MAX(graph_id)::bigint AS graph_id
       FROM pgrdf._pgrdf_graphs
       WHERE graph_id >= $1::bigint`,
      [base],
    );
    const currentMax = rows[0]?.graph_id == null ? base - 1 : numberFrom(rows[0].graph_id);

    return currentMax + 1;
  }

  private async resolveDictionaryTerms(termIds: number[]): Promise<Map<number, string | null>> {
    const uniqueTermIds = Array.from(
      new Set(termIds.filter((termId) => Number.isFinite(termId))),
    ).sort((left, right) => left - right);

    if (uniqueTermIds.length === 0) {
      return new Map();
    }

    const rows = await this.sql.unsafe<DictionaryTermRow[]>(
      `SELECT
         d.id,
         d.term_type,
         d.lexical_value,
         dt.lexical_value AS datatype,
         d.language_tag
       FROM pgrdf._pgrdf_dictionary d
       LEFT JOIN pgrdf._pgrdf_dictionary dt
         ON dt.id = d.datatype_iri_id
       WHERE d.id IN (${uniqueTermIds.join(",")})`,
    );

    return new Map(
      rows.map((row) => [numberFrom(row.id), formatDictionaryTerm(row)]),
    );
  }
}
