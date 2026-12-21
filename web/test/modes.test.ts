import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MODES, MODE_KEYS, modeFrom } from '../src/shell/modes.js';

const read = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');

test('three modes, from meaning to mechanics; the last one is remembered, a first visit opens graph', () => {
  assert.deepEqual(MODES, ['records', 'graph', 'text']);
  assert.deepEqual(MODE_KEYS, { r: 'records', g: 'graph', x: 'text' });
  assert.equal(modeFrom('records'), 'records');
  assert.equal(modeFrom('text'), 'text');
  assert.equal(modeFrom(null), 'graph');
  assert.equal(modeFrom('lab'), 'graph');
});

test('the switch is one group named "mode" with three pressed-state buttons in order', () => {
  const src = read('shell/mode-switch.jsx');
  assert.match(src, /aria-label="mode"/);
  assert.doesNotMatch(src, /aria-label="view"/);
  assert.match(src, /MODES\.map/);
  assert.match(src, /aria-pressed=\{mode === m\}/);
});

test('root switches with R, G and X through carry(), never while typing, and loads Records lazily', () => {
  const src = read('root.jsx');
  assert.match(src, /typing\(e\)\) return/);
  assert.match(src, /MODE_KEYS\[e\.key\.toLowerCase\(\)\]/);
  assert.match(src, /carry\(location\.search/);
  assert.match(src, /lazy\(\(\) => import\("\.\/records\/records-app\.jsx"\)\)/);
  assert.doesNotMatch(src, /params\.append\("at"/, 'the hand-offs live in carry(), not in root');
});
