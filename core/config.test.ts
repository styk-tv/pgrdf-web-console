import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, readConfig } from './config.ts';

const base = { PGRDF_INSTANCE: 'demo-db' };

test('refuses to start without PGRDF_INSTANCE, naming the variable', () => {
  assert.throws(() => readConfig({}), (e: unknown) => e instanceof ConfigError && /PGRDF_INSTANCE/.test(e.message));
});

test("the door's role is pgrdf_mcp__<instance>, hyphens as underscores", () => {
  assert.equal(readConfig(base).expectedRole, 'pgrdf_mcp__demo_db');
});

test('connects as the door role unless PGRDF_USER names another', () => {
  assert.equal(readConfig(base).pg.user, 'pgrdf_mcp__demo_db');
  assert.equal(readConfig({ ...base, PGRDF_USER: 'someone' }).pg.user, 'someone');
});

test('the door is named after the instance unless PGRDF_DOOR names it', () => {
  assert.equal(readConfig(base).door, 'demo-db');
  assert.equal(readConfig({ ...base, PGRDF_DOOR: 'demo.localhost' }).door, 'demo.localhost');
});

test('takes the same connection variables as pgrdf-mcp, with its defaults', () => {
  assert.deepEqual(
    { ...readConfig(base).pg, user: undefined },
    { host: '127.0.0.1', port: 5432, database: 'postgres', user: undefined, password: undefined },
  );
  const c = readConfig({ ...base, PGRDF_HOST: 'db', PGRDF_PORT: '6000', PGRDF_DB: 'rdf', PGRDF_PASSWORD: 's3' });
  assert.deepEqual({ host: c.pg.host, port: c.pg.port, database: c.pg.database, password: c.pg.password },
    { host: 'db', port: 6000, database: 'rdf', password: 's3' });
});

test('posture is full by default and read-only on request; anything else is refused', () => {
  assert.equal(readConfig(base).posture, 'full');
  assert.equal(readConfig({ ...base, PGRDF_POSTURE: 'Read-Only' }).posture, 'read-only');
  assert.throws(() => readConfig({ ...base, PGRDF_POSTURE: 'open' }), ConfigError);
});

test('the read pool holds 4 connections unless CONSOLE_POOL_READS says otherwise', () => {
  assert.equal(readConfig(base).poolReads, 4);
  assert.equal(readConfig({ ...base, CONSOLE_POOL_READS: '9' }).poolReads, 9);
  assert.throws(() => readConfig({ ...base, CONSOLE_POOL_READS: 'many' }), ConfigError);
  assert.throws(() => readConfig({ ...base, CONSOLE_POOL_READS: '0' }), ConfigError);
});

test('a port that is not a number is refused', () => {
  assert.throws(() => readConfig({ ...base, PGRDF_PORT: 'abc' }), ConfigError);
});
