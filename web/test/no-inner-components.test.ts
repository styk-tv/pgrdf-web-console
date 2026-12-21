import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

// A component made inside another's render is a new component each render: React remounts it,
// and a keyboard reader's focus on it is lost whenever a read lands.
test('Records makes no component inside another component', () => {
  const dir = new URL('../src/records/', import.meta.url);
  const found = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.jsx'))) {
    const src = readFileSync(new URL(f, dir), 'utf8');
    for (const m of src.matchAll(/^[ \t]+const ([A-Z][A-Za-z0-9]*) = \(\{/gm)) found.push(`${f}: ${m[1]}`);
  }
  assert.deepEqual(found, []);
});
