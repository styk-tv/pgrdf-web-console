export type SparqlJsonRow = {
  sparql: Record<string, string | number | boolean | null>;
};

export type QueryColumn = {
  v: string;
  label: string;
  type: "iri" | "lit";
};

export type NormalizedSparqlRows = {
  cols: QueryColumn[];
  rows: Array<Array<string | number | boolean | null>>;
  allProjectedValuesNull: boolean;
};

export type GraphSummary = {
  graphId: number;
  iri: string;
  label: string;
};

export type GraphKind =
  | "data"
  | "inferred"
  | "shape"
  | "ontology"
  | "import"
  | "working"
  | "helper";

export type GraphGroupKey =
  | "baseline"
  | "ontologies"
  | "imports"
  | "working"
  | "helpers";

export type GraphQuickQuery = {
  key: string;
  label: string;
  description: string;
  sparql: string;
};

const IRI_PREFIXES = ["http://", "https://", "urn:"];

function isLikelyIri(value: unknown): boolean {
  return typeof value === "string" && IRI_PREFIXES.some((prefix) => value.startsWith(prefix));
}

export function normalizeSparqlRows(rows: SparqlJsonRow[]): NormalizedSparqlRows {
  const firstRow = rows[0]?.sparql ?? {};
  const keys = Object.keys(firstRow);

  const cols = keys.map((key) => ({
    v: key,
    label: `?${key}`,
    type: rows.some((row) => isLikelyIri(row.sparql[key])) ? "iri" : "lit",
  } satisfies QueryColumn));

  const normalizedRows = rows.map((row) => keys.map((key) => row.sparql[key] ?? null));
  const allProjectedValuesNull =
    normalizedRows.length > 0 &&
    normalizedRows.every((cells) => cells.every((value) => value == null));

  return {
    cols,
    rows: normalizedRows,
    allProjectedValuesNull,
  };
}

export function classifyGraph(iri: string): GraphKind {
  const lower = iri.toLowerCase();

  if (lower.includes("urn:pgrdf-console:import:")) {
    return "import";
  }

  if (lower.includes("urn:pgrdf-console:working:")) {
    return "working";
  }

  if (lower.includes("inferred")) {
    return "inferred";
  }

  if (lower.includes("shape") || lower.includes("shacl")) {
    return "shape";
  }

  return "data";
}

export function groupGraphsByKind<T extends { kind: GraphKind }>(
  graphs: T[],
): Record<GraphGroupKey, T[]> {
  return {
    baseline: graphs.filter((graph) => graph.kind === "data"),
    ontologies: graphs.filter((graph) => graph.kind === "ontology"),
    imports: graphs.filter((graph) => graph.kind === "import"),
    working: graphs.filter((graph) => graph.kind === "working"),
    helpers: graphs.filter((graph) => graph.kind === "helper" || graph.kind === "shape" || graph.kind === "inferred"),
  };
}

export function buildGraphQuickQueries(graph: GraphSummary): GraphQuickQuery[] {
  return [
    {
      key: "browse",
      label: "Browse triples",
      description: "Preview subject, predicate, and object rows in this named graph.",
      sparql: `SELECT ?s ?p ?o
WHERE {
  GRAPH <${graph.iri}> { ?s ?p ?o }
}
LIMIT 50`,
    },
    {
      key: "subjects",
      label: "Top subjects",
      description: "Show the most common bound subjects in this graph.",
      sparql: `SELECT ?s (COUNT(*) AS ?triples)
WHERE {
  GRAPH <${graph.iri}> { ?s ?p ?o }
}
GROUP BY ?s
ORDER BY DESC(?triples)
LIMIT 25`,
    },
    {
      key: "predicates",
      label: "Top predicates",
      description: "Show the predicates that appear most often in this graph.",
      sparql: `SELECT ?p (COUNT(*) AS ?triples)
WHERE {
  GRAPH <${graph.iri}> { ?s ?p ?o }
}
GROUP BY ?p
ORDER BY DESC(?triples)
LIMIT 25`,
    },
    {
      key: "count",
      label: "Count triples",
      description: "Count all triples in the selected named graph.",
      sparql: `SELECT (COUNT(*) AS ?triples)
WHERE {
  GRAPH <${graph.iri}> { ?s ?p ?o }
}`,
    },
  ];
}
