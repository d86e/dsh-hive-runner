import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drainQueue, isCapacityError } from '../lib/queue.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function capacityError(item) {
  const error = new Error('subagent limit reached (active child limit: 2)');
  error.code = 'ACTIVATION_LIMIT_REACHED';
  error.item = { ...item, claimed: true };
  return error;
}

function items(count, role = 'coder') {
  return Array.from({ length: count }, (_, index) => ({
    role,
    card: { id: role + '-' + (index + 1) },
    claimed: false,
  }));
}

/** Per-item gates so a test can observe "completion frees the slot immediately". */
function gatedWorker() {
  const pending = new Map();
  const started = [];
  const live = new Set();
  return {
    started,
    pending,
    start(item) {
      started.push(item.card.id);
      live.add(item.card.id);
      return new Promise((resolve) => pending.set(item.card.id, () => {
        live.delete(item.card.id);
        resolve({ id: item.card.id, state: 'done' });
      }));
    },
    release(id) {
      const resolve = pending.get(id);
      if (resolve === undefined) throw new Error('not started: ' + id);
      pending.delete(id);
      resolve();
    },
    liveCount: () => live.size,
  };
}

test('five live workers per role by default; queued cards do not take a slot', async () => {
  const queue = items(8);
  const worker = gatedWorker();
  let state;
  const running = drainQueue({
    queue,
    runCard: (item) => worker.start(item),
    onState: (value) => { state = value; },
  });
  await sleep(5);

  assert.deepEqual(worker.started.sort(), ['coder-1', 'coder-2', 'coder-3', 'coder-4', 'coder-5']);
  assert.equal(state.roles.coder.limit, 5);
  assert.equal(state.roles.coder.live, 5);
  assert.equal(state.roles.coder.queued, 3);
  assert.equal(state.live, 5);
  assert.equal(state.queued, 3);

  // Finishing one card immediately starts the next; live stays at the limit.
  worker.release('coder-1');
  await sleep(1);
  assert.equal(worker.liveCount(), 5);
  assert.equal(worker.started.length, 6);
  assert.ok(worker.started.includes('coder-6'));
  await sleep(1);
  assert.equal(state.roles.coder.live, 5);
  assert.equal(state.roles.coder.queued, 2);

  for (const id of [...worker.pending.keys()]) worker.release(id);
  // Release any late-started cards until the drain settles.
  const releaseLoop = setInterval(() => {
    for (const id of [...worker.pending.keys()]) worker.release(id);
  }, 1);
  const outcome = await running;
  clearInterval(releaseLoop);

  assert.equal(outcome.results.length, 8);
  assert.equal(outcome.state.completed, 8);
  assert.equal(outcome.state.queued, 0);
  assert.equal(outcome.queue.length, 0);
});

test('limit 2 starts two, completion refills immediately, queued is not live', async () => {
  const queue = items(3);
  const worker = gatedWorker();
  let state;
  const running = drainQueue({
    queue,
    limitFor: () => 2,
    runCard: (item) => worker.start(item),
    onState: (value) => { state = value; },
  });
  await sleep(5);

  assert.equal(worker.started.length, 2);
  assert.equal(state.roles.coder.limit, 2);
  assert.equal(state.roles.coder.live, 2);
  assert.equal(state.roles.coder.queued, 1);

  worker.release('coder-1');
  await sleep(1);
  assert.equal(worker.started.length, 3);
  assert.ok(worker.started.includes('coder-3'));
  assert.equal(state.roles.coder.live, 2, 'a finished card frees its slot for the next one');
  assert.equal(state.roles.coder.queued, 0);

  worker.release('coder-2');
  worker.release('coder-3');
  const outcome = await running;
  assert.equal(outcome.results.length, 3);
  assert.equal(outcome.state.completed, 3);
});

test('limit 0 pauses the role and no card is dispatched', async () => {
  const queue = items(4);
  let calls = 0;
  let state;
  const outcome = await drainQueue({
    queue,
    limitFor: (role) => (role === 'coder' ? 0 : 5),
    onState: (value) => { state = value; },
    runCard: async (item) => {
      calls += 1;
      return { id: item.card.id, state: 'done' };
    },
  });
  assert.equal(calls, 0);
  assert.equal(outcome.queue.length, 0);
  assert.equal(outcome.state.roles.coder.limit, 0);
  assert.equal(outcome.state.roles.coder.live, 0);
  assert.equal(outcome.state.roles.coder.queued, 0);
  assert.equal(state.roles.coder.limit, 0);
});

test('unlisted roles use the fallback default (5) and are capped by it', async () => {
  const queue = items(7, 'reviewer');
  const worker = gatedWorker();
  let state;
  const running = drainQueue({
    queue,
    roleNames: ['coder', 'tester'],
    limitFor: (role) => (role === 'coder' || role === 'tester' ? 2 : 5),
    onState: (value) => { state = value; },
    runCard: (item) => worker.start(item),
  });
  await sleep(5);
  assert.equal(worker.started.length, 5);
  assert.equal(state.roles.reviewer.limit, 5);
  assert.equal(state.roles.reviewer.live, 5);
  assert.equal(state.roles.reviewer.queued, 2);

  const releaseLoop = setInterval(() => {
    for (const id of [...worker.pending.keys()]) worker.release(id);
  }, 1);
  const outcome = await running;
  clearInterval(releaseLoop);
  assert.equal(outcome.results.length, 7);
});

test('DSH capacity rejections are queued and retried without dropping cards', async () => {
  const queue = items(7);
  const capacity = 2;
  let live = 0;
  let maxLive = 0;
  const completed = [];
  let state;
  const outcome = await drainQueue({
    queue,
    limitFor: () => 2,
    capacityRetryMs: 1,
    sleep: () => sleep(1),
    onState: (value) => { state = value; },
    runCard: (item) => {
      if (live >= capacity) return Promise.reject(capacityError(item));
      live += 1;
      maxLive = Math.max(maxLive, live);
      return sleep(2).then(() => {
        live -= 1;
        completed.push(item.card.id);
        return { id: item.card.id, state: 'done' };
      });
    },
  });

  assert.ok(outcome.results.length >= 7);
  assert.equal(new Set(completed).size, 7);
  assert.equal(outcome.queue.length, 0);
  assert.equal(outcome.state.queued, 0);
  assert.equal(outcome.state.completed, 7);
  assert.ok(maxLive <= 2);
  assert.ok(state.roles.coder.limit === 2);
});

test('a non-capacity error stops the drain and keeps undispatched work queued', async () => {
  const queue = items(4);
  const outcome = await drainQueue({
    queue,
    limitFor: () => 1,
    runCard: async (item) => {
      if (item.card.id === 'coder-1') throw new Error('git exploded');
      return { id: item.card.id, state: 'done' };
    },
  });
  assert.match(String(outcome.error?.message), /git exploded/);
  assert.equal(outcome.queue.length, 3);
  assert.equal(outcome.results.length, 0);
});

test('isCapacityError recognises the DSH activation-limit rejection', () => {
  assert.equal(isCapacityError(capacityError({})), true);
  assert.equal(isCapacityError(new Error('subagent limit reached')), true);
  assert.equal(isCapacityError(new Error('boom')), false);
  assert.equal(isCapacityError(null), false);
});
