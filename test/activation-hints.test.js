import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveActivationHints, toDshEffort } from '../lib/activation-hints.js';

test('capability enabled passes the authorized route and DSH effort mapping', () => {
  const hints = resolveActivationHints({
    card: { id: 'c1', model: 'm-1', effort: 'high' },
    config: {},
    provider: { name: 'p', supportedReasoningEfforts: ['low', 'high'] },
    capability: { enabled: true, provider: 'p', model: 'm-1', modelAllowed: true, supportedEfforts: ['low', 'high'] },
  });
  assert.equal(hints.capabilityGap, false);
  assert.equal(hints.capabilityStatus, 'enabled');
  assert.equal(hints.provider, 'p');
  assert.equal(hints.model, 'm-1');
  assert.equal(hints.reasoningEffort, 'high');
});

test('capability disabled omits model/effort and records the gap', () => {
  const hints = resolveActivationHints({
    card: { id: 'c1', model: 'm-1', effort: 'high' },
    config: {},
    capability: false,
  });
  assert.equal(hints.model, null);
  assert.equal(hints.reasoningEffort, null);
  assert.equal(hints.capabilityGap, true);
  assert.equal(hints.capabilityStatus, 'disabled');
});

test('an unauthorized model is not passed and becomes a gap', () => {
  const hints = resolveActivationHints({
    card: { id: 'c1', model: 'm-1', effort: 'high' },
    config: {},
    capability: { enabled: true, modelAllowed: false, gapReason: 'not in allowed list' },
  });
  assert.equal(hints.model, null);
  assert.equal(hints.capabilityGap, true);
  assert.equal(hints.capabilityStatus, 'unauthorized');
  assert.match(hints.gapReason, /allowed list/);
});

test('effort mapping none->off, medium->high, and unsupported efforts use the nearest DSH level', () => {
  assert.equal(toDshEffort('none'), 'off');
  assert.equal(toDshEffort('medium'), 'high');
  const hints = resolveActivationHints({
    card: { id: 'c1', model: 'm-1', effort: 'none' },
    config: {},
    capability: { enabled: true, provider: 'p', model: 'm-1', modelAllowed: true, supportedEfforts: ['low', 'high'] },
  });
  assert.equal(hints.reasoningEffort, 'low', 'off unsupported falls back to the lowest available effort');
});
