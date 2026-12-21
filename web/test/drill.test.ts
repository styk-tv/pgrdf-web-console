import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error — the UI is plain JavaScript with no type declarations
import { classModel, crumb, drillable, drillQueries, iriModel, isIri, PER_HUB, schemaModel, zoomPage } from '../src/graph/drill.js';

const G = 'urn:ds41f:predict:390';

test('every drill query names its graph, so it never reads the union of all graphs', () => {
  for (const q of [
    drillQueries.instances(G, 'urn:ds41f#RouteFamily'),
    drillQueries.out(G, 'urn:ds41f/C.L0.E0'),
    drillQueries.in(G, 'urn:ds41f/C.L0.E0'),
    drillQueries.uses(G, 'urn:ds41f#to'),
    drillQueries.degreeOut(G, 'urn:ds41f/C.L0.E0'),
    drillQueries.degreeIn(G, 'urn:ds41f/C.L0.E0'),
  ]) {
    assert.match(q, new RegExp(`GRAPH <${G}>`));
    assert.match(q, /LIMIT \d+$/);
  }
});

test('a name SPARQL cannot write is not drilled into', () => {
  assert.equal(drillable({ kind: 'iri', graph: G, iri: 'urn:x' }), true);
  assert.equal(drillable({ kind: 'iri', graph: G, iri: 'urn:x> } DROP' }), false);
  assert.equal(drillable({ kind: 'schema', graph: 'has space' }), false);
});

test('a term is an IRI only when it has a scheme and no spaces', () => {
  assert.equal(isIri('urn:ds41f#to'), true);
  assert.equal(isIri('http://www.w3.org/1999/02/22-rdf-syntax-ns#type'), true);
  assert.equal(isIri('code'), false);
  assert.equal(isIri('type User struct { Name'), false);
  assert.equal(isIri('    '), false);
  assert.equal(isIri(8), false);
});

test('the schema level: the graph in the middle, a hub for classes and one for predicates', () => {
  const m = schemaModel(
    { iri: G, asserted: 486350 },
    [['urn:ds41f#NextLink', 80718], ['urn:ds41f#RouteFamily', 16]],
    [['urn:ds41f#to', 80718]],
  );
  const ids = m.nodes.map((n: { id: string }) => n.id);
  assert.deepEqual(ids, ['c', 'h:classes', 'class:urn:ds41f#NextLink', 'class:urn:ds41f#RouteFamily', 'h:predicates', 'pred:urn:ds41f#to']);
  assert.equal(m.nodes[0].kind, 'door');
  const big = m.nodes.find((n: { id: string }) => n.id === 'class:urn:ds41f#NextLink');
  const small = m.nodes.find((n: { id: string }) => n.id === 'class:urn:ds41f#RouteFamily');
  assert.equal(big.label, 'NextLink');
  assert.ok(big.size > small.size, 'the bigger class has the longer bar');
  assert.ok(m.edges.every((e: { from: string; to: string }) => ids.includes(e.from) && ids.includes(e.to)));
  assert.ok(m.nodes.every((n: { w: number }) => n.w > 0), 'every box is sized');
});

test('the schema level before its parts arrive is only the graph', () => {
  const m = schemaModel({ iri: G, asserted: 1 }, null, null, 'reading classes…');
  assert.equal(m.nodes.length, 1);
  assert.equal(m.nodes[0].sub, 'reading classes…');
});

test('the class level: instances point at their class, each drawn once', () => {
  const m = classModel(G, 'urn:ds41f#RouteFamily', 16, [{ s: 'urn:ds41f/Y.k16.j0' }, { s: 'urn:ds41f/Y.k16.j1' }, { s: 'urn:ds41f/Y.k16.j0' }]);
  assert.equal(m.nodes.filter((n: { id: string }) => n.id !== 'page').length, 3);
  assert.equal(m.nodes.at(-1).id, 'page', '13 not read yet: a box for the next page');
  assert.equal(m.nodes[0].sub, '2 of 16 shown');
  assert.ok(m.edges.every((e: { to: string }) => e.to === 'c'));
  // A nameless instance is named as a blank node, not by its raw id.
  const b = classModel(G, 'urn:c', 1, [{ s: 'b0ae714a7f8b4f71' }]).nodes[1];
  assert.equal(b.role, 'blank');
  assert.equal(b.label, '_:b0ae714a…');
  assert.equal(b.sub, 'blank node');
});

test('the IRI level: links out through a hub per predicate, links in through another', () => {
  const me = 'urn:ds41f/C.L0.E0';
  const m = iriModel(
    G, me,
    [
      { p: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', o: 'urn:ds41f#ContextLabel' },
      { p: 'urn:ds41f#domain', o: 'code' },
      { p: 'urn:ds41f#strongestFor', o: '    ' },
      { p: 'urn:ds41f#strongestFor', o: '   ' },
      { p: 'urn:ds41f#self', o: me },
    ],
    [{ s: 'urn:ds41f/L0.E0', p: 'urn:ds41f#of' }, { s: 'urn:ds41f#ContextLabel', p: 'urn:ds41f#sees' }],
  );
  const byId = new Map(m.nodes.map((n: { id: string }) => [n.id, n]));
  assert.equal(byId.get('h:out:urn:ds41f#strongestFor').val, '2');
  assert.equal(byId.get('h:in:urn:ds41f#of').label, '← of');
  assert.equal(byId.get('t:urn:ds41f#ContextLabel').role, 'iri', 'met out and in, drawn once');
  assert.equal(m.nodes.filter((n: { role: string }) => n.role === 'lit').length, 3);
  assert.ok(m.edges.some((e: { from: string; to: string }) => e.from === 'h:out:urn:ds41f#self' && e.to === 'c'), 'a link to itself goes back to the middle');
  assert.ok(m.edges.some((e: { from: string; to: string }) => e.from === 't:urn:ds41f/L0.E0' && e.to === 'h:in:urn:ds41f#of'));
});

test('the trail names each level by its local name', () => {
  assert.equal(crumb({ kind: 'schema', graph: G }), '390');
  assert.equal(crumb({ kind: 'class', graph: G, cls: 'urn:ds41f#RouteFamily' }), 'RouteFamily');
  assert.equal(crumb({ kind: 'iri', graph: G, iri: 'urn:ds41f/Y.k16.j0' }), 'Y.k16.j0');
});

test('a predicate with many links shows PER_HUB of them and one box for the rest', () => {
  const me = 'urn:x/me';
  const inRows = Array.from({ length: 40 }, (_, i) => ({ s: `urn:x/s${i}`, p: 'urn:x#of' }));
  const m = iriModel(G, me, [], inRows);
  const leaves = m.nodes.filter((n: { id: string }) => n.id.startsWith('t:'));
  assert.equal(leaves.length, PER_HUB);
  const more = m.nodes.find((n: { role: string }) => n.role === 'more');
  assert.equal(more.label, `+ ${40 - PER_HUB} more`);
  assert.equal(more.dir, 'in');
  assert.equal(m.nodes.find((n: { id: string }) => n.id === 'h:in:urn:x#of').val, '40');
  assert.match(drillQueries.along(G, me, 'urn:x#of', 'in'), new RegExp(`GRAPH <${G}> \\{ \\?s <urn:x#of> <${me}> \\}`));
});

test('the trail goes into the address and comes back out the same', async () => {
  // @ts-expect-error — the UI is plain JavaScript with no type declarations
  const { trailToSearch, trailFromSearch } = await import('../src/graph/drill.js');
  const trail = [
    { kind: 'schema', graph: G },
    { kind: 'class', graph: G, cls: 'urn:ds41f#RouteFamily' },
    { kind: 'iri', graph: G, iri: 'urn:ds41f/Y.k16.j0' },
  ];
  const search = trailToSearch('?graph=keep', trail);
  assert.match(search, /^\?graph=keep&at=g%3A/);
  assert.deepEqual(trailFromSearch(search), trail);
  assert.equal(trailToSearch('?at=g%3Aurn%3Ax', []), '');
});

test('a trail from the address stops at a name SPARQL cannot write, and needs a graph first', async () => {
  // @ts-expect-error — the UI is plain JavaScript with no type declarations
  const { trailFromSearch } = await import('../src/graph/drill.js');
  assert.deepEqual(trailFromSearch('?at=t%3Aurn%3Ax'), []);
  const t = trailFromSearch(`?at=${encodeURIComponent(`g:${G}`)}&at=${encodeURIComponent('t:urn:x> } DROP')}&at=${encodeURIComponent('t:urn:y')}`);
  assert.deepEqual(t, [{ kind: 'schema', graph: G }]);
});

test('rows draw as subject → object, a busy term becomes a hub, literals stay leaves', async () => {
  // @ts-expect-error — the UI is plain JavaScript with no type declarations
  const { rowsModel, trailToSearch } = await import('../src/graph/drill.js');
  const cols = [{ v: 'g' }, { v: 's' }, { v: 'p' }, { v: 'o' }];
  const rows = [
    [G, 'urn:x/a', 'urn:x#knows', 'urn:x/b'],
    [G, 'urn:x/a', 'urn:x#knows', 'urn:x/c'],
    [G, 'urn:x/a', 'urn:x#name', 'Alice'],
    [G, 'urn:x/a', 'urn:x#knows', 'urn:x/b'],
    [G, 'urn:x/b', 'urn:x#name', ''],
  ];
  const m = rowsModel(cols, rows, 'people');
  const a = m.nodes.find((n: { id: string }) => n.id === 't:urn:x/a');
  assert.equal(a.kind, 'ns', 'three links make a hub');
  assert.equal(a.count, 3);
  assert.equal(m.nodes.filter((n: { role: string }) => n.role === 'lit').length, 1, 'an empty value draws nothing');
  assert.equal(m.edges.length, 3, 'a repeated row is one edge');
  assert.equal(m.edges.find((e: { to: string }) => e.to === 't:urn:x/c').p, 'urn:x#knows');
  assert.equal(trailToSearch('', [{ kind: 'schema', graph: G }, { kind: 'rows', graph: G, label: 'people' }]), `?at=${encodeURIComponent(`g:${G}`)}`);
});

test('rows past the cap are counted, not drawn', async () => {
  // @ts-expect-error — the UI is plain JavaScript with no type declarations
  const { rowsModel, ROWS_DRAWN } = await import('../src/graph/drill.js');
  const rows = Array.from({ length: 400 }, (_, i) => [`urn:x/s${i}`, `urn:x/o${i}`]);
  const m = rowsModel([{ v: 'a' }, { v: 'b' }], rows);
  assert.ok(m.nodes.length <= ROWS_DRAWN);
  assert.ok(m.dropped > 0);
});

test('where an IRI lives: one row per graph, the graph in focus first, then the busiest', async () => {
  // @ts-expect-error — the UI is plain JavaScript with no type declarations
  const { whereFrom, whereQueries } = await import('../src/graph/drill.js');
  const q = whereQueries('urn:x/a');
  assert.match(q.out, /GRAPH \?g \{ <urn:x\/a> \?p \?o \} \} GROUP BY \?g LIMIT 20$/);
  assert.match(q.in, /GRAPH \?g \{ \?s \?p <urn:x\/a> \}/);
  const list = whereFrom([{ g: 'urn:g1', n: '2' }, { g: 'urn:g2', n: '9' }], [{ g: 'urn:g1', n: '1' }, { g: 'urn:g3', n: '30' }], 'urn:g1');
  assert.deepEqual(list.map((e: { g: string }) => e.g), ['urn:g1', 'urn:g3', 'urn:g2']);
  assert.deepEqual(list[0], { g: 'urn:g1', out: 2, in: 1 });
});

test('a literal is told by DATATYPE or LANG, not by how its text looks', async () => {
  const { isLiteralRow, literalSub } = await import('../src/graph/drill.js');
  assert.equal(isLiteralRow({ o: 'http://example.org/x', dt: null, lang: '' }), false);
  // An xsd:anyURI-looking string is still a literal.
  assert.equal(isLiteralRow({ o: 'http://example.org/x', dt: 'http://www.w3.org/2001/XMLSchema#string', lang: '' }), true);
  // pgRDF 0.6.44 gives a language-tagged literal no DATATYPE: LANG decides.
  assert.equal(isLiteralRow({ o: 'Activity', dt: null, lang: 'en' }), true);
  // Rows without the columns fall back to the text.
  assert.equal(isLiteralRow({ o: 'two words' }), true);
  assert.equal(isLiteralRow({ o: 'urn:x' }), false);
  assert.equal(literalSub({ lang: 'en' }), '@en');
  assert.equal(literalSub({ dt: 'http://www.w3.org/2001/XMLSchema#integer', lang: '' }), 'xsd:integer');
  assert.equal(literalSub({}), 'literal');
});

test('true counts: every predicate shows, "drawn of total", and "+ N more" knows N', async () => {
  const { degreeMap } = await import('../src/graph/drill.js');
  const me = 'urn:me';
  const out = Array.from({ length: 3 }, (_, i) => ({ p: 'urn:p', o: `urn:o${i}`, dt: null, lang: '' }));
  out.push({ p: 'urn:label', o: 'Me', dt: null, lang: 'en' });
  const degrees = { out: degreeMap([{ p: 'urn:p', n: '340' }, { p: 'urn:label', n: '1' }, { p: 'urn:cut', n: '7' }]), in: new Map() };
  const m = iriModel(G, me, out, [], '', degrees);
  const hub = (p: string) => m.nodes.find((n: { id: string }) => n.id === `h:out:${p}`);
  assert.equal(hub('urn:p').val, '3 of 340');
  assert.equal(hub('urn:label').val, '1');
  // A predicate the capped rows never reached still has its hub, and its "+ 7 more".
  assert.equal(hub('urn:cut').val, '0 of 7');
  const more = m.nodes.find((n: { id: string }) => n.id === 'm:h:out:urn:p');
  assert.equal(more.label, '+ 337 more');
  assert.ok(m.nodes.some((n: { id: string }) => n.id === 'm:h:out:urn:cut'));
  // The literal box says its language.
  const lit = m.nodes.find((n: { role: string }) => n.role === 'lit');
  assert.equal(lit.sub, '@en');
});

test('blank nodes are their own kind: subjects that are not IRIs, objects with no type, language or IRI form', () => {
  const me = 'urn:me';
  const m = iriModel(G, me, [{ p: 'urn:p', o: 'c0b489d7c6b45cf', dt: null, lang: '' }], [{ s: 'f6f0ad24436', p: 'urn:q' }]);
  const blanks = m.nodes.filter((n: { role: string }) => n.role === 'blank');
  assert.equal(blanks.length, 2);
  assert.ok(blanks.every((n: { label: string; sub: string }) => n.label.startsWith('_:') && n.sub === 'blank node'));
});

test('expanding a term joins its links into the drawing; a term met again is the same box', async () => {
  const { expandModel, splitFrontier, frontierOf, EXPAND_PER_PRED } = await import('../src/graph/drill.js');
  const me = 'urn:me';
  const base = iriModel(G, me, [{ p: 'urn:knows', o: 'urn:you', dt: null, lang: '' }, { p: 'urn:knows', o: 'urn:them', dt: null, lang: '' }], []);
  assert.deepEqual(frontierOf(base, new Set()).sort(), ['urn:them', 'urn:you']);
  const ex = splitFrontier(
    [
      { x: 'urn:you', p: 'urn:knows', o: 'urn:them', dt: null, lang: '' },
      { x: 'urn:you', p: 'urn:name', o: 'You', dt: null, lang: 'en' },
      ...Array.from({ length: EXPAND_PER_PRED + 3 }, (_, i) => ({ x: 'urn:you', p: 'urn:likes', o: `urn:l${i}`, dt: null, lang: '' })),
    ],
    [{ x: 'urn:you', s: 'urn:me', p: 'urn:knows' }],
  );
  const m = expandModel(base, ex);
  const you = m.nodes.find((n: { id: string }) => n.id === 't:urn:you');
  assert.ok(you.expanded);
  assert.match(you.sub, /1 literal/);
  assert.match(you.sub, /\+3 not drawn/);
  // you → them joins two boxes already there; no second "them" box.
  assert.equal(m.nodes.filter((n: { id: string }) => n.id === 't:urn:them').length, 1);
  assert.ok(m.edges.some((e: { from: string; to: string; label?: string }) => e.from === 't:urn:you' && e.to === 't:urn:them' && e.label === 'urn:knows'));
  // me → you (the in-row) is already drawn through me's own urn:knows group: no second line.
  assert.ok(!m.edges.some((e: { from: string; to: string }) => e.from === 'c' && e.to === 't:urn:you'));
  assert.ok(m.edges.some((e: { from: string; to: string }) => e.from === 'h:out:urn:knows' && e.to === 't:urn:you'));
  assert.equal(m.nodes.filter((n: { id: string }) => n.id.startsWith('t:urn:l')).length, EXPAND_PER_PRED);
  assert.notEqual(m.key, base.key);
  // The base is untouched.
  assert.ok(!base.nodes.find((n: { id: string }) => n.id === 't:urn:you').expanded);
  assert.deepEqual(frontierOf(m, new Set(['urn:you'])).includes('urn:you'), false);
});

test('expansions grow the same drawing whatever order they were made in', async () => {
  const { expandModel } = await import('../src/graph/drill.js');
  const base = iriModel(G, 'urn:me', [{ p: 'urn:knows', o: 'urn:x', dt: null, lang: '' }], []);
  // urn:y is only drawn once urn:x is expanded; its own expansion was recorded first.
  const ex = new Map([
    ['urn:y', { out: [{ p: 'urn:knows', o: 'urn:z', dt: null, lang: '' }], in: [] }],
    ['urn:x', { out: [{ p: 'urn:knows', o: 'urn:y', dt: null, lang: '' }], in: [] }],
  ]);
  const m = expandModel(base, ex);
  assert.ok(m.nodes.some((n: { id: string }) => n.id === 't:urn:z'), 'urn:z is drawn');
  assert.equal(m.nodes.find((n: { id: string }) => n.id === 't:urn:y')?.expanded, true);
});

test('an expanded term counts the links its flags fold, and keeps its namespace apart', async () => {
  const { expandModel, splitFrontier } = await import('../src/graph/drill.js');
  const { flagger, DEFAULT_FLAGS } = await import('../src/graph/flags.js');
  const flag = flagger(DEFAULT_FLAGS);
  const me = 'urn:me';
  const base = iriModel(G, me, [{ p: 'urn:knows', o: 'urn:you', dt: null, lang: '' }], [], '', null, flag);
  const ex = splitFrontier(
    [
      { x: 'urn:you', p: 'http://www.w3.org/2000/01/rdf-schema#seeAlso', o: 'urn:x', dt: null, lang: '' },
      { x: 'urn:you', p: 'urn:likes', o: 'urn:tea', dt: null, lang: '' },
    ],
    [],
  );
  const you = expandModel(base, ex, flag).nodes.find((n: { id: string }) => n.id === 't:urn:you');
  assert.equal(you.folded, 1);
  assert.match(you.sub, /1 folded/);
  assert.equal(typeof you.ns, 'string');
});

test('the class map: links between classes, declared domain → range, the subclass tree; meta links folded', async () => {
  const { classMapModel, MAP_CLASSES } = await import('../src/graph/drill.js');
  const { flagger, DEFAULT_FLAGS } = await import('../src/graph/flags.js');
  const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
  const OWL = 'http://www.w3.org/2002/07/owl#';
  const part = {
    links: [
      ['urn:A', 'urn:knows', 'urn:B', 21],
      ['urn:A', 'urn:likes', 'urn:B', 4],
      ['urn:A', 'urn:self', 'urn:A', 2],
      [`${OWL}ObjectProperty`, `${RDFS}domain`, `${OWL}Class`, 56],
    ],
    declared: [['urn:p', 'urn:B', 'urn:C'], ['urn:name', 'urn:B', 'http://www.w3.org/2001/XMLSchema#string'], ['urn:q', null, 'urn:C']],
    subclass: [['urn:C', 'urn:A'], ['urn:C', 'b4686']],
    truncated: [],
  };
  const m = classMapModel({ iri: 'urn:g' }, part, [['urn:A', 900]], flagger(DEFAULT_FLAGS));
  const ids = m.nodes.map((n: { id: string }) => n.id).sort();
  assert.deepEqual(ids, ['class:urn:A', 'class:urn:B', 'class:urn:C']);
  const ab = m.edges.find((e: { id: string }) => e.id === 'm:uses:urn:A>urn:B');
  assert.equal(ab.label, 'urn:knows +1 · 25');
  assert.ok(m.edges.some((e: { kind: string; from: string; to: string }) => e.kind === 'rel decl' && e.from === 'class:urn:B' && e.to === 'class:urn:C'));
  assert.ok(m.edges.some((e: { kind: string; from: string }) => e.kind === 'sub' && e.from === 'class:urn:C'));
  const a = m.nodes.find((n: { id: string }) => n.id === 'class:urn:A');
  assert.equal(a.val, '900');
  assert.match(a.sub, /↺ urn:self/);
  assert.match(m.nodes.find((n: { id: string }) => n.id === 'class:urn:B').sub, /1 data property/);
  assert.equal(m.left, 0);
  // With every link shown, the meta classes join the map.
  const all = classMapModel({ iri: 'urn:g' }, part, null, flagger({ preset: 'everything', overrides: {} }));
  assert.ok(all.nodes.some((n: { iri: string }) => n.iri === `${OWL}Class`));
  assert.ok(MAP_CLASSES >= 40);
});

test('the class map: a class with instances but no class-to-class link still gets a box; RDF/RDFS/OWL metaclasses do not', async () => {
  const { classMapModel } = await import('../src/graph/drill.js');
  const { flagger, DEFAULT_FLAGS } = await import('../src/graph/flags.js');
  const OWL = 'http://www.w3.org/2002/07/owl#';
  const SKOS = 'http://www.w3.org/2004/02/skos/core#';
  // A data graph whose instances hold only literals: no links at all, two declared classes.
  const part = { links: [], declared: [['urn:p', 'urn:Decl', 'urn:Decl2']], subclass: [], truncated: [] };
  const counts = [[`${OWL}Thing`, 6], [`${OWL}Class`, 2], ['urn:slot', 2], ['urn:type', 2], [`${SKOS}Concept`, 3], ['urn:none', 0]];
  const m = classMapModel({ iri: 'urn:g' }, part, counts, flagger(DEFAULT_FLAGS));
  const iris = m.nodes.map((n: { iri: string }) => n.iri).sort();
  assert.deepEqual(iris, [`${SKOS}Concept`, 'urn:Decl', 'urn:Decl2', 'urn:slot', 'urn:type']);
  assert.equal(m.nodes.find((n: { iri: string }) => n.iri === 'urn:slot').val, '2');
  // Linked classes still rank first when the map is full.
  const many = Array.from({ length: 200 }, (_, i) => [`urn:lone${i}`, 1000 + i]);
  const full = classMapModel({ iri: 'urn:g' }, part, many, flagger(DEFAULT_FLAGS));
  assert.ok(full.nodes.some((n: { iri: string }) => n.iri === 'urn:Decl'));
  assert.ok(full.left > 0);
});

test('the class map lists its link predicates for the predicates panel, most links first', async () => {
  const { mapPredList } = await import('../src/graph/drill.js');
  const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
  const part = { links: [['urn:A', 'urn:p', 'urn:B', 3], ['urn:A', `${RDFS}domain`, 'urn:B', 2], ['urn:C', 'urn:p', 'urn:B', 4], ['urn:A', 'urn:q', 'b0', 9]] };
  assert.deepEqual(mapPredList(part), [{ p: 'urn:p', dir: 'out', n: 7 }, { p: `${RDFS}domain`, dir: 'out', n: 2 }]);
  assert.deepEqual(mapPredList(null), []);
});

test('two graphs compared: sides, the boxes that changed, and the trail in the address', async () => {
  const { diffModel, diffBindings, ntTerm, trailToSearch, trailFromSearch, crumb } = await import('../src/graph/drill.js');
  const m = diffModel({
    ground: { added: 78, removed: 538, common: 0 },
    components: { added: 0, removed: 158, common: 0, triples_added: 0, triples_removed: 850 },
    by_predicate: [{ p: 'urn:p1', added: 10, removed: 239 }, { p: 'urn:p2', added: 5, removed: 0 }],
    by_type: [{ class: 'urn:C', added: 3, removed: 85 }],
  }, 'urn:a', 'urn:b');
  const a = m.nodes.find((n: { id: string }) => n.id === 'a');
  assert.equal(a.n, 538 + 850);
  assert.ok(m.edges.some((e: { from: string; to: string; kind: string }) => e.from === 'a' && e.to === 'dp:urn:p1' && e.kind === 'gone'));
  assert.ok(m.edges.some((e: { from: string; to: string; kind: string }) => e.from === 'b' && e.to === 'dp:urn:p1' && e.kind === 'new'));
  assert.ok(!m.edges.some((e: { from: string; to: string }) => e.from === 'a' && e.to === 'dp:urn:p2'));
  assert.ok(m.nodes.some((n: { id: string }) => n.id === 'dt:urn:C'));
  assert.ok(m.nodes.some((n: { id: string }) => n.id === 'bn'));
  assert.equal(ntTerm('"say \\"hi\\""@en'), 'say "hi"');
  assert.deepEqual(diffBindings([{ side: 'added', subject: '<urn:s>', predicate: '<urn:p>', object: '"x"' }]), [{ side: 'only in B', s: 'urn:s', p: 'urn:p', o: 'x' }]);
  const trail = [{ kind: 'diff', a: 'urn:a', b: 'urn:b' }];
  assert.deepEqual(trailFromSearch(trailToSearch('', trail)), trail);
  assert.equal(crumb(trail[0]), 'urn:a ↔ urn:b');
});

test('two graphs with the same short name are told apart by where they differ', async () => {
  const { distinctNames } = await import('../src/graph/drill.js');
  assert.deepEqual(distinctNames('urn:autopilot:slot:evo:shapes', 'urn:autopilot:slot:probe-record:shapes'), ['evo', 'probe-record']);
  assert.deepEqual(distinctNames('urn:x:a', 'urn:y:b'), ['a', 'b']);
  assert.deepEqual(distinctNames('http://e.org/v1/onto.ttl', 'http://e.org/v2/onto.ttl'), ['v1', 'v2']);
});

test('find by name: the words are escaped into the query, hits come labelled first and once', async () => {
  const { nameQueries, nameHits, sparqlString } = await import('../src/graph/drill.js');
  assert.equal(sparqlString('a"b\\c\nd'), 'a\\"b\\\\c\\nd');
  const q = nameQueries('urn:g', '  Act"x ');
  assert.match(q.labels, /CONTAINS\(LCASE\(STR\(\?label\)\), "act\\"x"\)/);
  assert.match(q.iris, /GRAPH <urn:g>/);
  const hits = nameHits([{ s: 'urn:a', label: 'Alpha' }, { s: '_:b', label: 'blank' }, { s: 'urn:a', label: 'again' }], [{ s: 'urn:a' }, { s: 'urn:c' }]);
  assert.deepEqual(hits, [{ s: 'urn:a', label: 'Alpha' }, { s: 'urn:c', label: '' }]);
});

test('the subclass tree reads top-down: each class a row below its deepest superclass', async () => {
  const { subLayers, MAX_LAYER } = await import('../src/graph/drill.js');
  const sub = (from: string, to: string) => ({ from, to, kind: 'sub' });
  const l = subLayers([sub('b', 'a'), sub('c', 'b'), sub('c', 'a'), sub('d', 'a'), { from: 'x', to: 'a', kind: 'rel' }]);
  assert.deepEqual(Object.fromEntries(l), { a: 0, b: 1, c: 2, d: 1 });
  // A cycle (equivalence) sits together near the top instead of sinking to the bottom row.
  const cyc = subLayers([sub('p', 'q'), sub('q', 'p'), sub('q', 'r')]);
  assert.ok(Math.max(...cyc.values()) <= 2, JSON.stringify([...cyc]));
  // A long chain stops at the last row.
  const chain = subLayers(Array.from({ length: 10 }, (_, i) => sub(`c${i + 1}`, `c${i}`)));
  assert.equal(chain.get('c10'), MAX_LAYER);
});

test('a hop cut short settles only the terms its answers covered', async () => {
  const { settleFrontier } = await import('../src/graph/drill.js');
  const out = [{ x: 'a', p: 'p', o: 'o1' }, { x: 'b', p: 'p', o: 'o2' }, { x: 'c', p: 'p', o: 'o3' }];
  const inn = [{ x: 'd', s: 's1', p: 'p' }];
  // Out answer cut at 3 rows: a and b are named (c was last, may be partial); d only in the in answer.
  const { split, cut } = settleFrontier(['a', 'b', 'c', 'd', 'e'], out, inn, 3);
  assert.equal(cut, true);
  assert.deepEqual([...split.keys()].sort(), ['a', 'b']);
  // Nothing cut: every term is settled, the ones without links with nothing.
  const whole = settleFrontier(['a', 'e'], out.slice(0, 1), [], 600);
  assert.deepEqual([...whole.split.keys()].sort(), ['a', 'e']);
  assert.deepEqual(whole.split.get('e'), { out: [], in: [] });
});

test('instances drawn beside their class at the schema level, a few at most', async () => {
  const { withInstances, INSTANCES_BESIDE } = await import('../src/graph/drill.js');
  const base = { key: 'map:g', nodes: [{ id: 'class:urn:C', kind: 'graph', role: 'class', iri: 'urn:C', label: 'C', w: 0, h: 30 }], edges: [] };
  const rows = [...Array.from({ length: INSTANCES_BESIDE + 3 }, (_, i) => ({ s: `urn:i${i}` })), { s: 'b0ae714a7f8b' }];
  const m = withInstances(base, new Map([['urn:C', rows]]));
  const c = m.nodes.find((n: { id: string }) => n.id === 'class:urn:C');
  assert.equal(c.beside, INSTANCES_BESIDE);
  assert.equal(c.besideMore, true);
  assert.equal(m.nodes.length, 1 + INSTANCES_BESIDE);
  assert.ok(m.edges.every((e: { to: string; kind: string }) => e.to === 'class:urn:C' && e.kind === 'inst'));
  assert.notEqual(m.key, base.key);
  // Nothing opened, or a class not drawn: the same model.
  assert.equal(withInstances(base, new Map()), base);
  assert.equal(withInstances(base, new Map([['urn:Gone', rows]])).nodes.length, 1);
  // An instance that is itself a class on the map is linked as that box, not drawn twice.
  const two = { key: 'map:g', nodes: [...base.nodes, { id: 'class:urn:D', kind: 'graph', role: 'class', iri: 'urn:D', label: 'D', w: 0, h: 30 }], edges: [] };
  const m2 = withInstances(two, new Map([['urn:C', [{ s: 'urn:D' }]]]));
  assert.equal(m2.nodes.length, 2);
  assert.deepEqual(m2.edges.map((e: { from: string; p: string }) => [e.from, e.p]), [['class:urn:D', 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type']]);
});

test("a term's own words: names first, English before other languages, each text once", async () => {
  const { termWords } = await import('../src/graph/drill.js');
  const R = 'http://www.w3.org/2000/01/rdf-schema#';
  const w = termWords([
    { p: `${R}comment`, o: 'An activity is something that occurs over a period of time.', dt: null, lang: 'en' },
    { p: `${R}label`, o: 'Aktivität', dt: null, lang: 'de' },
    { p: `${R}label`, o: 'Activity', dt: null, lang: '' },
    { p: `${R}label`, o: 'Activity', dt: null, lang: 'en' },
    { p: `${R}seeAlso`, o: 'urn:x', dt: null, lang: '' },
    { p: `${R}comment`, o: 'urn:not-a-literal', dt: null, lang: '' },
  ]);
  assert.deepEqual(w.map((x: { kind: string; text: string }) => [x.kind, x.text]), [['label', 'Activity'], ['label', 'Aktivität'], ['comment', 'An activity is something that occurs over a period of time.']]);
});

test("a graph's held classes: biggest first, capped, only IRIs, and the server's word on freshness", async () => {
  const { heldClasses } = await import('../src/graph/drill.js');
  const O = 'http://www.w3.org/2002/07/owl#';
  const h = heldClasses({ state: 'stale', classes: { rows: [[`${O}Class`, 59], [`${O}ObjectProperty`, 60], ['_:b0', 99], ['urn:x:A', 3]], computed_at: 't' } }, 2);
  assert.equal(h.state, 'stale');
  assert.deepEqual(h.rows.map((r: { iri: string; n: number; name: string }) => [r.name, r.n]), [['owl:ObjectProperty', 60], ['owl:Class', 59]]);
  assert.equal(h.more, 1, 'the blank node is not counted');
  assert.equal(h.at, 't');
  // Nothing held (or no glance at all) is an empty list, never an error.
  assert.deepEqual(heldClasses({ state: 'absent' }).rows, []);
  assert.equal(heldClasses(undefined).state, 'absent');
});

test('an empty answer says what is empty, on the centre box; a level being read beats there', async () => {
  const { classModel, iriModel, schemaModel, READING } = await import('../src/graph/drill.js');
  const none = classModel('urn:g', 'urn:x:C', null, []);
  assert.equal(none.nodes[0].sub, 'no instances here');
  assert.equal(classModel('urn:g', 'urn:x:C', 5, [{ s: 'urn:x:a' }]).nodes[0].sub, '1 of 5 shown');
  const lone = iriModel('urn:g', 'urn:x:t', [], []);
  assert.match(lone.nodes[0].sub, /^no links here/);
  // Not read yet (no rows at all) is not "empty".
  assert.equal(iriModel('urn:g', 'urn:x:t', null, null, READING).nodes[0].sub, READING);
  assert.equal(iriModel('urn:g', 'urn:x:t', null, null, READING).nodes[0].state, 'reading');
  assert.equal(classModel('urn:g', 'urn:x:C', null, null, READING).nodes[0].state, 'reading');
  assert.equal(schemaModel({ iri: 'urn:g' }, null, null, READING).nodes[0].state, 'reading');
  assert.equal(classModel('urn:g', 'urn:x:C', null, null, 'could not be read').nodes[0].state, undefined);
});

test('the predicates field narrows by short or full name, any case', async () => {
  const { narrowPreds } = await import('../src/graph/flags.js');
  const ps = [{ p: 'http://www.w3.org/2000/01/rdf-schema#label' }, { p: 'http://www.w3.org/ns/prov#wasGeneratedBy' }, { p: 'urn:x:label2' }];
  assert.deepEqual(narrowPreds(ps, 'RDFS:').map((x: { p: string }) => x.p), ['http://www.w3.org/2000/01/rdf-schema#label']);
  assert.equal(narrowPreds(ps, 'label').length, 2);
  assert.equal(narrowPreds(ps, ' ').length, 3);
  assert.equal(narrowPreds(ps, 'w3.org/ns/prov').length, 1);
});

test('a class with more instances than drawn gets a box that reads the next page', async () => {
  const { classModel, drillQueries, READING } = await import('../src/graph/drill.js');
  const rows = [{ s: 'urn:x:a' }, { s: 'urn:x:b' }];
  const m = classModel('urn:g', 'urn:x:C', 100, rows);
  const page = m.nodes.find((n: { id: string }) => n.id === 'page');
  assert.equal(page.label, '+ 98 more');
  assert.equal(page.sub, '↵ the next 40');
  assert.equal(m.nodes[0].sub, '2 of 100 shown', 'the page box is not counted as drawn');
  assert.equal(classModel('urn:g', 'urn:x:C', 2, rows).nodes.some((n: { id: string }) => n.id === 'page'), false);
  // Unknown count: a box while the last page came back full.
  assert.equal(classModel('urn:g', 'urn:x:C', null, rows, '', { more: true }).nodes.find((n: { id: string }) => n.id === 'page').label, '+ more');
  assert.equal(classModel('urn:g', 'urn:x:C', null, rows).nodes.some((n: { id: string }) => n.id === 'page'), false);
  assert.equal(classModel('urn:g', 'urn:x:C', 100, rows, '', { paging: true }).nodes.find((n: { id: string }) => n.id === 'page').sub, READING);
  assert.match(drillQueries.instances('urn:g', 'urn:x:C', 40, 80), /LIMIT 40 OFFSET 80$/);
  assert.match(drillQueries.instances('urn:g', 'urn:x:C'), /LIMIT 40$/);
});

test('a long literal is cut at its end, a long name in its middle', async () => {
  const { sizeNodes } = await import('../src/graph/model.js');
  const [lit, name] = sizeNodes([
    { id: 'l', kind: 'graph', role: 'lit', label: JSON.stringify('An activity is something that occurs over a period of time'), sub: 'literal', val: '' },
    { id: 'n', kind: 'graph', role: 'iri', label: 'https://example.org/a/very/long/name/of/a/thing', sub: '', val: '' },
  ]);
  assert.equal(lit.short, '"An activity is something th…"');
  assert.ok(name.short.startsWith('https://exam') && name.short.endsWith('name/of/a/thing'), name.short);
});

test('a namespace lists the graphs it gathers, biggest first', async () => {
  const { graphsUnder, catalogModel } = await import('../src/graph/model.js');
  const gs = [
    { iri: 'urn:ds41f:routes:p1', asserted: 5 },
    { iri: 'urn:ds41f:routes:p2', asserted: 50 },
    { iri: 'urn:ds41f:atlas:0.9', asserted: 7 },
    { iri: 'urn:other:x', asserted: 1 },
  ];
  const ns = catalogModel(gs, null).nodes.find((n: { kind: string; count: number }) => n.kind === 'ns' && n.count === 2);
  assert.ok(ns, 'a namespace of two graphs');
  assert.deepEqual(graphsUnder(gs, ns.ns).map((g: { iri: string }) => g.iri), ['urn:ds41f:routes:p2', 'urn:ds41f:routes:p1']);
  assert.equal(graphsUnder(gs, 'urn:nothing:').length, 0);
});

test("a box's own words are read with one small query: only the word predicates, in its graph", async () => {
  const { drillQueries } = await import('../src/graph/drill.js');
  const q = drillQueries.words('urn:g', 'urn:x:t');
  assert.match(q, /GRAPH <urn:g> \{ VALUES \?p \{ <http:\/\/www\.w3\.org\/2000\/01\/rdf-schema#label> /);
  assert.match(q, /<urn:x:t> \?p \?o \} \} LIMIT 24$/);
});

test('a frontier is read with FILTER IN, never VALUES (VALUES scans the whole graph on 0.6.44)', () => {
  const out = drillQueries.frontierOut('urn:g', ['urn:a', 'urn:b']);
  const inn = drillQueries.frontierIn('urn:g', ['urn:a', 'urn:b'], 9);
  assert.match(out, /GRAPH <urn:g> \{ \?x \?p \?o FILTER\(\?x IN \(<urn:a>, <urn:b>\)\) \} \} LIMIT 600$/);
  assert.match(inn, /GRAPH <urn:g> \{ \?s \?p \?x FILTER\(\?x IN \(<urn:a>, <urn:b>\)\) \} \} LIMIT 9$/);
  assert.doesNotMatch(out + inn, /VALUES/);
});

test('a class count reads distinct subjects in the one graph', () => {
  assert.equal(drillQueries.classCount('urn:g', 'urn:C'), 'SELECT (COUNT(DISTINCT ?s) AS ?n) WHERE { GRAPH <urn:g> { ?s a <urn:C> } }');
});

test('zooming in near the "+ N more" box of a class reads its next page; far out, far off or already reading does not', () => {
  const m = classModel('urn:g', 'urn:C', 60, Array.from({ length: 40 }, (_, i) => ({ s: `urn:i${i}` })));
  const pos = new Map([['page', { x: 100, y: 100 }]]);
  assert.equal(zoomPage(m.nodes, pos, { x: 120, y: 90 }, 1), true, 'near and close to the middle');
  assert.equal(zoomPage(m.nodes, pos, { x: 120, y: 90 }, 0.6), false, 'not zoomed in enough');
  assert.equal(zoomPage(m.nodes, pos, { x: 400, y: 400 }, 1), false, 'too far from the middle');
  const reading = classModel('urn:g', 'urn:C', 60, Array.from({ length: 40 }, (_, i) => ({ s: `urn:i${i}` })), '', { paging: true });
  assert.equal(zoomPage(reading.nodes, pos, { x: 120, y: 90 }, 1), false, 'already being read');
  const all = classModel('urn:g', 'urn:C', 2, [{ s: 'urn:a' }, { s: 'urn:b' }]);
  assert.equal(zoomPage(all.nodes, pos, { x: 100, y: 100 }, 1), false, 'no page box: nothing more');
});

test('the two lists are laid out as lists: classes in columns to the left, predicates to the right, the biggest nearest the graph', async () => {
  const { schemaModel } = await import('../src/graph/drill.js');
  const classes = Array.from({ length: 22 }, (_, i) => [`urn:C${i}`, 100 - i]);
  const preds = Array.from({ length: 51 }, (_, i) => [`urn:p${i}`, 500 - i]);
  const m = schemaModel({ iri: 'urn:g' }, classes, preds);
  const leaves = m.nodes.filter((n: { role: string }) => n.role === 'class' || n.role === 'pred');
  assert.ok(leaves.every((n: { tx: number; ty: number }) => Number.isFinite(n.tx) && Number.isFinite(n.ty)), 'every leaf has a spot');
  const cls = leaves.filter((n: { role: string }) => n.role === 'class');
  const prd = leaves.filter((n: { role: string }) => n.role === 'pred');
  assert.ok(cls.every((n: { tx: number }) => n.tx < 0) && prd.every((n: { tx: number }) => n.tx > 0), 'two sides');
  const spots = new Set(leaves.map((n: { tx: number; ty: number }) => `${n.tx},${n.ty}`));
  assert.equal(spots.size, leaves.length, 'one spot each');
  // The biggest of each list sits in the column nearest the graph.
  assert.equal(Math.max(...cls.map((n: { tx: number }) => n.tx)), cls[0].tx);
  assert.equal(Math.min(...prd.map((n: { tx: number }) => n.tx)), prd[0].tx);
  // Upright (a phone): the same lists stacked, classes above and predicates below.
  assert.ok(cls.every((n: { uy: number }) => n.uy < 0) && prd.every((n: { uy: number }) => n.uy > 0), 'upright: above and below');
  const hub = m.nodes.find((n: { id: string }) => n.id === 'h:classes');
  assert.ok(hub.tx < 0 && hub.tx > cls[0].tx, 'the hub sits between the graph and its list');
});

test('the two lists narrow by a few letters: the leaves that do not match fade, hits in list order', async () => {
  const { schemaModel, listNarrow } = await import('../src/graph/drill.js');
  const m = schemaModel({ iri: 'urn:g' }, [['http://ex.org/HasThing', 3], ['http://ex.org/Other', 2]], [['http://ex.org/hasPart', 9], ['http://ex.org/size', 4]]);
  const n = listNarrow(m.nodes, 'has');
  assert.deepEqual(n.hits, ['class:http://ex.org/HasThing', 'pred:http://ex.org/hasPart'], 'hits in list order');
  assert.ok(n.faded.has('class:http://ex.org/Other') && n.faded.has('pred:http://ex.org/size') && !n.faded.has('h:classes') && !n.faded.has('c'), 'only leaves fade');
  assert.equal(n.of, 4);
  assert.equal(listNarrow(m.nodes, '  '), null, 'nothing typed: nothing narrowed');
});

test("classLinked: a line to another class counts, a self-loop or a line to a non-class does not", async () => {
  const { classLinked } = await import("../src/graph/drill.js");
  const model = {
    nodes: [{ id: "a", role: "class" }, { id: "b", role: "class" }, { id: "c", role: "class" }, { id: "i", role: "instance" }],
    edges: [{ from: "a", to: "b" }, { from: "c", to: "c" }, { from: "i", to: "c" }],
  };
  assert.equal(classLinked(model, "a"), true, "a links to b");
  assert.equal(classLinked(model, "b"), true, "b is linked from a");
  assert.equal(classLinked(model, "c"), false, "a self-loop and an instance are not another class");
  assert.equal(classLinked(null, "a"), false, "no model, no link");
});

test("withInstances on a graph's lists: the instances take a lane of their own and no list box overlaps another", async () => {
  const { withInstances } = await import("../src/graph/drill.js");
  const classes = Array.from({ length: 30 }, (_, i) => [`http://ex.org/C${i}`, 1000 - i]);
  const preds = Array.from({ length: 20 }, (_, i) => [`http://ex.org/p${i}`, 500 - i]);
  const base = schemaModel({ iri: "http://ex.org/g" }, classes, preds);
  const inst = Array.from({ length: 12 }, (_, i) => ({ s: `http://ex.org/i${i}` }));
  const opened = new Map([["http://ex.org/C3", inst], ["http://ex.org/C20", inst.slice(0, 5).map((r) => ({ s: `${r.s}b` }))]]);
  const m = withInstances(base, opened);
  const spotted = m.nodes.filter((n) => n.tx != null);
  assert.equal(spotted.filter((n) => n.role === "iri").length, 17, "every instance drawn beside its class has a spot");
  for (const [x, y] of [["tx", "ty"], ["ux", "uy"]]) {
    for (let a = 0; a < spotted.length; a++) for (let b = a + 1; b < spotted.length; b++) {
      const p = spotted[a], q = spotted[b];
      const clash = Math.abs(p[x] - q[x]) < (p.w + q.w) / 2 && Math.abs(p[y] - q[y]) < (p.h + q.h) / 2;
      assert.ok(!clash, `${x}/${y}: ${p.id} at ${p[x]},${p[y]} overlaps ${q.id} at ${q[x]},${q[y]}`);
    }
  }
  const c3 = m.nodes.find((n) => n.id === "class:http://ex.org/C3");
  const i0 = m.nodes.find((n) => n.id === "t:http://ex.org/i0");
  assert.ok(Math.abs(i0.tx) > Math.abs(c3.tx), "the lane lies outward of the class, away from the graph");
  assert.ok(Math.abs(i0.uy) > Math.abs(c3.uy), "stacked, the instances sit just beyond the class's row");
});

test('a summary entry that holds no classes part has no classes: absent, not counted as none', async () => {
  const { heldClasses } = await import('../src/graph/drill.js');
  assert.equal(heldClasses({ state: 'cached', change_seq: 1 }).state, 'absent');
  assert.equal(heldClasses({ state: 'stale', change_seq: 1, links_computed_at: 't' }).state, 'absent');
  assert.equal(heldClasses({ state: 'cached', classes: { rows: [], computed_at: 't' } }).state, 'cached', 'a part read with no rows is counted');
});

test('a summary being counted for the first time says so: computing, never absent (no second count is offered)', async () => {
  const { heldClasses } = await import('../src/graph/drill.js');
  assert.equal(heldClasses({ state: 'computing' }).state, 'computing');
  assert.equal(heldClasses({ state: 'computing', change_seq: 3 }).state, 'computing');
});

test('the two lists: each hub frames its own leaves; the lines that only say "in this list" are kept but not drawn', () => {
  const m = schemaModel(
    { iri: G, asserted: 486350 },
    [['urn:ds41f#NextLink', 80718], ['urn:ds41f#RouteFamily', 16]],
    [['urn:ds41f#to', 80718]],
  );
  const leaf = (id: string) => m.nodes.find((n: { id: string }) => n.id === id);
  assert.equal(leaf('class:urn:ds41f#NextLink').group, 'h:classes');
  assert.equal(leaf('pred:urn:ds41f#to').group, 'h:predicates');
  assert.equal(leaf('h:classes').group, undefined, 'the hub heads its frame');
  const member = m.edges.filter((e: { from: string }) => e.from.startsWith('h:'));
  assert.equal(member.length, 3);
  assert.ok(member.every((e: { hidden?: boolean }) => e.hidden), 'kept for Tab and the selection, never drawn');
  assert.ok(m.edges.filter((e: { from: string }) => e.from === 'c').every((e: { hidden?: boolean }) => !e.hidden), 'the graph to each hub stays a line');
});
