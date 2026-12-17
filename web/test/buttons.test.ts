import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

// R-56: every control says what it does. Each <button> in graph mode and the shell has a
// title or text of its own (an icon alone says nothing), and a button that can be disabled
// has a title to say why.

const DIRS = ['src/graph', 'src/shell'];
const root = join(import.meta.dirname, '..');

type Button = { file: string; line: number; attrs: string; body: string };

/** Every <button …>…</button> in a JSX source, with its attribute text and its body. */
function buttons(file: string, src: string): Button[] {
  const out: Button[] = [];
  let at = 0;
  for (;;) {
    const start = src.indexOf('<button', at);
    if (start < 0) return out;
    // The opening tag ends at the first `>` outside braces and quotes.
    let depth = 0;
    let quote = '';
    let i = start + 7;
    for (; i < src.length; i++) {
      const c = src[i];
      if (quote) { if (c === quote) quote = ''; continue; }
      if (c === '"' || c === "'" || c === '`') quote = c;
      else if (c === '{') depth++;
      else if (c === '}') depth--;
      else if (c === '>' && depth === 0) break;
    }
    const attrs = src.slice(start + 7, i);
    const selfClosing = attrs.trimEnd().endsWith('/');
    const end = selfClosing ? i : src.indexOf('</button>', i);
    const body = selfClosing ? '' : src.slice(i + 1, end);
    out.push({ file, line: src.slice(0, start).split('\n').length, attrs, body });
    at = end + 1;
  }
}

const all: Button[] = DIRS.flatMap((d) =>
  readdirSync(join(root, d)).filter((f) => f.endsWith('.jsx')).flatMap((f) => buttons(`${d}/${f}`, readFileSync(join(root, d, f), 'utf8'))));

// Text a person can read in the body: anything left once tags and the Icon are taken out.
const readable = (body: string) => body.replace(/<Icon[^>]*\/>/g, '').replace(/<[^>]+>/g, '').replace(/[\s{}]/g, '').length > 0;
const titled = (attrs: string) => /\btitle=/.test(attrs) || /\baria-label=/.test(attrs);

test('the scan finds the buttons', () => {
  assert.ok(all.length >= 30, `only ${all.length} buttons found`);
});

test('every button has a title or text of its own', () => {
  const mute = all.filter((b) => !titled(b.attrs) && !readable(b.body));
  assert.deepEqual(mute.map((b) => `${b.file}:${b.line}`), []);
});

test('every button that can be disabled has a title to say why', () => {
  const silent = all.filter((b) => /\bdisabled\b/.test(b.attrs) && !titled(b.attrs));
  assert.deepEqual(silent.map((b) => `${b.file}:${b.line}`), []);
});
