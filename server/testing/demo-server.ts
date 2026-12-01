// Test utility: the console server over an in-memory engine, for driving the UI in a
// browser with no database. Run: node --import tsx server/testing/demo-server.ts [port]
// Not imported by production code.

import path from 'node:path';
import { readConfig } from '../../core/config.ts';
import { createCore } from '../../core/core.ts';
import { FakeEngine, graphRow } from '../../core/testing/fake-engine.ts';
import { createConsoleServer } from '../http.ts';

const engine = new FakeEngine();
const sizes = [11_944_476, 5_592_712, 2_060_114, 1_204_880, 310_500, 41_208, 9_871, 1_712, 310, 42, 0];
engine.graphs = Array.from({ length: 60 }, (_, i) => graphRow({
  graph_id: i + 1,
  iri: `urn:example:${['catalog', 'registry', 'ontology', 'shapes', 'archive'][i % 5]}:${2000 + i}`,
  asserted: sizes[i % sizes.length] + i,
  inferred: i % 4 === 0 ? 193 + i : 0,
  materialization: ['never', 'current', 'stale'][i % 3],
  locked: i % 7 === 3,
  lock_reason: i % 7 === 3 ? 'checkpoint' : null,
  source_sha256: i % 2 ? `3f9a1c20${String(i).padStart(4, '0')}${'ab'.repeat(26)}` : null,
  source_loads: i % 2 ? 1 + (i % 3) : 0,
  owner: i % 3 ? 'pgrdf_mcp__demo' : null,
  created_at: i % 3 ? '2026-10-01T09:30:00+00:00' : null,
  counts_verified: i !== 5,
  change_seq: 40 + i,
}));
engine.states = Object.fromEntries(engine.graphs.map((g, i) => [g.iri, ['ingested', 'materialized', 'validated', 'locked'][i % 4]]).filter((_, i) => i % 6 !== 0));
for (const g of engine.graphs) {
  engine.triples[g.iri] = g.asserted === 0 ? [] : Array.from({ length: 10 }, (_, k) => [
    `http://example.org/item/${k}`, k % 2 ? 'http://xmlns.com/foaf/0.1/name' : 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
    k % 2 ? `Item ${k}` : 'http://xmlns.com/foaf/0.1/Person'] as [string, string, string]);
  engine.shapes[g.iri] = {
    classes: [['http://xmlns.com/foaf/0.1/Person', Math.ceil(g.asserted / 29)], ['http://xmlns.com/foaf/0.1/Organization', Math.ceil(g.asserted / 400)]],
    predicates: [['http://www.w3.org/1999/02/22-rdf-syntax-ns#type', Math.ceil(g.asserted / 27)], ['http://xmlns.com/foaf/0.1/name', Math.ceil(g.asserted / 30)]],
  };
}
engine.delayMs = { row: 1, sample: 3, shape: Number(process.env.DEMO_SHAPE_MS ?? 250) };
if (process.env.DEMO_ENGINE_VERSION) engine.id.version = process.env.DEMO_ENGINE_VERSION;

const core = createCore(readConfig({ PGRDF_INSTANCE: 'demo', PGRDF_DOOR: 'demo.fixture' }), engine);
const app = createConsoleServer({
  core, uiDir: path.resolve(import.meta.dirname, '..', '..', 'ui'), allowedHosts: [], feedIntervalMs: 500,
  shapeAutoMaxTriples: 2_000_000,
});
const port = Number(process.argv[2] ?? 3399);
app.server.listen(port, '127.0.0.1', () => process.stderr.write(`[demo] http://127.0.0.1:${port}/ · in-memory engine, no database\n`));

// A committed act every few seconds on one graph, so the event stream has something to say.
let act = 0;
if (process.env.DEMO_ACTS !== '0')
  setInterval(() => {
    const g = engine.graphs[7];
    g.asserted += 1;
    g.change_seq += 1;
    engine.acts.push({ xact: engine.completeBelow, act_id: ++act, graph_id: g.graph_id, graph_iri: g.iri, act: 'load' });
    engine.completeBelow += 1;
  }, 5000).unref();
