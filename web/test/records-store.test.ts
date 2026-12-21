import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRecordsStore } from '../src/records/store.js';

// A hand-driven world: every read waits until the test answers it.
function world() {
  const w: any = { inventory: [], verdictReads: 0, homeRuns: 0, timers: [], change: null, unsubscribed: 0 };
  w.io = {
    readCollections: (signal: AbortSignal) => new Promise((resolve, reject) => w.inventory.push({ resolve, reject, signal })),
    readVerdicts: () => { w.verdictReads++; return Promise.resolve(null); },
    readHome: async function* () { w.homeRuns++; yield { key: 'titles', rows: [{ g: 'urn:a', o: 'urn:a', t: 'Alpha' }], ms: 1 }; },
    onChange: (fn: any) => { w.change = fn; return () => { w.unsubscribed++; }; },
    later: (fn: any, ms: number) => { const t = { fn, ms, cancelled: false }; w.timers.push(t); return () => { t.cancelled = true; }; },
  };
  return w;
}
const settle = () => new Promise((r) => setTimeout(r, 0));

test('nothing is read until someone listens; then the inventory, the verdicts and the home reads', async () => {
  const w = world();
  const s = createRecordsStore(w.io);
  assert.equal(w.inventory.length, 0);
  const off = s.subscribe(() => {});
  assert.equal(w.inventory.length, 1);
  assert.equal(w.verdictReads, 1);
  w.inventory[0].resolve([{ iri: 'urn:a', asserted: 3 }]);
  await settle();
  assert.deepEqual(s.get().graphs, [{ iri: 'urn:a', asserted: 3 }]);
  assert.equal(w.homeRuns, 1);
  assert.equal(s.get().names.get('urn:a'), 'Alpha');
  off();
});

test('a change reads the list again, and the home reads 2 s after the last change', async () => {
  const w = world();
  const s = createRecordsStore(w.io);
  const off = s.subscribe(() => {});
  w.inventory[0].resolve([{ iri: 'urn:a' }]);
  await settle();
  w.change(['urn:a']);
  w.change(['urn:a']);
  assert.equal(w.inventory.length, 3);
  assert.equal(w.timers.filter((t: any) => !t.cancelled).length, 1, 'one re-read pending, the earlier one dropped');
  assert.equal(w.timers.at(-1).ms, 2000);
  w.timers.at(-1).fn();
  await settle();
  assert.equal(w.homeRuns, 2);
  off();
});

test('a newer reload cancels the older one, whose answer is never shown', async () => {
  const w = world();
  const s = createRecordsStore(w.io);
  const off = s.subscribe(() => {});
  w.change(null);
  assert.equal(w.inventory[0].signal.aborted, true);
  w.inventory[0].resolve([{ iri: 'urn:old' }]);
  w.inventory[1].resolve([{ iri: 'urn:new' }]);
  await settle();
  assert.deepEqual(s.get().graphs.map((g: any) => g.iri), ['urn:new']);
  off();
});

test('a failed reload keeps the list and says it may be out of date', async () => {
  const w = world();
  const s = createRecordsStore(w.io);
  const off = s.subscribe(() => {});
  w.inventory[0].resolve([{ iri: 'urn:a' }]);
  await settle();
  w.change(null);
  w.inventory[1].reject(new Error('gone'));
  await settle();
  assert.deepEqual(s.get().graphs.map((g: any) => g.iri), ['urn:a']);
  assert.match(s.get().note, /out of date.*gone/);
  assert.equal(s.get().failed, null);
  off();
});

test('the last listener leaving stops listening for changes; what was read is kept', async () => {
  const w = world();
  const s = createRecordsStore(w.io);
  const a = s.subscribe(() => {});
  const b = s.subscribe(() => {});
  w.inventory[0].resolve([{ iri: 'urn:a' }]);
  await settle();
  a();
  assert.equal(w.unsubscribed, 0);
  b();
  assert.equal(w.unsubscribed, 1);
  assert.deepEqual(s.get().graphs.map((g: any) => g.iri), ['urn:a']);
  s.subscribe(() => {});
  assert.equal(w.inventory.length, 2, 'coming back reads again');
});

test('changes reach whoever asked, with the collections they name', async () => {
  const w = world();
  const s = createRecordsStore(w.io);
  const off = s.subscribe(() => {});
  const got: any[] = [];
  const stop = s.onChanged((c: any) => got.push(c));
  w.change(['urn:a']);
  stop();
  w.change(['urn:b']);
  assert.deepEqual(got, [['urn:a']]);
  off();
});

test('pending counts the home reads not landed yet', async () => {
  const w = world();
  const s = createRecordsStore(w.io);
  const off = s.subscribe(() => {});
  w.inventory[0].resolve([]);
  await settle();
  assert.equal(s.get().pending, s.get().total - 1);
  off();
});
