import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PolicyRefusal, toOutcome } from './outcome.ts';
import { pgError } from './testing/fake-pool.ts';

test('a policy refusal carries its rule and its cure, and no SQLSTATE', () => {
  const o = toOutcome(new PolicyRefusal('unknown graph <urn:x>', 'unknown graph', 'check the IRI'), 'demo');
  assert.equal(o.outcome, 'refusal');
  assert.deepEqual({ policy: o.policy, cure: o.cure, sqlstate: o.sqlstate, door: o.door },
    { policy: 'unknown graph', cure: 'check the IRI', sqlstate: undefined, door: 'demo' });
});

test('a declared engine class is a refusal, with the SQLSTATE and the hint as its cure', () => {
  const o = toOutcome(pgError('42501', 'not listed to this role', { hint: 'ask the owner', detail: 'graph 7' }), 'demo');
  assert.equal(o.outcome, 'refusal');
  assert.deepEqual({ sqlstate: o.sqlstate, class: o.class, cure: o.cure, detail: o.detail },
    { sqlstate: '42501', class: 'insufficient_privilege', cure: 'ask the owner', detail: 'graph 7' });
});

test('a class without a code-level label uses the class label', () => {
  const o = toOutcome(pgError('22012', 'division by zero'), 'demo');
  assert.equal(o.outcome === 'refusal' && o.class, 'invalid_input');
});

test('class XX is a fault: no verdict was reached', () => {
  const o = toOutcome(pgError('XX000', 'internal error', { hint: 'report it' }), 'demo');
  assert.equal(o.outcome, 'fault');
  assert.deepEqual({ sqlstate: o.sqlstate, hint: o.outcome === 'fault' && o.hint }, { sqlstate: 'XX000', hint: 'report it' });
});

test('an error with no SQLSTATE is a fault', () => {
  const o = toOutcome(new Error('connect ECONNREFUSED'), 'demo');
  assert.equal(o.outcome, 'fault');
  assert.equal(o.sqlstate, undefined);
});

test('the outcome is decided by the SQLSTATE, never by the message text', () => {
  assert.equal(toOutcome(pgError('22023', 'internal error: fault'), 'demo').outcome, 'refusal');
  assert.equal(toOutcome(pgError('XX000', 'invalid input refused'), 'demo').outcome, 'fault');
});

test('every outcome has a plain-text form that names the door', () => {
  const o = toOutcome(pgError('42704', 'no such graph'), 'demo');
  assert.match(o.text, /REFUSED/);
  assert.match(o.text, /42704/);
  assert.match(o.text, /demo/);
  assert.match(toOutcome(new Error('boom'), 'demo').text, /FAULT/);
});
