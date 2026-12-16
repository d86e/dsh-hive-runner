import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CHECKPOINT_INSTRUCTION,
  createCheckpointController,
  renderCheckpoint,
  taskCheckpointStats,
} from '../lib/checkpoint.js';

const T0 = Date.parse('2026-12-05T12:00:00.000Z');
const MIN = 60_000;
const REPO = '/repo';

function harness({ notifierLive = true, compact = false, gate = { phase: 'group', releaseReady: false, reason: 'waiting for base' }, startedAt = T0 - 5_000, tasks, ready = [] } = {}) {
  const messages = [];
  const loadCalls = [];
  let clock = T0;
  let live = notifierLive;
  let repoGate = gate;
  const board = {
    tasks: tasks ?? [
      { id: 'a-1', state: 'done', title: 'Build login', doneAt: '2026-12-05T11:58:00.000Z' },
      { id: 'a-2', state: 'failed', title: 'Fix logout', updatedAt: '2026-12-05T11:57:00.000Z' },
    ],
    ready,
  };
  const events = [
    { ts: '2026-12-05T11:59:00.000Z', kind: 'arch_review', task: 'a-1' },
    { ts: '2026-12-05T11:59:30.000Z', kind: 'queen_intervention', task: 'a-2' },
  ];
  const supervisor = { status: () => ({ repos: [{ repo: REPO, gate: repoGate }] }) };
  const notifier = {
    deliver(body) {
      if (!live) return { delivered: false, reason: 'no-live-queen-session' };
      messages.push(body);
      return { delivered: true, via: 'followup' };
    },
  };
  const controller = createCheckpointController({
    compact,
    supervisor,
    loadBoard: async () => {
      loadCalls.push({ at: clock });
      return { tasks: board.tasks, ready: board.ready };
    },
    loadEvents: () => events,
    notifier,
    now: () => clock,
    startedAt,
  });
  return {
    controller,
    messages,
    board,
    loadCalls,
    advance: (ms) => { clock += ms; },
    setLive: (value) => { live = value; },
    setGate: (value) => { repoGate = value; },
  };
}

test('a drained queue sends one checkpoint with stats, completion, gate and startup context', async () => {
  const h = harness();
  const results = await h.controller.tick();
  assert.equal(h.messages.length, 1);
  assert.equal(results.length, 1);
  const body = h.messages[0];
  assert.match(body, /Context: supervisor 刚启动/);
  assert.match(body, /Tasks: done=1 failed=1 pending=0 claimed=0 total=2/);
  assert.match(body, /Recently completed: "Build login"/);
  assert.match(body, /Gate: phase=group releaseReady=false/);
  assert.match(body, /arch_review×1/);
  assert.match(body, /queen_intervention×1/);
  assert.ok(body.includes(CHECKPOINT_INSTRUCTION));
  assert.match(body, /Trigger: queue-drained/);
});

test('a restart sends the first drained checkpoint after 5 seconds, not 10 minutes', async () => {
  const h = harness({ startedAt: T0 });
  await h.controller.tick();
  assert.equal(h.messages.length, 0, 'not drained long enough at startup');
  h.advance(5_000);
  await h.controller.tick();
  assert.equal(h.messages.length, 1, 'first checkpoint after 5 seconds');
  assert.match(h.messages[0], /supervisor 刚启动/);
});

test('the same state is deduplicated and only a changed state sends again', async () => {
  const h = harness();
  await h.controller.tick();
  assert.equal(h.messages.length, 1);

  h.advance(9 * MIN);
  await h.controller.tick();
  assert.equal(h.messages.length, 1, 'no repeat inside the 10-minute window');

  h.board.tasks[1] = { id: 'a-2', state: 'done', title: 'Fix logout', doneAt: '2026-12-05T11:58:30.000Z' };
  await h.controller.requestTick({ repo: REPO });
  assert.equal(h.messages.length, 2);
  assert.match(h.messages[1], /Trigger: all-done/);
  assert.match(h.messages[1], /done=2 failed=0 pending=0/);
});

test('an all-done event triggers immediately even before the first 5-second drain window', async () => {
  const h = harness({
    startedAt: T0,
    tasks: [{ id: 'a-1', state: 'done', title: 'Only task', doneAt: '2026-12-05T11:59:00.000Z' }],
  });
  await h.controller.tick();
  assert.equal(h.messages.length, 1);
  assert.match(h.messages[0], /Trigger: all-done/);
});

test('gate advance triggers immediately on the event tick while the queue is not drained', async () => {
  const h = harness({ gate: { phase: 'base', releaseReady: false } });
  h.board.tasks = [{ id: 'a-1', state: 'pending', title: 'Waiting on the gate' }];
  h.board.ready = [{ id: 'a-1' }];
  await h.controller.tick();
  assert.equal(h.messages.length, 0, 'no trigger at the base phase');

  h.setGate({ phase: 'group', releaseReady: false, reason: 'base done' });
  await h.controller.requestTick({ repo: REPO });
  assert.equal(h.messages.length, 1);
  assert.match(h.messages[0], /Trigger: gate-advanced/);
});

test('no-ready work while goals remain triggers after the idle window', async () => {
  const h = harness({ startedAt: T0 - 5_000 });
  h.board.tasks = [{ id: 'a-1', state: 'pending', title: 'Blocked task' }];
  h.board.ready = [];
  const controller = createCheckpointController({
    compact: false,
    supervisor: { status: () => ({ repos: [{ repo: REPO, gate: { phase: 'base', releaseReady: false } }] }) },
    loadBoard: async () => ({ tasks: h.board.tasks, ready: h.board.ready }),
    loadEvents: () => [],
    notifier: { deliver: (body) => { h.messages.push(body); return { delivered: true }; } },
    now: () => clockState.value,
    startedAt: T0 - 5_000,
  });
  const clockState = { value: T0 };
  await controller.tick();
  assert.equal(h.messages.length, 0);
  clockState.value += 10 * MIN;
  await controller.tick();
  assert.equal(h.messages.length, 1);
  assert.match(h.messages[0], /Trigger: no-ready/);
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

test('consecutive ticks reuse the board cache; expiry or an event forces a re-read', async () => {
  const h = harness();
  await h.controller.tick();
  assert.equal(h.loadCalls.length, 1);
  await h.controller.tick();
  assert.equal(h.loadCalls.length, 1, 'cached inside the 2-second window');
  h.advance(2_500);
  await h.controller.tick();
  assert.equal(h.loadCalls.length, 2, 'expired cache re-reads');
  h.board.tasks[1] = { id: 'a-2', state: 'done', title: 'Fix logout', doneAt: '2026-12-05T11:58:30.000Z' };
  await h.controller.requestTick({ repo: REPO });
  assert.equal(h.loadCalls.length, 3, 'event tick invalidates the cache');
  assert.equal(h.messages.length, 2);
});

test('a board read failure backs off for 15 seconds', async () => {
  let clock = T0;
  let calls = 0;
  const controller = createCheckpointController({
    compact: false,
    supervisor: { status: () => ({ repos: [{ repo: REPO, gate: { phase: 'base', releaseReady: false } }] }) },
    loadBoard: async () => {
      calls += 1;
      throw new Error('hive-tasks list failed');
    },
    loadEvents: () => [],
    notifier: { deliver: () => ({ delivered: true }) },
    now: () => clock,
    startedAt: T0 - 5_000,
    errorBackoffMs: 15_000,
  });
  await controller.tick();
  assert.equal(calls, 1);
  await controller.tick();
  assert.equal(calls, 1, 'backoff prevents hammering');
  clock += 15_000;
  await controller.tick();
  assert.equal(calls, 2, 'retry after the backoff');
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
test('a paused repository emits no checkpoint', async () => {
  const messages = [];
  const controller = createCheckpointController({
    compact: false,
    supervisor: { status: () => ({ repos: [{ repo: REPO, paused: true, pausedBy: 'manual', gate: { phase: 'base', releaseReady: false } }] }) },
    loadBoard: async () => ({ tasks: [{ id: 'a-1', state: 'done', title: 'A done' }], ready: [] }),
    loadEvents: () => [],
    notifier: { deliver: (body) => { messages.push(body); return { delivered: true }; } },
    now: () => T0,
    startedAt: T0 - 5_000,
  });
  await controller.tick();
  assert.equal(messages.length, 0);
  assert.equal(controller.pendingCount(), 0);
});

test('compact checkpoint delivery is a <=100-character status trigger', async () => {
  const h = harness({ compact: true });
  h.advance(5_000);
  await h.controller.tick();
  assert.equal(h.messages.length, 1);
  assert.ok(h.messages[0].length <= 100, 'checkpoint is ' + h.messages[0].length + ' chars');
  assert.match(h.messages[0], /hive_supervisor_status/);
  assert.doesNotMatch(h.messages[0], /Tasks: done=/);
});

test('checkpoint state is persisted so a restart does not re-send the same checkpoint', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-checkpoint-state-'));
  const messages = [];
  let clock = Date.parse('2026-12-06T00:00:00.000Z');
  const make = () => createCheckpointController({
    compact: true,
    supervisor: { status: () => ({ repos: [{ repo, gate: { phase: 'group', releaseReady: false } }] }) },
    loadBoard: async () => ({ tasks: [{ id: 'a-1', state: 'done', title: 'A', doneAt: new Date(clock - 60_000).toISOString() }], ready: [] }),
    loadEvents: () => [],
    notifier: { deliver: (body) => { messages.push(body); return { delivered: true, via: 'followup' }; } },
    now: () => clock,
    startedAt: clock,
  });
  try {
    const first = make();
    clock += 6_000;
    await first.tick();
    assert.equal(messages.length, 1);
    assert.ok(fs.existsSync(path.join(repo, '.hive', 'checkpoint-state.json')), 'checkpoint state is written in the repository');

    const restarted = make();
    await restarted.tick();
    assert.equal(messages.length, 1, 'same signature after restart is not delivered again');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('checkpoint instruction asks for a product-level review even without ready tasks', () => {
  assert.match(CHECKPOINT_INSTRUCTION, /目标是否达成/);
  assert.match(CHECKPOINT_INSTRUCTION, /真正可用/);
  assert.match(CHECKPOINT_INSTRUCTION, /功能冲突/);
  assert.match(CHECKPOINT_INSTRUCTION, /过度设计/);
  assert.match(CHECKPOINT_INSTRUCTION, /架构是否一致/);
  assert.match(CHECKPOINT_INSTRUCTION, /必要任务/);
  assert.match(CHECKPOINT_INSTRUCTION, /没有 ready 任务/);
  assert.match(CHECKPOINT_INSTRUCTION, /下一批可执行的改进任务/);
});

test('an all-done board sends one checkpoint, then goes dormant until a new task appears', async () => {
  const h = harness({
    tasks: [
      { id: 'd-1', state: 'done', title: 'one', doneAt: '2026-12-05T11:58:00.000Z' },
      { id: 'd-2', state: 'done', title: 'two', doneAt: '2026-12-05T11:59:00.000Z' },
    ],
    gate: { phase: 'released', releaseReady: true },
  });
  await h.controller.tick();
  assert.equal(h.messages.length, 1, 'the all-done checkpoint is delivered once');
  assert.equal(h.controller.isDormant(REPO), true);
  assert.match(h.messages[0], /Trigger: all-done/);

  h.advance(60 * MIN);
  await h.controller.tick();
  assert.equal(h.messages.length, 1, 'dormant: no repeat messages after all tasks are done');

  h.board.tasks.push({ id: 'd-3', state: 'pending', title: 'new goal', updatedAt: '2026-12-05T13:01:00.000Z' });
  await h.controller.tick();
  assert.equal(h.controller.isDormant(REPO), false, 'a new task wakes the supervisor');
  assert.equal(h.messages.length, 1, 'a pending new task does not trigger an all-done message');

  h.board.tasks[2] = { id: 'd-3', state: 'done', title: 'new goal', doneAt: '2026-12-05T13:05:00.000Z' };
  await h.controller.tick();
  assert.equal(h.messages.length, 2, 'all-done fires again only for the new completion');
  assert.equal(h.controller.isDormant(REPO), true);
});
