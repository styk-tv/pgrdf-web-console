import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NEVER_SAY } from '../src/lib/meaning.js';

// Records never shows the words its readers did not ask for (spec §16). Every string literal and
// JSX text in src/records is scanned; sparql.js (the evidence pane's questions) and reads.js (the
// API calls) hold no words a reader sees, and are left out, as is terms.js (the W3C identifiers);
// rdf-names.jsx says the RDF words only
// when the reader asks for them.
const dir = join(import.meta.dirname, '../src/records');
const EXEMPT = new Set(['sparql.js', 'reads.js', 'rdf-names.jsx', 'terms.js']);
const shown = (src: string) => {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1').split('\n').filter((l) => !/^\s*import\b/.test(l)).join('\n');
  const out: string[] = [];
  for (const m of code.matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g)) out.push((m[1] ?? m[2] ?? m[3] ?? '').replace(/\$\{[^}]*\}/g, ' '));
  for (const m of code.matchAll(/(?<![=-])>([^<>{}]*[A-Za-z][^<>{}]*)</g)) out.push(m[1]);
  return out;
};

test('Records shows none of the words its readers did not ask for', () => {
  const found: string[] = [];
  for (const f of readdirSync(dir).filter((f) => /\.(js|jsx)$/.test(f) && !EXEMPT.has(f))) {
    for (const s of shown(readFileSync(join(dir, f), 'utf8'))) {
      for (const w of NEVER_SAY) if (new RegExp(`\\b${w}s?\\b`, 'i').test(s)) found.push(`${f}: "${s.trim().slice(0, 60)}" says ${w}`);
    }
  }
  assert.deepEqual(found, []);
});

test('the scan sees what it should', () => {
  assert.deepEqual(shown('const a = "one node"; // a class\nreturn <p>a triple</p>;'), ['one node', 'a triple']);
});

test('the scan does not take an arrow function for words on screen', () => {
  assert.deepEqual(shown('const x = rows.find((r) => r.iri === s) || null;\nreturn (<div/>);'), []);
});
