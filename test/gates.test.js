import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  filterDispatchable,
  gateAllows,
  gateOf,
  gatePhase,
  GATE_GROUP_TAG,
  GATE_OVERALL_TAG,
} from '../lib/gates.js';

const card = (id, { state = 'pending', tags = [] } = {}) => ({ id, state, tags, role: 'coder' });

test('a card participates in at most one gate; overall wins', () => {
  assert.equal(gateOf(card('a')), null);
  assert.equal(gateOf(card('a', { tags: [GATE_GROUP_TAG] })), 'group');
  assert.equal(gateOf(card('a', { tags: [GATE_OVERALL_TAG] })), 'overall');
  assert.equal(gateOf(card('a', { tags: [GATE_GROUP_TAG, GATE_OVERALL_TAG] })), 'overall');
  assert.equal(gateOf(null), null);
});

test('base work must be all done before any gate dispatches', () => {
  const phase = gatePhase([
    card('a', { state: 'done' }),
    card('b', { state: 'claimed' }),
    card('group-1', { tags: [GATE_GROUP_TAG] }),
    card('overall-1', { tags: [GATE_OVERALL_TAG] }),
  ]);
  assert.equal(phase.phase, 'base');
  assert.equal(phase.base.total, 2);
  assert.equal(phase.base.done, 1);
  assert.equal(phase.base.outstanding, 1);
  assert.equal(phase.releaseReady, false);
  assert.deepEqual(filterDispatchable([card('b'), card('group-1', { tags: [GATE_GROUP_TAG] })], phase.phase).map((c) => c.id), ['b']);
});

test('a failed base card blocks the group gate: not green', () => {
  const phase = gatePhase([
    card('a', { state: 'done' }),
    card('b', { state: 'failed' }),
    card('group-1', { tags: [GATE_GROUP_TAG] }),
  ]);
  assert.equal(phase.phase, 'base');
  assert.equal(phase.base.failed, 1);
  assert.equal(gateAllows(card('group-1', { tags: [GATE_GROUP_TAG] }), phase.phase), false);
});

test('group gates dispatch after base work, overall gates wait for the group gate', () => {
  const groupOpen = gatePhase([
    card('a', { state: 'done' }),
    card('group-1', { tags: [GATE_GROUP_TAG] }),
    card('overall-1', { tags: [GATE_OVERALL_TAG] }),
  ]);
  assert.equal(groupOpen.phase, 'group');
  assert.equal(gateAllows(card('group-1', { tags: [GATE_GROUP_TAG] }), groupOpen.phase), true);
  assert.equal(gateAllows(card('overall-1', { tags: [GATE_OVERALL_TAG] }), groupOpen.phase), false);

  const overallOpen = gatePhase([
    card('a', { state: 'done' }),
    card('group-1', { state: 'done', tags: [GATE_GROUP_TAG] }),
    card('overall-1', { tags: [GATE_OVERALL_TAG] }),
  ]);
  assert.equal(overallOpen.phase, 'overall');
  assert.equal(gateAllows(card('group-1', { state: 'done', tags: [GATE_GROUP_TAG] }), overallOpen.phase), false);
  assert.equal(gateAllows(card('overall-1', { tags: [GATE_OVERALL_TAG] }), overallOpen.phase), true);
});

test('release requires an overall gate that is all green', () => {
  const done = gatePhase([
    card('a', { state: 'done' }),
    card('group-1', { state: 'done', tags: [GATE_GROUP_TAG] }),
    card('overall-1', { state: 'done', tags: [GATE_OVERALL_TAG] }),
  ]);
  assert.equal(done.phase, 'released');
  assert.equal(done.releaseReady, true);

  const missing = gatePhase([card('a', { state: 'done' })]);
  assert.equal(missing.phase, 'no-overall');
  assert.equal(missing.releaseReady, false);
  assert.match(missing.reason, /overall gate/);

  const failing = gatePhase([
    card('a', { state: 'done' }),
    card('overall-1', { state: 'failed', tags: [GATE_OVERALL_TAG] }),
  ]);
  assert.equal(failing.phase, 'overall');
  assert.equal(failing.releaseReady, false);
});

test('draft cards never gate progress', () => {
  const phase = gatePhase([
    card('a', { state: 'done' }),
    { ...card('draft-1'), draft: true },
    card('group-1', { tags: [GATE_GROUP_TAG] }),
  ]);
  assert.equal(phase.phase, 'group', 'a draft does not keep the base phase open');
  assert.equal(phase.base.total, 1);
  assert.equal(phase.base.outstanding, 0);
});

test('superseded cards never gate progress and are not dispatched', () => {
  const phase = gatePhase([
    card('a', { state: 'done' }),
    { ...card('old-1'), superseded: true },
    card('group-1', { tags: [GATE_GROUP_TAG] }),
  ]);
  assert.equal(phase.phase, 'group');
  assert.equal(phase.base.total, 1);
  assert.equal(phase.base.outstanding, 0);
  assert.equal(gateAllows({ ...card('old-1'), superseded: true }, phase.phase), false);
});

test('an unknown board read never dispatches a gate card', () => {
  assert.equal(gateAllows(card('a'), 'unknown'), true);
  assert.equal(gateAllows(card('group-1', { tags: [GATE_GROUP_TAG] }), 'unknown'), false);
  assert.equal(gateAllows(card('overall-1', { tags: [GATE_OVERALL_TAG] }), 'unknown'), false);
  assert.equal(gateAllows(card('a'), 'ungated'), true);
});
