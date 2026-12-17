import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capabilityGroups } from '../src/graph/shacl-panel.jsx';

test('the engine SHACL capability groups by kind and counts what is enforced', () => {
  const g = capabilityGroups({ features: [
    { feature: 'class', kind: 'component', verdict: 'enforced' },
    { feature: 'sparql', kind: 'component', verdict: 'not evaluated' },
    { feature: 'targetClass', kind: 'target', verdict: 'enforced' },
  ] });
  assert.deepEqual(g.map((x) => [x.kind, x.enforced, x.features.length]), [['component', 1, 2], ['target', 1, 1]]);
  assert.deepEqual(capabilityGroups(null), []);
});
