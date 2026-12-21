import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Graph mode's styles and the text workbench's share one page. Every rule in frame.css must
// be scoped to graph mode — under .kframe, a k- class, or the graph-mode root — or it can
// reach into the workbench (a bare `.k` once hid the whole text mode).
const css = readFileSync(new URL('../src/graph/frame.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function selectors(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let buf = '';
  for (const ch of text) {
    if (ch === '{') {
      const head = buf.trim();
      if (!head.startsWith('@') && !/^(from|to|\d+%)/.test(head)) out.push(...head.split(',').map((s) => s.trim()));
      buf = '';
      depth++;
    } else if (ch === '}') { buf = ''; depth--; } else if (ch === ';' ) { buf = ''; } else buf += ch;
  }
  return out.filter(Boolean);
}

test('every rule in frame.css is scoped to graph mode', () => {
  const all = selectors(css);
  assert.ok(all.length > 50, 'the parser found the rules');
  const loose = all.filter((s) => !/^(\.kframe\b|\.k-[\w-]+|:root\[data-(mode|theme|tone)="[a-z]+"\](\[data-(mode|theme|tone)="[a-z]+"\])? (\.kframe|\.k-|body\b|\.ms\b))|^:root\[data-mode="graph"\]/.test(s));
  assert.deepEqual(loose, []);
});

test('frame.css never styles a bare short class like .k', () => {
  assert.equal(/\.k(?![-\w])/.test(css), false);
});

test('tokens.css only sets custom properties, on graph mode and Records', () => {
  const tokens = readFileSync(new URL('../src/shell/tokens.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const all = selectors(tokens);
  assert.equal(all.length, 12, 'six blocks, two selectors each');
  assert.deepEqual(all.filter((s) => !/^(:root\[data-theme="(light|dark)"\](\[data-tone="[a-z]+"\])? )?\.(kframe|krec)$/.test(s)), []);
  assert.deepEqual(tokens.match(/^\s*(?!--)[a-z-]+\s*:/gm) || [], [], 'only --custom properties');
});

test('frame.css no longer defines the colour tokens', () => {
  assert.doesNotMatch(css, /--accent:/);
});

test('every rule in records.css is scoped to Records', () => {
  const rec = readFileSync(new URL('../src/records/records.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const all = selectors(rec);
  assert.ok(all.length > 5, 'the parser found the rules');
  const loose = all.filter((s) => !/^(\.krec\b|\.r-[\w-]+|:root\[data-(mode|theme|tone)="[a-z]+"\](\[data-(mode|theme|tone)="[a-z]+"\])? (\.krec|\.r-|body\b))|^:root\[data-mode="records"\]/.test(s));
  assert.deepEqual(loose, []);
});
