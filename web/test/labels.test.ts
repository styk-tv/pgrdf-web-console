import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

// Labels that say what a number is, and controls that tell every user what they are — found by
// a design review of 0.5.0 (Q333–Q336). Each check reads the source, like the button audit.

const root = join(import.meta.dirname, '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

test('both top bars call the asserted count "asserted", never "triples" (the inferred ones are counted apart)', () => {
  for (const f of ['src/graph/graph-app.jsx', 'src/text/components/topbar.jsx']) {
    const src = read(f);
    assert.doesNotMatch(src, />triples <b>/, `${f} labels a count "triples"`);
    assert.match(src, />asserted <b>/, `${f} has no "asserted" count`);
  }
});

test('the MCP panel names the agents it has seen once, with their scope', () => {
  const panels = read('src/graph/panels.jsx');
  assert.match(panels, /seen since the console started · \{d\.agents\?\.length/);
  assert.match(panels, /active in the last 5 minutes/);
  // The panel's head says whether /mcp is on, not the agents count a second time.
  assert.doesNotMatch(read('src/graph/graph-app.jsx'), /} seen`/);
});

test('a rail button says whether its panel is open, and shows its name on keyboard focus', () => {
  const app = read('src/graph/graph-app.jsx');
  const rail = app.slice(app.indexOf('const railButton'), app.indexOf('const railButton') + 900);
  assert.match(rail, /aria-pressed=\{shown\(def\.id\)\}/);
  assert.match(rail, /data-label=\{def\.title\}/);
  assert.match(rail, /aria-label=/);
  const css = read('src/graph/frame.css');
  assert.match(css, /\.k-rail \.ico:focus-visible::before \{ content: attr\(data-label\)/);
});

test("a term's words that are cut offer the whole text by a button, not only a hover tooltip", () => {
  const panels = read('src/graph/panels.jsx');
  assert.match(panels, /function Word\(/);
  assert.match(panels, /aria-expanded=\{open\}/);
  assert.match(read('src/graph/frame.css'), /\.k-card \.words p\.open \{/);
});

test('a panel alone on its edge takes the dock height (the caps are for sharing it)', () => {
  const css = read('src/graph/frame.css');
  const lone = css.indexOf('.k-dock .k-panel:only-child { flex-shrink: 1; max-height: 100%; }');
  assert.ok(lone > 0, 'no rule for a lone panel');
  // It must come after the short-window cap, or that cap wins.
  assert.ok(lone > css.indexOf('.k-dock .k-panel.recent { max-height: 48vh; }'));
});
