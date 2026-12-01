// Dev loader, as before: fetch each .jsx module fresh, transform it with Babel, and run
// it in the global scope, in order. The only change is that a transformed module runs
// from a blob URL instead of an inline script, so the page's content policy can forbid
// inline script altogether.

import * as api from './api.js';
import * as auth from './auth.js';
import * as lib from './lib.js';

window.ConsoleApi = api;
window.ConsoleLib = lib;

const MODULES = [
  'data.jsx', 'tweaks-panel.jsx',
  'components/topbar.jsx', 'components/sidebar.jsx', 'components/canvas.jsx',
  'components/bottom.jsx', 'components/browser.jsx', 'workbench-state.jsx',
  'components/workbench-shell.jsx', 'components/progression-rail.jsx',
  'components/code-block-card.jsx', 'app.jsx',
];

const run = (code, name) => new Promise((resolve, reject) => {
  const url = URL.createObjectURL(new Blob([`${code}\n//# sourceURL=${name}`], { type: 'text/javascript' }));
  const s = document.createElement('script');
  s.dataset.module = name;
  s.src = url;
  s.onload = () => { URL.revokeObjectURL(url); resolve(); };
  s.onerror = () => reject(new Error(`could not run ${name}`));
  document.body.appendChild(s);
});

// With logins on, the page signs in before anything else asks the API (the browser may
// leave for the issuer here and come back). With logins off this is one small request.
try {
  await auth.ensureLogin();
} catch (e) {
  document.body.textContent = `Sign-in failed: ${e.message}`;
  throw e;
}

const build = Date.now();
// Fetched and transformed side by side, run strictly in order.
const compiled = MODULES.map(async (name) => {
  const src = await fetch(`./${name}?b=${build}`, { cache: 'no-store' }).then((r) => r.text());
  return window.Babel.transform(src, { presets: ['react'], filename: name }).code;
});
for (const [i, name] of MODULES.entries()) {
  try { await run(await compiled[i], name); } catch (e) { console.error('load failed:', name, e); break; }
}
