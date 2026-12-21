import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

// Pages the console serves under /docs/ live under its CSP (default-src 'self'; script-src 'self'):
// an inline style, an inline script or an outside font would be refused in the browser, silently.

const dir = join(import.meta.dirname, '..', 'public', 'docs');

test('every page under /docs/ is static and same-origin: no inline style or script, no outside URL', () => {
  const pages = readdirSync(dir).filter((f) => f.endsWith('.html'));
  assert.ok(pages.length > 0);
  for (const f of pages) {
    const src = readFileSync(join(dir, f), 'utf8');
    assert.doesNotMatch(src, /\sstyle="/, `${f} has an inline style attribute`);
    assert.doesNotMatch(src, /<style[\s>]/, `${f} has an inline <style>`);
    assert.doesNotMatch(src, /<script/, `${f} has a script`);
    assert.doesNotMatch(src, /(?:href|src)="https?:/, `${f} loads from another origin`);
  }
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.css'))) {
    assert.doesNotMatch(readFileSync(join(dir, f), 'utf8'), /url\(\s*["']?https?:|@import/, `${f} loads from another origin`);
  }
});
