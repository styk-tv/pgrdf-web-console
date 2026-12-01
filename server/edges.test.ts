// The import edges of the layout: core/ imports nothing of ours; server/ imports core/;
// ui/ imports nothing from either. SQL and the database driver stay in core/.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '..');
const files = (dir: string, ext: RegExp): string[] =>
  readdirSync(join(root, dir)).flatMap((name) => {
    const rel = join(dir, name);
    return statSync(join(root, rel)).isDirectory() ? files(rel, ext) : ext.test(name) ? [rel] : [];
  });
// Import and export statements, and dynamic import() calls. Not the word in a string or a comment.
const IMPORT = /^\s*(?:import|export)\b[^'"\n;]*?\bfrom\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;
const imports = (file: string): string[] =>
  [...readFileSync(join(root, file), 'utf8').matchAll(IMPORT)].map((m) => m[1] ?? m[2] ?? m[3]);
const landsIn = (file: string, spec: string) => relative(root, resolve(root, dirname(file), spec)).split('/')[0];
const production = (f: string) => !/\.test\.ts$/.test(f) && !f.includes('/testing/');

test('core/ imports nothing from server/ or ui/', () => {
  for (const f of files('core', /\.ts$/))
    for (const spec of imports(f).filter((s) => s.startsWith('.')))
      assert.equal(landsIn(f, spec), 'core', `${f} imports ${spec}`);
});

test('server/ imports only itself and core/, and never the database driver', () => {
  for (const f of files('server', /\.ts$/))
    for (const spec of imports(f)) {
      if (spec.startsWith('.')) assert.ok(['server', 'core'].includes(landsIn(f, spec)), `${f} imports ${spec}`);
      else assert.ok(spec.startsWith('node:'), `${f} imports the package ${spec}`);
    }
});

test('server/ reaches the core through its entry point, apart from tests', () => {
  for (const f of files('server', /\.ts$/).filter(production))
    for (const spec of imports(f).filter((s) => s.startsWith('.') && landsIn(f, s) === 'core'))
      assert.match(spec, /core\/index\.ts$/, `${f} imports ${spec}`);
});

test('no SQL outside core/', () => {
  for (const f of files('server', /\.ts$/).filter(production))
    assert.doesNotMatch(readFileSync(join(root, f), 'utf8'), /\bselect\s+[\w(*'"]|\bpgrdf\.[a-z_]+\(/i, f);
});

// Third-party code under ui/vendor/ is served as it came; it is checked for what it loads, not for what it mentions.
const ours = (f: string) => !f.startsWith('ui/vendor/');

test('ui/ is plain files that import nothing outside ui/', () => {
  for (const f of files('ui', /\.(js|jsx)$/).filter(ours))
    for (const spec of imports(f)) assert.ok(spec.startsWith('./'), `${f} imports ${spec}`);
});

test('the UI loads nothing from another origin', () => {
  for (const f of files('ui', /\.(html|css)$/)) {
    const text = readFileSync(join(root, f), 'utf8');
    for (const m of text.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']|url\(\s*["']?([^"')]+)/g))
      assert.match(m[1] ?? m[2], /^(\.\/|data:image\/)/, `${f} loads ${m[1] ?? m[2]}`);
  }
  for (const f of files('ui', /\.(html|js|jsx)$/).filter(ours)) {
    const text = readFileSync(join(root, f), 'utf8');
    assert.doesNotMatch(text, /\bfetch\(\s*["'`]https?:|\bsrc\s*=\s*["'`]https?:|\bhref\s*=\s*["'`]https?:|new (?:EventSource|WebSocket)\(\s*["'`](?:https?|wss?):/,
      `${f} reaches another origin`);
  }
});

test('the UI reaches the server only through its one data layer', () => {
  for (const f of files('ui', /\.(js|jsx)$/).filter(ours).filter((x) => x !== 'ui/api.js' && x !== 'ui/loader.js' && x !== 'ui/auth.js'))
    assert.doesNotMatch(readFileSync(join(root, f), 'utf8'), /\bfetch\(|new EventSource\(/, `${f} calls the server itself`);
});

test('production code never imports a test utility', () => {
  for (const f of [...files('core', /\.ts$/), ...files('server', /\.ts$/)].filter(production))
    for (const spec of imports(f)) assert.ok(!spec.includes('/testing/'), `${f} imports ${spec}`);
});
