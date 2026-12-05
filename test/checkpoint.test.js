import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CHECKPOINT_INSTRUCTION,
  createCheckpointController,
  renderCheckpoint,
  taskCheckpointStats,
} from '../lib/checkpoint.js';

const T0 = Date.parse('2026-12-05T12:00:00.000Z');
const MIN = 60_000;

function harness({ notifierLive = true, gate = { phase: 'group', releaseReady: false, reason: 'waiting for base' } } = {}) {
  const messages = [];
  let live = notifierLive;
  let repoGate = gate;
  const supervisor = { status: () => ({ repos: [{ repo: '/repo', gate: repoGate }] }) };
  const board = {
    tasks: [
      { id: 'a-1', state: 'done', title: 'Build login', doneAt: '2026-12-05T11:58:00.000Z' },
      { id: 'a-2', state: 'failed', title: 'Fix logout', updatedAt: '2026-12-05T11:57:00.000Z' },
    ],
    ready: [],
  };
  const events = [
    { ts: '2026-12-05T11:59:00.000Z', kind: 'arch_review', task: 'a-1' },
    { ts: '2026-12-05T11:59:30.000Z', kind: 'queen_intervention', task: 'a-2' },
  ];
  const notifier = {
    deliver(body) {
      if (!live) return { delivered: false, reason: 'no-live-queen-session' };
      messages.push(body);
      return { delivered: true, via: 'followup' };
    },
  };
  const controller = createCheckpointController({
    supervisor,
    loadBoard: async () => ({ tasks: board.tasks, ready: board.ready }),
    loadEvents: () => events,
    notifier,
    now: () => T0,
  });
  return {
    controller,
    messages,
    board,
    events,
    setLive: (value) => { live = value; },
    setGate: (value) => { repoGate = value; },
  };
}

test('a drained queue sends one checkpoint with stats, completion, gate and events', async () => {
  const h = harness();
  const results = await h.controller.tick();
  assert.equal(h.messages.length, 1);
  assert.equal(results.length, 1);
  const body = h.messages[0];
  assert.match(body, /Tasks: done=1 failed=1 pending=0 claimed=0 total=2/);
  assert.match(body, /Recently completed: "Build login"/);
  assert.match(body, /Gate: phase=group releaseReady=false/);
  assert.match(body, /arch_review×1/);
  assert.match(body, /queen_intervention×1/);
  assert.ok(body.includes(CHECKPOINT_INSTRUCTION));
  assert.match(body, /Trigger: queue-drained/);
});

test('the same state is deduplicated and only a changed state sends again', async () => {
  const h = harness();
  await h.controller.tick();
  assert.equal(h.messages.length, 1);

  await h.controller.tick();
  assert.equal(h.messages.length, 1);

  h.board.tasks[1] = { id: 'a-2', state: 'done', title: 'Fix logout', doneAt: '2026-12-05T11:58:30.000Z' };
  await h.controller.tick();
  assert.equal(h.messages.length, 2);
  assert.match(h.messages[1], /Trigger: all-done/);
  assert.match(h.messages[1], /done=2 failed=0 pending=0/);
});

test('a gate phase advance triggers even while the queue is not drained', async () => {
  const h = harness({ gate: { phase: 'base', releaseReady: false } });
  h.board.tasks = [{ id: 'a-1', state: 'pending', title: 'Waiting on the gate' }];
  h.board.ready = [{ id: 'a-1' }];
  await h.controller.tick();
  assert.equal(h.messages.length, 0, 'no trigger at the base phase');

  h.setGate({ phase: 'group', releaseReady: false, reason: 'base done' });
  await h.controller.tick();
  assert.equal(h.messages.length, 1);
  assert.match(h.messages[0], /Trigger: gate-advanced/);
});

test('no-ready work while goals remain triggers after the idle window', async () => {
  let clock = T0;
  const messages = [];
  const h = harness();
  h.board.tasks = [{ id: 'a-1', state: 'pending', title: 'Blocked task' }];
  h.board.ready = [];
  const controller = createCheckpointController({
    supervisor: { status: () => ({ repos: [{ repo: '/repo', gate: { phase: 'base', releaseReady: false } }] }) },
    loadBoard: async () => ({ tasks: h.board.tasks, ready: h.board.ready }),
    loadEvents: () => [],
    notifier: { deliver: (body) => { messages.push(body); return { delivered: true }; } },
    now: () => clock,
  });
  await controller.tick();
  assert.equal(messages.length, 0);
  clock += 10 * MIN;
  await controller.tick();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /Trigger: no-ready/);
});

test('without a live queen session the checkpoint stays pending and flushes later', async () => {
  const h = harness({ notifierLive: false });
  const results = await h.controller.tick();
  assert.equal(h.messages.length, 0);
  assert.equal(results[0].delivered, false);
  assert.equal(h.controller.pendingCount(), 1);
  const pending = h.controller.pending();
  assert.equal(pending.length, 1);
  assert.match(pending[0].body, /checkpoint/);
  assert.ok(pending[0].body.includes(CHECKPOINT_INSTRUCTION));

  h.setLive(true);
  const flushed = h.controller.flushPending();
  assert.equal(flushed.delivered, 1);
  assert.equal(h.controller.pendingCount(), 0);
  assert.equal(h.messages.length, 1);
});

test('taskCheckpointStats and renderCheckpoint produce bounded, explicit output', () => {
  const stats = taskCheckpointStats([
    { id: 'a', state: 'done', title: 'A' },
    { id: 'b', state: 'done', title: 'B' },
    { id: 'c', state: 'failed', title: 'C' },
    { id: 'd', state: 'claimed', title: 'D' },
    { id: 'e', state: 'pending', title: 'E' },
    { id: 'f', state: 'superseded', title: 'F' },
  ]);
  assert.deepEqual(
    { total: stats.total, done: stats.done, failed: stats.failed, pending: stats.pending, claimed: stats.claimed, superseded: stats.superseded },
    { total: 6, done: 2, failed: 1, pending: 1, claimed: 1, superseded: 1 },
  );
  const body = renderCheckpoint({
    repo: '/repo',
    stats,
    gate: { phase: 'overall', releaseReady: true },
    recentEvents: 'arch_review×2',
    trigger: 'all-done',
    at: T0,
  });
  assert.match(body, /Recently completed: "A", "B"/);
  assert.match(body, /Gate: phase=overall releaseReady=true/);
  assert.ok(body.includes(CHECKPOINT_INSTRUCTION));
});
