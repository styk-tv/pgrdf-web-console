import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readEach } from '../src/records/reads.js';

test('a read that fails comes back with what it was asking, so the page can say what was not read', async () => {
  const was = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error('down'); }) as typeof fetch;
  try {
    const got = [];
    for await (const r of readEach([{ key: 'types', what: 'the types it defines', query: 'SELECT * {}' }])) got.push(r);
    assert.equal(got.length, 1);
    assert.equal(got[0].key, 'types');
    assert.equal(got[0].what, 'the types it defines');
    assert.match(got[0].error, /could not be reached/);
  } finally { globalThis.fetch = was; }
});
