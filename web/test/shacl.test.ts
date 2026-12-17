import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { LAYERS, SEVERITIES, layerOf, layersFrom, resultsFrom, shapeQueries } from '../src/lib/shacl.js';
// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { queryForm } from '../src/lib/lib.js';

const CK = 'https://example.org/onto/';
const SH = 'http://www.w3.org/ns/shacl#';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const EX = 'http://example.org/';

type Constraint = { component: string; value: unknown; text: string };
type Property = { iri: string; path: string; predicate: string | null; inverse?: boolean; severity: string; message: string | null; deactivated: boolean; constraints: Constraint[] };
type Shape = { iri: string; kind: string; anonymous: boolean; severity: string; deactivated: boolean; path?: string; predicate?: string | null;
  targets: { kind: string; value: string; implicit?: boolean }[]; constraints: Constraint[]; properties: Property[] };
type Entry = { shape: string; property: string | null; path: string | null; component: string; value: unknown; text: string; severity: string; implicit?: boolean };
type Layers = { shapes: Shape[]; layers: Record<string, Entry[]>; capped: boolean; incompleteLists: string[] };
type Result = { focus: string; path: string | null; value: unknown; severity: string; message: string | null; component: string | null;
  componentIri: string | null; layer: string | null; shape: string | null };

// Read with shapeQueries from a 206-triple shapes graph on a bench, trimmed, and renamed into example.org.
const statements = [
  { s: `${CK}WidgetShape`, p: `${SH}targetClass`, o: `${CK}Widget`, dt: null },
  { s: "fab76ab8e5dea8ab16d2906d8e66e948", p: `${SH}path`, o: `${CK}widgetName`, dt: null },
  { s: "fab76ab8e5dea8ab16d2906d8e66e948", p: `${SH}datatype`, o: `${XSD}string`, dt: null },
  { s: "fab76ab8e5dea8ab16d2906d8e66e948", p: `${SH}minCount`, o: "1", dt: `${XSD}integer` },
  { s: "fab76ab8e5dea8ab16d2906d8e66e948", p: `${SH}maxCount`, o: "1", dt: `${XSD}integer` },
  { s: "fab76ab8e5dea8ab16d2906d8e66e948", p: `${SH}pattern`, o: "^[a-zA-Z][a-zA-Z0-9_-]*$", dt: `${XSD}string` },
  { s: "fab76ab8e5dea8ab16d2906d8e66e948", p: `${SH}message`, o: "Widget must have exactly one valid widgetName (alphanumeric, starts with letter)", dt: `${XSD}string` },
  { s: `${CK}WidgetShape`, p: `${SH}property`, o: "fab76ab8e5dea8ab16d2906d8e66e948", dt: null },
  { s: "de923e73bc870b01344c0f4f30a419e4", p: `${SH}path`, o: `${CK}kind`, dt: null },
  { s: "de923e73bc870b01344c0f4f30a419e4", p: `${SH}in`, o: "f3af862cf45bac4c3a07161132157be9", dt: null },
  { s: "de923e73bc870b01344c0f4f30a419e4", p: `${SH}minCount`, o: "1", dt: `${XSD}integer` },
  { s: "de923e73bc870b01344c0f4f30a419e4", p: `${SH}maxCount`, o: "1", dt: `${XSD}integer` },
  { s: "de923e73bc870b01344c0f4f30a419e4", p: `${SH}message`, o: "Widget kind must be 'BasicWidget'", dt: `${XSD}string` },
  { s: `${CK}WidgetShape`, p: `${SH}property`, o: "de923e73bc870b01344c0f4f30a419e4", dt: null },
  { s: "cacbf1deafd93cf239548aba54586e80", p: `${SH}path`, o: `${CK}hasOntology`, dt: null },
  { s: "cacbf1deafd93cf239548aba54586e80", p: `${SH}nodeKind`, o: `${SH}BlankNodeOrIRI`, dt: null },
  { s: "cacbf1deafd93cf239548aba54586e80", p: `${SH}minCount`, o: "1", dt: `${XSD}integer` },
  { s: "cacbf1deafd93cf239548aba54586e80", p: `${SH}message`, o: "Widget must have at least one ontology definition", dt: `${XSD}string` },
  { s: `${CK}WidgetShape`, p: `${SH}property`, o: "cacbf1deafd93cf239548aba54586e80", dt: null },
  { s: "b6c04175f3c8a15ad534e9fd709f846e", p: `${SH}message`, o: "Widgets may link only through declared edges", dt: `${XSD}string` },
  { s: "b6c04175f3c8a15ad534e9fd709f846e", p: `${SH}select`, o: "SELECT $this ?directComm …", dt: `${XSD}string` },
  { s: `${CK}WidgetShape`, p: `${SH}sparql`, o: "b6c04175f3c8a15ad534e9fd709f846e", dt: null },
  { s: `${CK}InstanceShape`, p: `${SH}targetClass`, o: `${CK}Instance`, dt: null },
  { s: "f2d22300887371d9e58d8ac8a3be4b91", p: `${SH}path`, o: `${CK}sourceEdge`, dt: null },
  { s: "f2d22300887371d9e58d8ac8a3be4b91", p: `${SH}class`, o: `${CK}Edge`, dt: null },
  { s: "f2d22300887371d9e58d8ac8a3be4b91", p: `${SH}minCount`, o: "1", dt: `${XSD}integer` },
  { s: "f2d22300887371d9e58d8ac8a3be4b91", p: `${SH}message`, o: "Instance MUST be traceable to source Edge (provenance requirement)", dt: `${XSD}string` },
  { s: `${CK}InstanceShape`, p: `${SH}property`, o: "f2d22300887371d9e58d8ac8a3be4b91", dt: null },
  { s: `${CK}ProtocolOntologyGraphShape`, p: `${SH}targetObjectsOf`, o: `${RDF}type`, dt: null },
  { s: "a6aacb042efc53e42b721d4f2436a8a0", p: `${SH}message`, o: "Protocol ontology graph is IMMUTABLE - cannot be modified after loading", dt: `${XSD}string` },
  { s: "a6aacb042efc53e42b721d4f2436a8a0", p: `${SH}select`, o: "SELECT $this …", dt: `${XSD}string` },
  { s: `${CK}ProtocolOntologyGraphShape`, p: `${SH}sparql`, o: "a6aacb042efc53e42b721d4f2436a8a0", dt: null },
  { s: `${CK}VersionDeclarationShape`, p: `${SH}targetClass`, o: `${CK}VersionDeclaration`, dt: null },
  { s: "cccf76bc839732e404d84b02b449cb80", p: `${SH}path`, o: `${CK}hasWidgetRef`, dt: null },
  { s: "cccf76bc839732e404d84b02b449cb80", p: `${SH}node`, o: `${CK}WidgetVersionRefShape`, dt: null },
  { s: "cccf76bc839732e404d84b02b449cb80", p: `${SH}minCount`, o: "1", dt: `${XSD}integer` },
  { s: "cccf76bc839732e404d84b02b449cb80", p: `${SH}message`, o: "Version must declare at least one widget ref", dt: `${XSD}string` },
  { s: `${CK}VersionDeclarationShape`, p: `${SH}property`, o: "cccf76bc839732e404d84b02b449cb80", dt: null },
  { s: `${CK}WidgetVersionRefShape`, p: `${SH}targetClass`, o: `${CK}WidgetVersionRef`, dt: null },
  { s: "ae3aa7cd050517d7480ab983b5a7eac1", p: `${SH}path`, o: `${CK}ckRef`, dt: null },
  { s: "ae3aa7cd050517d7480ab983b5a7eac1", p: `${SH}datatype`, o: `${XSD}string`, dt: null },
  { s: "ae3aa7cd050517d7480ab983b5a7eac1", p: `${SH}maxCount`, o: "1", dt: `${XSD}integer` },
  { s: "ae3aa7cd050517d7480ab983b5a7eac1", p: `${SH}pattern`, o: "^[0-9a-f]{7,40}$", dt: `${XSD}string` },
  { s: "ae3aa7cd050517d7480ab983b5a7eac1", p: `${SH}message`, o: "ck_ref must be a hex commit hash (7-40 chars)", dt: `${XSD}string` },
  { s: `${CK}WidgetVersionRefShape`, p: `${SH}property`, o: "ae3aa7cd050517d7480ab983b5a7eac1", dt: null },
];
const types = [
  { shape: `${CK}WidgetShape`, type: `${SH}NodeShape`, class: null },
  { shape: `${CK}InstanceShape`, type: `${SH}NodeShape`, class: null },
  { shape: `${CK}ProtocolOntologyGraphShape`, type: `${SH}NodeShape`, class: null },
  { shape: `${CK}VersionDeclarationShape`, type: `${SH}NodeShape`, class: null },
  { shape: `${CK}WidgetVersionRefShape`, type: `${SH}NodeShape`, class: null },
];
const lists = [
  { head: "f3af862cf45bac4c3a07161132157be9", cell: "f3af862cf45bac4c3a07161132157be9", first: "BasicWidget", rest: `${RDF}nil`, dt: `${XSD}string` },
];

const SHAPES = 'https://example.org/onto/shapes';
const read = (): Layers => layersFrom(statements, types, lists);
const shape = (out: Layers, iri: string) => out.shapes.find((s) => s.iri === iri)!;
const property = (s: Shape, path: string) => s.properties.find((p) => p.path === path)!;
const brief = (cs: Constraint[]) => cs.map((c) => [c.component, c.value]);

// ── the reads ──

test('a shapes graph is read with three SELECTs, each scoped to it and LIMITed', () => {
  const qs = shapeQueries(SHAPES) as { key: string; limit: number; sparql: string }[];
  assert.deepEqual(qs.map((q) => q.key), ['statements', 'types', 'lists']);
  for (const q of qs) {
    assert.equal(queryForm(q.sparql), 'select', q.key);
    assert.ok(q.sparql.includes(`GRAPH <${SHAPES}> {`), q.key);
    assert.equal(q.sparql.split('GRAPH').length - 1, 1, q.key);
    assert.ok(q.sparql.endsWith(`LIMIT ${q.limit}`), q.key);
    assert.equal(q.sparql.split('{').length, q.sparql.split('}').length, q.key);
  }
  assert.ok(qs[2].sparql.includes('?head rdf:rest* ?cell'), 'lists are walked cell by cell');
});

test('the statements read asks for every parameter the layers show, plus paths and messages', () => {
  const [statementsQuery] = shapeQueries(SHAPES) as { sparql: string }[];
  const asked = /FILTER\(\?p IN \(([^)]*)\)\)/.exec(statementsQuery.sparql)![1].split(', ');
  for (const layer of LAYERS) for (const c of layer.components) assert.ok(asked.includes(`sh:${c}`), c);
  for (const p of ['property', 'path', 'severity', 'message', 'inversePath', 'alternativePath', 'zeroOrMorePath', 'select'])
    assert.ok(asked.includes(`sh:${p}`), p);
});

test('a graph name SPARQL cannot hold gets no reads', () => {
  assert.deepEqual(shapeQueries('urn:a b'), []);
  assert.deepEqual(shapeQueries('urn:x>'), []);
  assert.deepEqual(shapeQueries(undefined), []);
});

// ── layers, from a real shapes graph ──

test('every shape with a target is found, named shapes in name order', () => {
  const out = read();
  assert.deepEqual(out.shapes.map((s) => s.iri), ['InstanceShape', 'ProtocolOntologyGraphShape', 'VersionDeclarationShape', 'WidgetShape',
    'WidgetVersionRefShape'].map((n) => CK + n));
  assert.ok(out.shapes.every((s) => s.kind === 'node' && !s.anonymous && s.severity === 'Violation' && !s.deactivated));
  assert.deepEqual(shape(out, `${CK}WidgetShape`).targets, [{ kind: 'class', value: `${CK}Widget` }]);
  assert.deepEqual(shape(out, `${CK}ProtocolOntologyGraphShape`).targets, [{ kind: 'objectsOf', value: `${RDF}type` }]);
  assert.equal(out.capped, false);
  assert.deepEqual(out.incompleteLists, []);
});

test('property shapes sit under their node shape with their path and constraints in layer order', () => {
  const widget = shape(read(), `${CK}WidgetShape`);
  assert.deepEqual(widget.properties.map((p) => p.path).sort(), [`${CK}hasOntology`, `${CK}kind`, `${CK}widgetName`]);
  const name = property(widget, `${CK}widgetName`);
  assert.equal(name.predicate, `${CK}widgetName`);
  assert.equal(name.message, 'Widget must have exactly one valid widgetName (alphanumeric, starts with letter)');
  assert.deepEqual(brief(name.constraints), [['minCount', 1], ['maxCount', 1], ['datatype', `${XSD}string`], ['pattern', '^[a-zA-Z][a-zA-Z0-9_-]*$']]);
  assert.deepEqual(name.constraints.map((c) => c.text), ['1', '1', 'xsd:string', '"^[a-zA-Z][a-zA-Z0-9_-]*$"']);
  assert.deepEqual(brief(property(widget, `${CK}hasOntology`).constraints), [['minCount', 1], ['nodeKind', `${SH}BlankNodeOrIRI`]]);
});

test('sh:in is read as its list, and a SPARQL constraint shows its message', () => {
  const widget = shape(read(), `${CK}WidgetShape`);
  const kind = property(widget, `${CK}kind`).constraints.find((c) => c.component === 'in')!;
  assert.deepEqual([kind.value, kind.text], [['BasicWidget'], '("BasicWidget")']);
  assert.deepEqual(widget.constraints.map((c) => [c.component, c.value, c.text]),
    [['sparql', 'SELECT $this ?directComm …', 'Widgets may link only through declared edges']]);
});

test('sh:node points at the named shape and carries a summary of it', () => {
  const ref = property(shape(read(), `${CK}VersionDeclarationShape`), `${CK}hasWidgetRef`).constraints.find((c) => c.component === 'node')!;
  assert.equal(ref.text, `<${CK}WidgetVersionRefShape>`);
  assert.deepEqual(ref.value, {
    shape: `${CK}WidgetVersionRefShape`, constraints: [],
    properties: [{ shape: 'ae3aa7cd050517d7480ab983b5a7eac1', path: `${CK}ckRef`, constraints: [
      { component: 'maxCount', value: 1, text: '1' },
      { component: 'datatype', value: `${XSD}string`, text: 'xsd:string' },
      { component: 'pattern', value: '^[0-9a-f]{7,40}$', text: '"^[0-9a-f]{7,40}$"' },
    ] }],
  });
});

test('the layers group every constraint by kind, each entry naming its shape and path', () => {
  const { layers } = read();
  assert.deepEqual(Object.keys(layers), ['targets', 'cardinality', 'valueType', 'range', 'logic', 'other']);
  assert.deepEqual(Object.fromEntries(Object.entries(layers).map(([k, v]) => [k, v.length])),
    { targets: 5, cardinality: 8, valueType: 4, range: 2, logic: 2, other: 2 });
  for (const [key, entries] of Object.entries(layers))
    for (const e of entries) assert.equal(key === 'targets' ? 'targets' : layerOf(e.component), key, e.component);
  assert.deepEqual(layers.valueType.find((e) => e.component === 'class'),
    { shape: `${CK}InstanceShape`, property: 'f2d22300887371d9e58d8ac8a3be4b91', path: `${CK}sourceEdge`, severity: 'Violation',
      component: 'class', value: `${CK}Edge`, text: `<${CK}Edge>` });
  assert.ok(layers.other.every((e) => e.component === 'sparql' && e.path === null && e.property === null));
  assert.deepEqual(layers.targets.map((e) => e.component).sort(), ['targetClass', 'targetClass', 'targetClass', 'targetClass', 'targetObjectsOf']);
});

// ── layers, from shapes the real graph does not use ──

const RDFS_CLASS = 'http://www.w3.org/2000/01/rdf-schema#Class';
const more = [
  { s: `${EX}Person`, p: `${SH}severity`, o: `${SH}Warning`, dt: null },
  { s: `${EX}Person`, p: `${SH}closed`, o: 'true', dt: `${XSD}boolean` },
  { s: `${EX}Person`, p: `${SH}ignoredProperties`, o: 'l1', dt: null },
  { s: `${EX}Person`, p: `${SH}property`, o: 'b1', dt: null },
  { s: 'b1', p: `${SH}path`, o: 'p1', dt: null },
  { s: 'p1', p: `${SH}inversePath`, o: `${EX}knows`, dt: null },
  { s: 'b1', p: `${SH}minInclusive`, o: '0', dt: `${XSD}integer` },
  { s: 'b1', p: `${SH}maxExclusive`, o: '1.5', dt: `${XSD}decimal` },
  { s: 'b1', p: `${SH}languageIn`, o: 'l2', dt: null },
  { s: 'b1', p: `${SH}or`, o: 'l3', dt: null },
  { s: 'o1', p: `${SH}datatype`, o: `${XSD}string`, dt: null },
  { s: 'o2', p: `${SH}class`, o: `${EX}Org`, dt: null },
  { s: `${EX}Person`, p: `${SH}property`, o: 'b2', dt: null },
  { s: 'b2', p: `${SH}path`, o: 'p2', dt: null },
  { s: 'p2', p: `${SH}alternativePath`, o: 'l4', dt: null },
  { s: 'b2', p: `${SH}deactivated`, o: 'true', dt: `${XSD}boolean` },
  { s: 'b2', p: `${SH}not`, o: 'n1', dt: null },
  { s: 'n1', p: `${SH}hasValue`, o: 'x', dt: `${XSD}string` },
  { s: `${EX}Person`, p: `${SH}property`, o: 'b3', dt: null },
  { s: 'b3', p: `${SH}path`, o: 'p3', dt: null },
  { s: 'p3', p: `${SH}inversePath`, o: 'seq2', dt: null },
  { s: `${EX}Person`, p: `${SH}property`, o: 'b4', dt: null },
  { s: 'b4', p: `${SH}path`, o: 'p4', dt: null },
  { s: 'p4', p: `${SH}zeroOrMorePath`, o: `${RDF}rest`, dt: null },
  { s: 'b4', p: `${SH}order`, o: '1', dt: `${XSD}integer` },
  { s: `${EX}AgeShape`, p: `${SH}targetSubjectsOf`, o: `${EX}age`, dt: null },
  { s: `${EX}AgeShape`, p: `${SH}path`, o: `${EX}age`, dt: null },
  { s: `${EX}AgeShape`, p: `${SH}maxCount`, o: '1', dt: `${XSD}integer` },
  { s: `${EX}AgeShape`, p: `${SH}lessThan`, o: `${EX}limit`, dt: null },
  { s: 'param', p: `${SH}path`, o: `${SH}class`, dt: null },
  { s: 'param', p: `${SH}nodeKind`, o: `${SH}IRI`, dt: null },
  { s: `${EX}Broken`, p: `${SH}targetNode`, o: `${EX}n`, dt: null },
  { s: `${EX}Broken`, p: `${SH}in`, o: 'lb', dt: null },
];
const moreTypes = [
  { shape: `${EX}Person`, type: `${SH}NodeShape`, class: RDFS_CLASS },
  { shape: `${EX}AgeShape`, type: `${SH}PropertyShape`, class: null },
];
const moreLists = [
  { head: 'l1', cell: 'l1', first: `${RDF}type`, rest: `${RDF}nil`, dt: null },
  { head: 'l2', cell: 'l2', first: 'en', rest: 'l2b', dt: `${XSD}string` },
  { head: 'l2', cell: 'l2b', first: 'de', rest: `${RDF}nil`, dt: `${XSD}string` },
  { head: 'l3', cell: 'l3', first: 'o1', rest: 'l3b', dt: null },
  { head: 'l3', cell: 'l3b', first: 'o2', rest: `${RDF}nil`, dt: null },
  { head: 'l4', cell: 'l4', first: `${EX}a`, rest: 'l4b', dt: null },
  { head: 'l4', cell: 'l4b', first: 'seq', rest: `${RDF}nil`, dt: null },
  { head: 'seq', cell: 'seq', first: `${EX}b`, rest: 'seqb', dt: null },
  { head: 'seq', cell: 'seqb', first: `${EX}c`, rest: `${RDF}nil`, dt: null },
  { head: 'seq2', cell: 'seq2', first: `${EX}d`, rest: 'seq2b', dt: null },
  { head: 'seq2', cell: 'seq2b', first: `${EX}e`, rest: `${RDF}nil`, dt: null },
  { head: 'lb', cell: 'lb', first: 'only', rest: 'missing', dt: `${XSD}string` },
];
// Answers may come in any order, and as the query tool's data rather than bare rows.
const readMore = (): Layers => layersFrom({ rows: moreLists, capped: false }, moreTypes, more);

test('a shape that is also a class targets it implicitly; a property shape can stand on its own', () => {
  const out = readMore();
  assert.deepEqual(out.shapes.map((s) => s.iri), [`${EX}AgeShape`, `${EX}Broken`, `${EX}Person`]);
  const person = shape(out, `${EX}Person`);
  assert.deepEqual(person.targets, [{ kind: 'class', value: `${EX}Person`, implicit: true }]);
  assert.equal(person.severity, 'Warning');
  assert.deepEqual(person.constraints.map((c) => [c.component, c.value, c.text]),
    [['closed', true, 'true'], ['ignoredProperties', [`${RDF}type`], '(rdf:type)']]);
  const age = shape(out, `${EX}AgeShape`);
  assert.deepEqual([age.kind, age.path, age.predicate], ['property', `${EX}age`, `${EX}age`]);
  assert.deepEqual(age.targets, [{ kind: 'subjectsOf', value: `${EX}age` }]);
  assert.deepEqual(brief(age.constraints), [['maxCount', 1], ['lessThan', `${EX}limit`]]);
  assert.deepEqual(out.layers.targets.find((e) => e.implicit),
    { shape: `${EX}Person`, property: null, path: null, component: 'targetClass', value: `${EX}Person`, text: `<${EX}Person>`,
      severity: 'Warning', implicit: true });
});

test('inverse, alternative and sequence paths are written as SPARQL paths', () => {
  const person = shape(readMore(), `${EX}Person`);
  const inverse = person.properties.find((p) => p.iri === 'b1')!;
  assert.deepEqual([inverse.path, inverse.predicate, inverse.inverse], [`^<${EX}knows>`, `${EX}knows`, true]);
  const alt = person.properties.find((p) => p.iri === 'b2')!;
  assert.deepEqual([alt.path, alt.predicate, alt.deactivated], [`(<${EX}a>|<${EX}b>/<${EX}c>)`, null, true]);
  const back = person.properties.find((p) => p.iri === 'b3')!;
  assert.deepEqual([back.path, back.predicate, back.inverse], [`^(<${EX}d>/<${EX}e>)`, null, true]);
  assert.equal(person.properties.find((p) => p.iri === 'b4')!.path, 'rdf:rest*');
  assert.equal(person.properties[0].iri, 'b4', 'sh:order puts it first');
});

test('ranges, language lists and logic read with their values; a property shape keeps its own severity', () => {
  const out = readMore();
  const b1 = shape(out, `${EX}Person`).properties.find((p) => p.iri === 'b1')!;
  assert.equal(b1.severity, 'Violation');
  assert.deepEqual(b1.constraints.map((c) => [c.component, c.text]), [
    ['minInclusive', '0'], ['maxExclusive', '1.5'], ['languageIn', '("en" "de")'],
    ['or', '[datatype xsd:string] | [class <http://example.org/Org>]'],
  ]);
  assert.deepEqual(b1.constraints.find((c) => c.component === 'or')!.value, [
    { shape: 'o1', constraints: [{ component: 'datatype', value: `${XSD}string`, text: 'xsd:string' }] },
    { shape: 'o2', constraints: [{ component: 'class', value: `${EX}Org`, text: `<${EX}Org>` }] },
  ]);
  const not = shape(out, `${EX}Person`).properties.find((p) => p.iri === 'b2')!.constraints[0];
  assert.deepEqual([not.component, not.text], ['not', '[hasValue "x"]']);
  assert.deepEqual(out.layers.range.map((e) => [e.shape, e.property, e.path, e.component]), [
    [`${EX}Person`, 'b1', `^<${EX}knows>`, 'minInclusive'], [`${EX}Person`, 'b1', `^<${EX}knows>`, 'maxExclusive'],
    [`${EX}Person`, 'b1', `^<${EX}knows>`, 'languageIn'],
  ]);
  assert.deepEqual(out.layers.other.map((e) => [e.shape, e.property, e.path, e.component]), [[`${EX}AgeShape`, `${EX}AgeShape`, `${EX}age`, 'lessThan']]);
});

test('a blank shape nothing refers to is not shown, and a list that does not reach its end says so', () => {
  const out = readMore();
  assert.ok(!out.shapes.some((s) => s.iri === 'param'));
  assert.deepEqual(out.incompleteLists, ['lb']);
  assert.deepEqual(shape(out, `${EX}Broken`).constraints.map((c) => c.value), [['only']]);
});

test('an answer cut at its limit marks the whole read as capped', () => {
  assert.equal(layersFrom({ rows: statements, capped: true }, types, lists).capped, true);
  assert.equal(layersFrom({ outcome: 'result', data: { rows: statements, capped: true } }, types).capped, true);
});

test('no answers, or empty ones, give no shapes and empty layers', () => {
  for (const out of [layersFrom(), layersFrom([], [], []), layersFrom(null, undefined, { rows: [] })] as Layers[]) {
    assert.deepEqual(out.shapes, []);
    assert.deepEqual(out.layers, { targets: [], cardinality: [], valueType: [], range: [], logic: [], other: [] });
    assert.deepEqual([out.capped, out.incompleteLists], [false, []]);
  }
});

// ── results ──

// The engine's report, as its validation guide prints it.
const report = {
  mode: 'native', conforms: false, data_triples: 5, shapes_triples: 10, elapsed_ms: 2.0, act_recorded: true, act_id: 5,
  results: [
    { focusNode: 'http://example.org/carol', resultPath: 'http://xmlns.com/foaf/0.1/age', resultMessage: 'MinCount(1) not satisfied',
      resultSeverity: 'sh:Violation', sourceConstraintComponent: `${SH}MinCountConstraintComponent`,
      sourceShape: '_:f56554c1b96c6184f1d9df50c5c2d487', value: null },
  ],
};
const carol = {
  focus: 'http://example.org/carol', path: 'http://xmlns.com/foaf/0.1/age', value: null, severity: 'Violation',
  message: 'MinCount(1) not satisfied', component: 'minCount', componentIri: `${SH}MinCountConstraintComponent`,
  layer: 'cardinality', shape: 'f56554c1b96c6184f1d9df50c5c2d487',
};

test('the validate tool\'s answer flattens to one result per violation, linked to its focus node', () => {
  const data = { verdict: 'violations', focus_node_count: 4, target_classes: 1, other_target_kinds: 0, report };
  assert.deepEqual(resultsFrom(data), [carol]);
  assert.deepEqual(resultsFrom({ outcome: 'result', door: 'bench.door', data }), [carol]);
  assert.deepEqual(resultsFrom(report), [carol]);
});

test('the admit tool\'s validate stage is read as well', () => {
  const admit = { admitted: false, stopped_at: 'validate', stages: { validate: { verdict: 'violations', focus_node_count: 1, violations: [{ path: 'urn:p' }] } } };
  assert.deepEqual(resultsFrom(admit), [{ focus: null, path: 'urn:p', value: null, severity: 'Violation', message: null,
    component: null, componentIri: null, layer: null, shape: null }]);
});

test('results come most serious first, with components and severities named the way the layers name them', () => {
  const results = resultsFrom({ report: { conforms: false, results: [
    { focusNode: 'urn:c', resultSeverity: `${SH}Info`, sourceConstraintComponent: 'sh:ClassConstraintComponent' },
    { focusNode: 'urn:b', resultSeverity: 'sh:Warning', sourceConstraintComponent: `${SH}SPARQLConstraintComponent`, resultMessage: ['one', 'two'] },
    { focusNode: '_:b9', resultSeverity: 'sh:Violation', sourceConstraintComponent: `${SH}InConstraintComponent`, value: 'z' },
    { focusNode: 'urn:a', sourceConstraintComponent: `${SH}QualifiedMinCountConstraintComponent` },
  ] } }) as Result[];
  assert.deepEqual(results.map((r) => [r.focus, r.severity, r.component, r.layer]), [
    ['b9', 'Violation', 'in', 'logic'], ['urn:a', 'Violation', 'qualifiedMinCount', 'cardinality'],
    ['urn:b', 'Warning', 'sparql', 'other'], ['urn:c', 'Info', 'class', 'valueType'],
  ]);
  assert.equal(results[2].message, 'one; two');
  assert.equal(results[3].componentIri, `${SH}ClassConstraintComponent`);
  assert.deepEqual(SEVERITIES, ['Violation', 'Warning', 'Info']);
});

test('a conforming report, a refusal, a fault or nothing at all give no results', () => {
  for (const answer of [undefined, null, {}, [], 'text', { verdict: 'conforms', report: { conforms: true, results: [] } },
    { verdict: 'VACUOUS', report: { conforms: 'true' } }, { outcome: 'refusal', message: 'validate requires lifecycle state' },
    { outcome: 'fault', message: 'the console server could not be reached' }, { report: { results: 'not json' } }])
    assert.deepEqual(resultsFrom(answer), []);
});

test('results that arrive as a JSON string are read', () => {
  assert.deepEqual(resultsFrom({ report: { results: JSON.stringify(report.results) } }), [carol]);
});

// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { badgeText, badgesFrom } from '../src/lib/shacl.js';

test('badges count each layer\'s constraints per targeted class or named node', () => {
  const read = {
    shapes: [
      { iri: 'urn:s:Person', targets: [{ kind: 'class', value: 'urn:c:Person' }] },
      { iri: 'urn:s:Both', targets: [{ kind: 'class', value: 'urn:c:Person' }, { kind: 'class', value: 'urn:c:Org' }] },
      { iri: 'urn:s:Node', targets: [{ kind: 'node', value: 'urn:n:1' }] },
      { iri: 'urn:s:Empty', targets: [{ kind: 'class', value: 'urn:c:Bare' }] },
    ],
    layers: {
      targets: [{ shape: 'urn:s:Person' }],
      cardinality: [{ shape: 'urn:s:Person' }, { shape: 'urn:s:Person' }, { shape: 'urn:s:Both' }, { shape: 'urn:s:Node' }],
      valueType: [{ shape: 'urn:s:Both' }],
      range: [],
    },
  };
  const b = badgesFrom(read);
  assert.deepEqual(b.get('urn:c:Person'), { cardinality: 3, valueType: 1 });
  assert.deepEqual(b.get('urn:c:Org'), { cardinality: 1, valueType: 1 });
  assert.deepEqual(b.get('urn:c:Bare'), {});
  assert.deepEqual(b.get('urn:n:1'), { cardinality: 1 }, 'a node targeted by name carries a badge too');
  assert.equal(badgesFrom().size, 0);
});

test('a badge reads as letters and counts, with the layer names in its tooltip', () => {
  assert.deepEqual(badgeText({ cardinality: 3, valueType: 1, logic: 2 }), {
    text: 'C3 T1 L2', title: 'Cardinality: 3\nValue type: 1\nEnumerations & logic: 2',
  });
  assert.equal(badgeText({}).text, 'target');
});

test('where the shapes apply: one read per kind of target, the shapes graph left out', async () => {
  const { applyQueries, appliesFrom } = await import('../src/lib/shacl.js');
  const read = { shapes: [
    { iri: 'urn:s:1', targets: [{ kind: 'class', value: 'urn:c:Person' }, { kind: 'node', value: 'urn:n:ada' }] },
    { iri: 'urn:s:2', targets: [{ kind: 'class', value: 'urn:c:Person' }, { kind: 'subjectsOf', value: 'urn:p:knows' }] },
    { iri: 'urn:s:3', deactivated: true, targets: [{ kind: 'class', value: 'urn:c:Off' }] },
  ] };
  const q = applyQueries(read);
  assert.match(q.classes, /FILTER\(\?c IN \(<urn:c:Person>\)\)/, 'each class once; a deactivated shape left out');
  assert.doesNotMatch(q.classes, /\?g (!=|IN)/, 'no FILTER on a graph variable: the engine cannot translate it');
  assert.doesNotMatch(q.classes + q.nodes, /VALUES/, 'VALUES scans every quad on 0.6.44; IN keeps to the index');
  assert.match(q.nodes, /FILTER\(\?s IN \(<urn:n:ada>\)\)/);
  assert.equal(applyQueries({ shapes: [] }).classes, null);
  assert.equal(applyQueries({ shapes: [{ iri: 'x', targets: [{ kind: 'class', value: 'bad iri>' }] }] }).classes, null, 'a name SPARQL cannot hold is left out');
  const rows = appliesFrom({ rows: [{ g: 'urn:g:a', n: '3' }, { g: 'urn:g:b', n: '12' }] }, { rows: [{ g: 'urn:g:a', n: '1' }] });
  assert.deepEqual(rows, [{ g: 'urn:g:b', classes: 12, nodes: 0 }, { g: 'urn:g:a', classes: 3, nodes: 1 }]);
  assert.deepEqual(appliesFrom(null, null), []);
  assert.deepEqual(appliesFrom({ rows: [{ g: 'urn:shapes', n: '2' }, { g: 'urn:g:a', n: '1' }] }, null, 'urn:shapes'), [{ g: 'urn:g:a', classes: 1, nodes: 0 }], 'the shapes graph itself left out');
});

test('a deactivated shape gives the lens no target, no badge and no constrained link', async () => {
  const { lensFromRead } = await import('../src/lib/shacl.js');
  const read = {
    shapes: [
      { iri: 'urn:s:on', deactivated: false, targets: [{ kind: 'class', value: 'urn:c:On' }] },
      { iri: 'urn:s:off', deactivated: true, targets: [{ kind: 'class', value: 'urn:c:Off' }] },
    ],
    layers: { cardinality: [{ shape: 'urn:s:on' }, { shape: 'urn:s:off' }] },
  };
  const lens = lensFromRead(read, 'urn:shapes');
  assert.deepEqual([...lens.targets], ['urn:c:On']);
  assert.deepEqual([...lens.badges.keys()], ['urn:c:On']);
});
