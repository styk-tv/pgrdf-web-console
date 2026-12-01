import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDoor } from './door.ts';
import { PolicyRefusal } from './outcome.ts';
import { FakePool, pgError } from './testing/fake-pool.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rejection = async (p: Promise<unknown>): Promise<unknown> => p.then(() => assert.fail('expected a rejection'), (e) => e);

test('run returns the value of the last statement, parsed from JSON', async () => {
  const door = createDoor(new FakePool(() => ({ graphs: 3 })));
  assert.deepEqual(await door.run('select 1;', {}, { budgetMs: 500 }), { graphs: 3 });
});

test('every statement is sent with its budget in front, in one batch', async () => {
  const pool = new FakePool(() => 1);
  await createDoor(pool).run('select 1;', {}, { budgetMs: 250 });
  assert.match(pool.log[0], /^set local statement_timeout = 250;\nselect 1;$/);
});

test("a value is sent as a quoted literal, with any quote in it doubled", async () => {
  const pool = new FakePool(() => 1);
  await createDoor(pool).run(`select f(:'iri');`, { iri: "urn:a'); drop table t; --" }, { budgetMs: 500 });
  assert.ok(pool.log[0].endsWith(`select f('urn:a''); drop table t; --');`));
});

test('a statement that names a value nobody passed is refused before it is sent', async () => {
  const pool = new FakePool(() => 1);
  const e = await rejection(createDoor(pool).run(`select f(:'iri');`, {}, { budgetMs: 500 }));
  assert.ok(e instanceof PolicyRefusal && e.policy === 'internal argument wiring');
  assert.equal(pool.log.length, 0);
});

test('the connection goes back to the pool after an answer', async () => {
  const pool = new FakePool(() => 1);
  await createDoor(pool).run('select 1;', {}, { budgetMs: 500 });
  assert.deepEqual(pool.clients[0].released, [undefined]);
});

test('an engine verdict is passed on untouched, and the connection is kept', async () => {
  const pool = new FakePool(() => { throw pgError('42501', 'not listed'); });
  const e = await rejection(createDoor(pool).run('select 1;', {}, { budgetMs: 500 })) as { code: string };
  assert.equal(e.code, '42501');
  assert.deepEqual(pool.clients[0].released, [undefined]);
  assert.equal(pool.clients.length, 1, 'a verdict is never retried');
});

test('a read that loses its connection is tried once more on a fresh one, and the broken one is discarded', async () => {
  let calls = 0;
  const pool = new FakePool(() => { if (++calls === 1) throw new Error('Connection terminated unexpectedly'); return 'ok'; });
  assert.equal(await createDoor(pool).run('select 1;', {}, { budgetMs: 500 }), 'ok');
  assert.equal(pool.clients.length, 2);
  assert.ok(pool.clients[0].released[0] instanceof Error, 'the broken connection is not reused');
});

test('a second lost connection is a fault, not a third try', async () => {
  const pool = new FakePool(() => { throw new Error('Connection terminated unexpectedly'); });
  const e = await rejection(createDoor(pool).run('select 1;', {}, { budgetMs: 500 }));
  assert.ok(e instanceof Error && !(e instanceof PolicyRefusal));
  assert.equal(pool.clients.length, 2);
});

test('a statement the database stops at its budget is a call-budget refusal', async () => {
  const pool = new FakePool(async () => { await sleep(40); throw pgError('57014', 'canceling statement due to statement timeout'); });
  const e = await rejection(createDoor(pool).run('select 1;', {}, { budgetMs: 30 }));
  assert.ok(e instanceof PolicyRefusal && e.policy === 'call budget');
  assert.match((e as PolicyRefusal).message, /30 ms/);
});

test('a statement stopped from outside, inside its budget, stays a 57014 with no verdict', async () => {
  const pool = new FakePool(() => { throw pgError('57014', 'canceling statement due to user request'); });
  const e = await rejection(createDoor(pool).run('select 1;', {}, { budgetMs: 5000 })) as { code?: string };
  assert.ok(!(e instanceof PolicyRefusal));
  assert.equal(e.code, '57014');
});

test("aborting a running call cancels its backend out of band and ends it as 'cancelled'", async () => {
  const pool = new FakePool(() => new Promise(() => {}));   // never answers by itself
  const ac = new AbortController();
  const pending = rejection(createDoor(pool).run('select slow();', {}, { budgetMs: 5000, signal: ac.signal }));
  await sleep(5);
  ac.abort();
  const e = await pending;
  assert.ok(e instanceof PolicyRefusal && e.policy === 'cancelled');
  assert.ok(pool.log.some((s) => s.includes(`pg_cancel_backend(${pool.clients[0].processID})`)));
  assert.deepEqual(pool.clients[0].released, [undefined]);
});

test('a call that is already aborted never reaches the database', async () => {
  const pool = new FakePool(() => 1);
  const ac = new AbortController();
  ac.abort();
  const e = await rejection(createDoor(pool).run('select 1;', {}, { budgetMs: 500, signal: ac.signal }));
  assert.ok(e instanceof PolicyRefusal && e.policy === 'cancelled');
  assert.equal(pool.clients.length, 0);
});

test('the door tells its listeners when a new backend connection is made', async () => {
  const pool = new FakePool(() => 1);
  const door = createDoor(pool);
  let seen = 0;
  door.onNewConnection(() => { seen++; });
  await door.run('select 1;', {}, { budgetMs: 500 });
  assert.equal(seen, 1);
});

test('close ends the pool', async () => {
  const pool = new FakePool(() => 1);
  await createDoor(pool).close();
  assert.equal(pool.ended, true);
});
