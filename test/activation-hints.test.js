import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveActivationHints } from '../lib/activation-hints.js';

test('capability enabled passes the task model and resolved effort hint', () => {
  const hints = resolveActivationHints({
    card: { id: 'c1', model: 'm-1', effort: 'high' },
    config: {},
    provider: { name: 'p', supportedReasoningEfforts: ['low', 'high'] },
    capability: true,
  });
  assert.equal(hints.capabilityGap, false);
  assert.equal(hints.capabilityStatus, 'enabled');
  assert.equal(hints.model, 'm-1');
  assert.equal(hints.effort.effective, 'high');
});

test('capability disabled omits model/effort and records the gap', () => {
  const hints = resolveActivationHints({
    card: { id: 'c1', model: 'm-1', effort: 'high' },
    config: {},
    capability: false,
  });
  assert.equal(hints.model, null);
  assert.equal(hints.capabilityGap, true);
  assert.equal(hints.capabilityStatus, 'disabled');
  assert.match(hints.gapReason, /capability/);
});

test('off maps to none and a capability resolver failure is a gap, never a throw', () => {
  const off = resolveActivationHints({ card: { effort: 'off' }, capability: true });
  assert.equal(off.effort.effective, 'none');
  const failed = resolveActivationHints({
    card: { id: 'c1' },
    capability: true,
    resolveCapability: () => { throw new Error('capability probe failed'); },
  });
  assert.equal(failed.capabilityGap, true);
  assert.match(failed.gapReason, /capability probe failed/);
});
