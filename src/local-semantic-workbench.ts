import { DataFactory, Parser, Store, type Quad, type Term } from "n3";

import type {
  CatalogItemKind,
  ElementDetail,
  GraphCatalog,
  GraphCatalogItem,
  GraphOperation,
  WorkbenchRow,
} from "./pgrdf-workbench.ts";

const { namedNode } = DataFactory;

const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const RDFS_SUBCLASS_OF = "http://www.w3.org/2000/01/rdf-schema#subClassOf";
const RDFS_DOMAIN = "http://www.w3.org/2000/01/rdf-schema#domain";
const RDFS_RANGE = "http://www.w3.org/2000/01/rdf-schema#range";
const SH_NODE_SHAPE = "http://www.w3.org/ns/shacl#NodeShape";
const SH_TARGET_CLASS = "http://www.w3.org/ns/shacl#targetClass";
const SH_PROPERTY = "http://www.w3.org/ns/shacl#property";
const SH_PATH = "http://www.w3.org/ns/shacl#path";
const SH_MIN_COUNT = "http://www.w3.org/ns/shacl#minCount";
const SH_DATATYPE = "http://www.w3.org/ns/shacl#datatype";
const SH_NODE_KIND = "http://www.w3.org/ns/shacl#nodeKind";

type MaterializationProfile = "rdfs" | "owl-rl";

export type LocalGraphSource = {
  graphId: number;
  iri: string;
  turtle: string;
};

type EffectiveGraph = {
  graphId: number;
  iri: string;
  quads: Quad[];
  store: Store;
};

function labelFromIri(iri: string): string {
  const trimmed = iri.replace(/[\/#]+$/, "");
  const hashPart = trimmed.split("#").at(-1) ?? trimmed;
  const slashPart = hashPart.split("/").at(-1) ?? hashPart;

  return slashPart || iri;
}

function graphPattern(graphIri: string, pattern: string): string {
  return `GRAPH <${graphIri}> { ${pattern} }`;
}

function emptyRowsSummary(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function termToValue(term: Term | null | undefined): string | null {
  if (!term) {
    return null;
  }

  if (term.termType === "Literal") {
    return term.value;
  }

  return term.value;
}

function numberFromValue(value: string | number | null | undefined): number {
  if (typeof value === "number") {
    return value;
  }

  if (typeof value === "string") {
    return Number(value);
  }

  return 0;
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

function uniqueStrings(values: Iterable<string>): string[] {
  return Array.from(new Set(values)).sort((left, right) => left.localeCompare(right));
}

function triplesKey(subject: string, predicate: string, object: string): string {
  return `${subject} ${predicate} ${object}`;
}

function closure(map: Map<string, Set<string>>, start: string): Set<string> {
  const seen = new Set<string>();
  const stack = [...(map.get(start) ?? [])];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || seen.has(current)) {
      continue;
    }
    seen.add(current);
    stack.push(...(map.get(current) ?? []));
  }

  return seen;
}

function buildRdfsClosure(quads: Quad[]): Quad[] {
  const subclassMap = new Map<string, Set<string>>();
  const domainMap = new Map<string, Set<string>>();
  const rangeMap = new Map<string, Set<string>>();
  const typeMap = new Map<string, Set<string>>();
  const next = [...quads];
  const seen = new Set(next.map((quad) => triplesKey(quad.subject.value, quad.predicate.value, quad.object.value)));

  for (const quad of quads) {
    if (quad.predicate.value === RDFS_SUBCLASS_OF) {
      const parents = subclassMap.get(quad.subject.value) ?? new Set<string>();
      parents.add(quad.object.value);
      subclassMap.set(quad.subject.value, parents);
    }

    if (quad.predicate.value === RDFS_DOMAIN) {
      const domains = domainMap.get(quad.subject.value) ?? new Set<string>();
      domains.add(quad.object.value);
      domainMap.set(quad.subject.value, domains);
    }

    if (quad.predicate.value === RDFS_RANGE) {
      const ranges = rangeMap.get(quad.subject.value) ?? new Set<string>();
      ranges.add(quad.object.value);
      rangeMap.set(quad.subject.value, ranges);
    }

    if (quad.predicate.value === RDF_TYPE) {
      const types = typeMap.get(quad.subject.value) ?? new Set<string>();
      types.add(quad.object.value);
      typeMap.set(quad.subject.value, types);
    }
  }

  const addType = (subject: string, object: string) => {
    const key = triplesKey(subject, RDF_TYPE, object);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    next.push(
      DataFactory.quad(
        namedNode(subject),
        namedNode(RDF_TYPE),
        namedNode(object),
      ),
    );
  };

  for (const quad of quads) {
    const predicate = quad.predicate.value;

    if (predicate === RDF_TYPE) {
      const supers = closure(subclassMap, quad.object.value);
      for (const superClass of supers) {
        addType(quad.subject.value, superClass);
      }
      continue;
    }

    for (const domain of domainMap.get(predicate) ?? []) {
      addType(quad.subject.value, domain);
      for (const superClass of closure(subclassMap, domain)) {
        addType(quad.subject.value, superClass);
      }
    }

    if (quad.object.termType === "NamedNode") {
      for (const range of rangeMap.get(predicate) ?? []) {
        addType(quad.object.value, range);
        for (const superClass of closure(subclassMap, range)) {
          addType(quad.object.value, superClass);
        }
      }
    }
  }

  return next;
}

function sortGraphCatalogItems(items: GraphCatalogItem[]): GraphCatalogItem[] {
  return [...items].sort((left, right) => {
    if (right.count !== left.count) {
      return right.count - left.count;
    }
    return left.iri.localeCompare(right.iri);
  });
}

export class LocalSemanticWorkbench {
  constructor(
    private readonly getGraphSources: () => Promise<LocalGraphSource[]>,
    private readonly getProfilesForGraph: (graphId: number) => ReadonlySet<MaterializationProfile>,
  ) {}

  async getGraphCatalog(graphId: number): Promise<GraphCatalog | null> {
    const graphs = await this.buildEffectiveGraphs();
    const graph = graphs.find((entry) => entry.graphId === graphId);

    if (!graph) {
      return null;
    }

    const classCounts = new Map<string, Set<string>>();
    const propertyCounts = new Map<string, number>();

    for (const quad of graph.quads) {
      if (quad.predicate.value === RDF_TYPE && quad.object.termType === "NamedNode") {
        const instances = classCounts.get(quad.object.value) ?? new Set<string>();
        instances.add(quad.subject.value);
        classCounts.set(quad.object.value, instances);
      }

      propertyCounts.set(
        quad.predicate.value,
        (propertyCounts.get(quad.predicate.value) ?? 0) + 1,
      );
    }

    const shapes = this.collectShapes(graphs);
    const classes = sortGraphCatalogItems(
      Array.from(classCounts.entries()).map(([iri, subjects]) => ({
        kind: "class" as const,
        graphId: graph.graphId,
        graphIri: graph.iri,
        iri,
        label: labelFromIri(iri),
        count: subjects.size,
      })),
    );
    const properties = sortGraphCatalogItems(
      Array.from(propertyCounts.entries()).map(([iri, count]) => ({
        kind: "property" as const,
        graphId: graph.graphId,
        graphIri: graph.iri,
        iri,
        label: labelFromIri(iri),
        count,
      })),
    );
    const shapesGraphId = graphs.find((entry) =>
      entry.store.countQuads(null, namedNode(RDF_TYPE), namedNode(SH_NODE_SHAPE), null) > 0
    )?.graphId ?? null;

    return {
      graphId: graph.graphId,
      graphIri: graph.iri,
      classes,
      properties,
      shapes,
      operations: buildGraphOperations(graph.graphId, shapesGraphId),
    };
  }

  async getElementDetail(
    graphId: number,
    kind: CatalogItemKind,
    iri: string,
  ): Promise<ElementDetail | null> {
    const graphs = await this.buildEffectiveGraphs();
    const graph = graphs.find((entry) => entry.graphId === graphId);

    if (!graph) {
      return null;
    }

    const shapesGraph = graphs.find((entry) =>
      entry.store.countQuads(null, namedNode(RDF_TYPE), namedNode(SH_NODE_SHAPE), null) > 0
    );
    const defaultDataGraph =
      graphs.find((entry) => entry.graphId !== graphId && entry.graphId !== shapesGraph?.graphId)
      ?? graphs.find((entry) => entry.graphId !== shapesGraph?.graphId);

    switch (kind) {
      case "class":
        return this.buildClassDetail(graph, iri, shapesGraph?.graphId ?? null, graphs);
      case "property":
        return this.buildPropertyDetail(graph, iri, shapesGraph?.graphId ?? null, graphs);
      case "shape":
        return this.buildShapeDetail(graph, iri, defaultDataGraph?.graphId ?? null);
      default:
        return null;
    }
  }

  async estimateMaterialization(
    graphId: number,
    profile: MaterializationProfile,
  ): Promise<{ baseTriples: number; inferredTriplesWritten: number } | null> {
    const parser = new Parser();
    const source = (await this.getGraphSources()).find((entry) => entry.graphId === graphId);

    if (!source) {
      return null;
    }

    const baseQuads = parser.parse(source.turtle);
    const effectiveQuads = profile === "rdfs" || profile === "owl-rl"
      ? buildRdfsClosure(baseQuads)
      : baseQuads;

    return {
      baseTriples: baseQuads.length,
      inferredTriplesWritten: Math.max(0, effectiveQuads.length - baseQuads.length),
    };
  }

  private async buildEffectiveGraphs(): Promise<EffectiveGraph[]> {
    const parser = new Parser();
    const sources = await this.getGraphSources();

    return sources.map((source) => {
      const baseQuads = parser.parse(source.turtle);
      const profiles = this.getProfilesForGraph(source.graphId);
      const quads = profiles.has("rdfs") || profiles.has("owl-rl")
        ? buildRdfsClosure(baseQuads)
        : baseQuads;

      return {
        graphId: source.graphId,
        iri: source.iri,
        quads,
        store: new Store(quads),
      };
    });
  }

  private collectShapes(graphs: EffectiveGraph[]): GraphCatalogItem[] {
    const items: GraphCatalogItem[] = [];

    for (const graph of graphs) {
      const shapeQuads = graph.store.getQuads(null, namedNode(RDF_TYPE), namedNode(SH_NODE_SHAPE), null);

      for (const shapeQuad of shapeQuads) {
        const count = graph.store.countQuads(namedNode(shapeQuad.subject.value), namedNode(SH_PROPERTY), null, null);
        items.push({
          kind: "shape",
          graphId: graph.graphId,
          graphIri: graph.iri,
          iri: shapeQuad.subject.value,
          label: labelFromIri(shapeQuad.subject.value),
          count,
        });
      }
    }

    return sortGraphCatalogItems(items);
  }

  private buildClassDetail(
    graph: EffectiveGraph,
    iri: string,
    shapesGraphId: number | null,
    allGraphs: EffectiveGraph[],
  ): ElementDetail {
    const instanceQuads = graph.store.getQuads(null, namedNode(RDF_TYPE), namedNode(iri), null);
    const instances = uniqueStrings(instanceQuads.map((quad) => quad.subject.value));
    const propertyCounts = new Map<string, number>();

    for (const instance of instances) {
      for (const quad of graph.store.getQuads(namedNode(instance), null, null, null)) {
        propertyCounts.set(
          quad.predicate.value,
          (propertyCounts.get(quad.predicate.value) ?? 0) + 1,
        );
      }
    }

    const relatedShapes = allGraphs.flatMap((entry) =>
      entry.store
        .getQuads(null, namedNode(SH_TARGET_CLASS), namedNode(iri), null)
        .map((quad) => ({
          shape: quad.subject.value,
          shapeGraph: entry.iri,
        }))
    );

    return {
      graphId: graph.graphId,
      graphIri: graph.iri,
      kind: "class",
      iri,
      label: labelFromIri(iri),
      summary: `${emptyRowsSummary(instances.length, "instance")} in ${labelFromIri(graph.iri)}`,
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
          summary: emptyRowsSummary(instances.length, "instance"),
          rows: instances.slice(0, 12).map((instance) => ({ instance })),
          emptyText: "No instances are currently typed as this class.",
        },
        {
          key: "top-properties",
          title: "Top properties",
          summary: emptyRowsSummary(propertyCounts.size, "property"),
          rows: Array.from(propertyCounts.entries())
            .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
            .slice(0, 12)
            .map(([property, count]) => ({ property, count })),
          emptyText: "No properties were found for this class in the selected graph.",
        },
        {
          key: "related-shapes",
          title: "Related shapes",
          summary: emptyRowsSummary(relatedShapes.length, "shape"),
          rows: relatedShapes.slice(0, 20),
          emptyText: "No SHACL shapes currently target this class.",
        },
      ],
    };
  }

  private buildPropertyDetail(
    graph: EffectiveGraph,
    iri: string,
    shapesGraphId: number | null,
    allGraphs: EffectiveGraph[],
  ): ElementDetail {
    const statements = graph.store.getQuads(null, namedNode(iri), null, null);
    const subjectClasses = new Map<string, Set<string>>();

    for (const quad of statements) {
      const classQuads = graph.store.getQuads(namedNode(quad.subject.value), namedNode(RDF_TYPE), null, null);
      for (const classQuad of classQuads) {
        const subjects = subjectClasses.get(classQuad.object.value) ?? new Set<string>();
        subjects.add(quad.subject.value);
        subjectClasses.set(classQuad.object.value, subjects);
      }
    }

    const relatedShapes = allGraphs.flatMap((entry) =>
      entry.store
        .getQuads(null, namedNode(SH_PROPERTY), null, null)
        .flatMap((shapeQuad) =>
          entry.store
            .getQuads(shapeQuad.object, namedNode(SH_PATH), namedNode(iri), null)
            .map(() => ({
              shape: shapeQuad.subject.value,
              shapeGraph: entry.iri,
            }))
        )
    );

    return {
      graphId: graph.graphId,
      graphIri: graph.iri,
      kind: "property",
      iri,
      label: labelFromIri(iri),
      summary: `${emptyRowsSummary(statements.length, "statement")} in ${labelFromIri(graph.iri)}`,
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
          summary: emptyRowsSummary(statements.length, "statement"),
          rows: statements.slice(0, 12).map((quad) => ({
            subject: quad.subject.value,
            object: termToValue(quad.object),
          })),
          emptyText: "No statements currently use this property.",
        },
        {
          key: "subject-classes",
          title: "Subject classes",
          summary: emptyRowsSummary(subjectClasses.size, "class"),
          rows: Array.from(subjectClasses.entries())
            .sort((left, right) => right[1].size - left[1].size || left[0].localeCompare(right[0]))
            .slice(0, 12)
            .map(([klass, subjects]) => ({
              class: klass,
              count: subjects.size,
            })),
          emptyText: "No typed subjects currently use this property.",
        },
        {
          key: "related-shapes",
          title: "Related shapes",
          summary: emptyRowsSummary(relatedShapes.length, "shape"),
          rows: relatedShapes.slice(0, 20),
          emptyText: "No SHACL shapes currently constrain this property.",
        },
      ],
    };
  }

  private buildShapeDetail(
    graph: EffectiveGraph,
    iri: string,
    defaultDataGraphId: number | null,
  ): ElementDetail {
    const targetRows = graph.store
      .getQuads(namedNode(iri), namedNode(SH_TARGET_CLASS), null, null)
      .map((quad) => ({ targetClass: termToValue(quad.object) }));
    const propertyRows = graph.store
      .getQuads(namedNode(iri), namedNode(SH_PROPERTY), null, null)
      .map((quad) => {
        const constraint = quad.object;
        return {
          path: termToValue(graph.store.getQuads(constraint, namedNode(SH_PATH), null, null)[0]?.object),
          minCount: numberFromValue(termToValue(graph.store.getQuads(constraint, namedNode(SH_MIN_COUNT), null, null)[0]?.object)),
          datatype: termToValue(graph.store.getQuads(constraint, namedNode(SH_DATATYPE), null, null)[0]?.object),
          nodeKind: termToValue(graph.store.getQuads(constraint, namedNode(SH_NODE_KIND), null, null)[0]?.object),
        } satisfies WorkbenchRow;
      });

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
          rows: targetRows,
          emptyText: "This shape does not currently declare a target class.",
        },
        {
          key: "property-constraints",
          title: "Property constraints",
          summary: emptyRowsSummary(propertyRows.length, "constraint"),
          rows: propertyRows,
          emptyText: "This shape does not currently declare any property constraints.",
        },
      ],
    };
  }
}
