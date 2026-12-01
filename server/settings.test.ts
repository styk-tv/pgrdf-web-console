import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readServerSettings, SettingsError } from './settings.ts';

test('listens on loopback port 3301 unless told otherwise', () => {
  const s = readServerSettings({}, 'full');
  assert.deepEqual([s.host, s.port], ['127.0.0.1', 3301]);
});

test('HOST and PORT are taken as given when the host is a loopback address', () => {
  const s = readServerSettings({ HOST: '::1', PORT: '4000' }, 'full');
  assert.deepEqual([s.host, s.port], ['::1', 4000]);
});

test('refuses any other address on a door that can write', () => {
  assert.throws(() => readServerSettings({ HOST: '0.0.0.0', CONSOLE_ALLOW_REMOTE: '1' }, 'full'), SettingsError);
});

test('refuses any other address on a read-only door too, unless remote use is switched on', () => {
  assert.throws(() => readServerSettings({ HOST: '0.0.0.0' }, 'read-only'), SettingsError);
  assert.equal(readServerSettings({ HOST: '0.0.0.0', CONSOLE_ALLOW_REMOTE: '1' }, 'read-only').host, '0.0.0.0');
});

test('extra host names come as a comma-separated list', () => {
  assert.deepEqual(readServerSettings({ CONSOLE_ALLOWED_HOSTS: ' console.internal, Other.Name ,' }, 'full').allowedHosts,
    ['console.internal', 'Other.Name']);
  assert.deepEqual(readServerSettings({}, 'full').allowedHosts, []);
});

test('the size above which a shape is computed only on request can be set', () => {
  assert.equal(readServerSettings({}, 'full').shapeAutoMaxTriples, 2_000_000);
  assert.equal(readServerSettings({ CONSOLE_SHAPE_AUTO_MAX_TRIPLES: '500' }, 'full').shapeAutoMaxTriples, 500);
  assert.throws(() => readServerSettings({ CONSOLE_SHAPE_AUTO_MAX_TRIPLES: 'big' }, 'full'), SettingsError);
});

test('a port that is not a port is refused', () => {
  assert.throws(() => readServerSettings({ PORT: '70000' }, 'full'), SettingsError);
  assert.throws(() => readServerSettings({ PORT: 'http' }, 'full'), SettingsError);
});
