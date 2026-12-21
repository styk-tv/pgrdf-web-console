import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NEVER_SAY, WORDS, valueType, linkTo, plural } from '../src/lib/meaning.js';

const X = 'http://www.w3.org/2001/XMLSchema#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';

test('value types by friendly name, with a format hint where it helps', () => {
  const cases: [string | null, string | undefined, string, string][] = [
    [`${X}string`, undefined, 'Text', ''],
    [`${X}normalizedString`, undefined, 'Text', ''],
    [`${X}token`, undefined, 'Text', ''],
    [null, undefined, 'Text', ''],
    [`${RDF}langString`, undefined, 'Text with language', ''],
    [null, 'fr', 'Text with language', 'in fr'],
    [`${X}string`, 'en', 'Text with language', 'in en'],
    [`${X}integer`, undefined, 'Whole number', ''],
    [`${X}int`, undefined, 'Whole number', ''],
    [`${X}long`, undefined, 'Whole number', ''],
    [`${X}short`, undefined, 'Whole number', ''],
    [`${X}byte`, undefined, 'Whole number', ''],
    [`${X}nonNegativeInteger`, undefined, 'Whole number', ''],
    [`${X}positiveInteger`, undefined, 'Whole number', ''],
    [`${X}negativeInteger`, undefined, 'Whole number', ''],
    [`${X}nonPositiveInteger`, undefined, 'Whole number', ''],
    [`${X}unsignedInt`, undefined, 'Whole number', ''],
    [`${X}unsignedLong`, undefined, 'Whole number', ''],
    [`${X}unsignedShort`, undefined, 'Whole number', ''],
    [`${X}unsignedByte`, undefined, 'Whole number', ''],
    [`${X}decimal`, undefined, 'Number', ''],
    [`${X}double`, undefined, 'Number', ''],
    [`${X}float`, undefined, 'Number', ''],
    [`${X}date`, undefined, 'Date', 'YYYY-MM-DD'],
    [`${X}dateTime`, undefined, 'Date and time', 'YYYY-MM-DDThh:mm:ss'],
    [`${X}dateTimeStamp`, undefined, 'Date and time', 'YYYY-MM-DDThh:mm:ss'],
    [`${X}time`, undefined, 'Time', 'hh:mm:ss'],
    [`${X}gYear`, undefined, 'Year', 'YYYY'],
    [`${X}duration`, undefined, 'Duration', 'e.g. P1Y2M'],
    [`${X}boolean`, undefined, 'Yes/No', 'true or false'],
    [`${X}anyURI`, undefined, 'Web address', ''],
    ['http://example.org/dt#Money', undefined, 'Money', ''],
  ];
  for (const [dt, lang, name, hint] of cases) assert.deepEqual(valueType(dt, lang), { name, hint }, `${dt} ${lang ?? ''}`);
});

test('the never-say list holds every word of the spec, lower case', () => {
  for (const w of ['triple', 'predicate', 'iri', 'class', 'instance', 'node', 'shape', 'literal', 'conforms', 'violation', 'subclass', 'dataset', 'empty', 'blank', 'null', 'none', 'focus node', 'named graph']) assert.ok(NEVER_SAY.includes(w), w);
  assert.ok(!NEVER_SAY.includes('graph'), '"graph" is the mode\'s name');
  assert.ok(NEVER_SAY.every((w) => w === w.toLowerCase()));
});

test('no Records word is itself a never-say word', () => {
  assert.ok(WORDS.length >= 18);
  for (const { says } of WORDS) for (const w of NEVER_SAY) assert.doesNotMatch(says.toLowerCase(), new RegExp(`\\b${w}\\b`), `${says} says ${w}`);
});

test('links and counts read as sentences', () => {
  assert.equal(linkTo('Person'), 'Link to a Person record');
  assert.equal(linkTo('Organisation'), 'Link to an Organisation record');
  assert.equal(plural(1, 'type'), '1 type');
  assert.equal(plural(102800, 'record'), '102,800 records');
  assert.equal(plural(2, 'entry', 'entries'), '2 entries');
});

test('any value and a link to any record are said plainly', () => {
  assert.equal(valueType('http://www.w3.org/2000/01/rdf-schema#Literal').name, 'Any value');
  assert.equal(linkTo('any'), 'Link to any record');
});
