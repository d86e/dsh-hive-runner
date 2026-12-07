import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveWorkerEffort } from '../lib/effort.js';

test('unset effort defaults to low and is configurable', () => {
  assert.deepEqual(resolveWorkerEffort({ id: 'c1' }, {}), { requested: 'low', effective: 'low', downgraded: false });
  assert.equal(resolveWorkerEffort({ id: 'c1' }, { workerEffort: 'medium' }).effective, 'medium');
});

test('only explicit high/max raises the effort; none may lower it', () => {
  assert.equal(resolveWorkerEffort({ effort: 'high' }, {}).effective, 'high');
  assert.equal(resolveWorkerEffort({ effort: 'max' }, {}).effective, 'max');
  assert.equal(resolveWorkerEffort({ effort: 'medium' }, {}).effective, 'low', 'medium hint does not raise');
  assert.equal(resolveWorkerEffort({ effort: 'none' }, {}).effective, 'none');
});

test('an unsupported effort downgrades to the nearest supported level and logs once', () => {
  const provider = { name: 'p1', supportedReasoningEfforts: ['none', 'low', 'medium'] };
  const logs = [];
  const first = resolveWorkerEffort({ effort: 'max' }, {}, provider, { log: (...args) => logs.push(args.join(' ')) });
  assert.deepEqual(first, { requested: 'max', effective: 'medium', downgraded: true });
  assert.equal(logs.length, 1);
  resolveWorkerEffort({ effort: 'max' }, {}, provider, { log: (...args) => logs.push(args.join(' ')) });
  assert.equal(logs.length, 1, 'the same downgrade is recorded once');
  const supportedHigh = { name: 'p2', supportedEfforts: ['none', 'high'] };
  assert.equal(resolveWorkerEffort({ effort: 'max' }, {}, supportedHigh).effective, 'high');
});
test('explicit off/none stays at none instead of the low default', () => {
  assert.equal(resolveWorkerEffort({ effort: 'off' }, {}).effective, 'none');
  assert.equal(resolveWorkerEffort({ effort: 'none' }, {}).effective, 'none');
  assert.equal(resolveWorkerEffort({ effort: 'off' }, { workerEffort: 'medium' }).effective, 'none');
  const provider = { name: 'off-provider', supportedReasoningEfforts: ['low', 'medium'] };
  assert.equal(resolveWorkerEffort({ effort: 'off' }, {}, provider).effective, 'low', 'unsupported none falls back to the lowest available');
});
