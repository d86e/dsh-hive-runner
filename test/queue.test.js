import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drainQueue, isCapacityError } from '../lib/queue.js';

function capacityError(item) {
  const error = new Error('subagent limit reached (active child limit: 2)');
  error.code = 'ACTIVATION_LIMIT_REACHED';
  error.item = { ...item, claimed: true };
  return error;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function items(count, role = 'coder') {
  return Array.from({ length: count }, (_, index) => ({
    role,
    card: { id: 'c' + (index + 1) },
    claimed: false,
  }));
}

test('default policy dispatches every queued card at once (one worker per task)', async () => {
  const queue = items(6);
  let active = 0;
  let maxActive = 0;
  const seen = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });

  const running = drainQueue({
    queue,
    runCard: async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      seen.push(item.card.id);
      await gate;
      active -= 1;
      return { id: item.card.id, state: 'done' };
    },
  });
  await sleep(5);
  assert.equal(queue.length, 0);
  assert.equal(seen.length, 6);
  assert.equal(maxActive, 6);

  release();
  const outcome = await running;
  assert.equal(outcome.results.length, 6);
  assert.equal(outcome.backlog.completed, 6);
  assert.equal(outcome.backlog.queued, 0);
  assert.equal(outcome.backlog.inFlight, 0);
  assert.equal(outcome.queue.length, 0);
  assert.equal(outcome.error, undefined);
});

test('DSH capacity rejections are queued and retried until every card completes', async () => {
  const queue = items(7);
  const capacity = 2;
  let active = 0;
  let maxActive = 0;
  const completions = [];
  const queuedSnapshots = [];

  const outcome = await drainQueue({
    queue,
    capacityRetryMs: 1,
    sleep: () => sleep(1),
    onBacklog: (backlog) => {
      if (backlog.queued > 0) queuedSnapshots.push(backlog.queued);
    },
    runCard: (item) => {
      if (active >= capacity) return Promise.reject(capacityError(item));
      active += 1;
      maxActive = Math.max(maxActive, active);
      return sleep(2).then(() => {
        active -= 1;
        completions.push(item.card.id);
        return { id: item.card.id, state: 'done' };
      });
    },
  });

  assert.ok(outcome.results.length >= 7);
  // Every card ran exactly once and no card is lost from the queue.
  const ids = new Set(completions);
  assert.equal(ids.size, 7);
  assert.equal(outcome.queue.length, 0);
  assert.equal(outcome.backlog.queued, 0);
  assert.equal(outcome.backlog.completed, 7);
  assert.equal(maxActive, capacity);
  assert.ok(queuedSnapshots.some((queued) => queued > 0), 'a queued backlog was observed');
  assert.ok(outcome.results.every((result) => result.state === 'done'));
});

test('role caps limit concurrent workers without dropping cards', async () => {
  const queue = [...items(5, 'coder'), ...items(3, 'tester')];
  const caps = { coder: 2, tester: 1 };
  const active = { coder: 0, tester: 0 };
  const maxActive = { coder: 0, tester: 0 };
  const completed = [];

  const outcome = await drainQueue({
    queue,
    roleCap: (role) => caps[role] ?? Infinity,
    runCard: async (item) => {
      const role = item.role;
      active[role] += 1;
      maxActive[role] = Math.max(maxActive[role], active[role]);
      await sleep(2);
      active[role] -= 1;
      completed.push(item.card.id);
      return { id: item.card.id, state: 'done' };
    },
  });

  assert.equal(completed.length, 8);
  assert.equal(outcome.results.length, 8);
  assert.equal(outcome.backlog.completed, 8);
  assert.ok(maxActive.coder <= 2);
  assert.ok(maxActive.tester <= 1);
});

test('a non-capacity error stops the drain and keeps undispatched work queued', async () => {
  const queue = items(4);
  const outcome = await drainQueue({
    queue,
    roleCap: () => 1,
    runCard: async (item) => {
      if (item.card.id === 'c1') throw new Error('git exploded');
      return { id: item.card.id, state: 'done' };
    },
  });
  assert.match(String(outcome.error?.message), /git exploded/);
  // c2..c4 were not dispatched because the only role slot stopped at c1.
  assert.equal(outcome.queue.length, 3);
  assert.equal(outcome.results.length, 0);
});

test('isCapacityError recognises the DSH activation-limit rejection', () => {
  assert.equal(isCapacityError(capacityError({})), true);
  const tagged = new Error('subagent limit reached');
  assert.equal(isCapacityError(tagged), true);
  assert.equal(isCapacityError(new Error('boom')), false);
  assert.equal(isCapacityError(null), false);
});
