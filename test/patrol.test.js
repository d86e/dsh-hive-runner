import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createAnomalyFeed } from '../lib/anomalies.js';
import { createPatrol } from '../lib/patrol.js';

function fakeSupervisor(status) {
  return { status: () => status };
}

function fakeNotifier(results = []) {
  const digests = [];
  return {
    digests,
    deliver(body) {
      digests.push(body);
      return results.shift() ?? { delivered: true, via: 'followup' };
    },
  };
}

test('a patrol with nothing pending stays quiet and delivers nothing', async () => {
  const feed = createAnomalyFeed({ now: () => 0 });
  const notifier = fakeNotifier();
  const patrol = createPatrol({ supervisor: fakeSupervisor({ repos: [] }), feed, notifier });
  const result = await patrol.patrol();
  assert.equal(result.delivered, false);
  assert.equal(result.reason, 'nothing-pending');
  assert.equal(notifier.digests.length, 0);
});

test('the patrol turns auto-paused repositories, stalled heartbeats and overdue workers into one digest', async () => {
  const now = Date.parse('2026-01-01T00:00:00.000Z');
  const feed = createAnomalyFeed({ now: () => now });
  const notifier = fakeNotifier();
  const supervisor = fakeSupervisor({
    repos: [
      {
        repo: '/repo',
        paused: true,
        pausedBy: 'auto',
        pausedReason: 'auto-paused after 3 consecutive round failures: boom',
        environmentError: null,
        workers: [
          { cardId: 'a-1', role: 'coder', heartbeat: 'warn', lastOutputAt: '2025-12-31T23:50:00.000Z', timeoutAt: '2026-01-01T01:00:00.000Z' },
          { cardId: 'a-2', role: 'tester', heartbeat: 'ok', timeoutAt: '2025-12-31T23:59:00.000Z' },
        ],
      },
    ],
  });
  const patrol = createPatrol({ supervisor, feed, notifier, now: () => now });
  const result = await patrol.patrol();
  assert.equal(result.delivered, true);
  assert.equal(result.count, 3);
  assert.equal(notifier.digests.length, 1);
  assert.match(notifier.digests[0], /auto-paused/);
  assert.match(notifier.digests[0], /heartbeat-warn card=a-1 role=coder/);
  assert.match(notifier.digests[0], /card-timeout card=a-2 role=tester/);
  assert.equal(feed.pendingCount(), 0, 'delivered entries leave the pending list');
});

test('delivery failure keeps the entries pending for the next patrol', () => {
  const feed = createAnomalyFeed({ now: () => 0 });
  feed.push({ kind: 'card-failed', repo: '/r', cardId: 'a-1' });
  const notifier = fakeNotifier([{ delivered: false, reason: 'no-live-queen-session' }]);
  const patrol = createPatrol({ supervisor: fakeSupervisor({ repos: [] }), feed, notifier });
  const first = patrol.flushPending();
  assert.equal(first.delivered, false);
  assert.equal(first.reason, 'no-live-queen-session');
  assert.equal(feed.pendingCount(), 1);
  notifier.deliver = (body) => {
    notifier.digests.push(body);
    return { delivered: true, via: 'followup' };
  };
  const second = patrol.flushPending();
  assert.equal(second.delivered, true);
  assert.equal(feed.pendingCount(), 0);
});

test('without a notifier the digest stays pending (pending-list fallback)', () => {
  const feed = createAnomalyFeed({ now: () => 0 });
  feed.push({ kind: 'round-failed', repo: '/r' });
  const patrol = createPatrol({ supervisor: fakeSupervisor({ repos: [] }), feed });
  assert.equal(patrol.flushPending().reason, 'no-notifier');
  assert.equal(feed.pendingCount(), 1);
});

test('the debounced flush runs once and can be disabled with debounceMs=0', () => {
  const feed = createAnomalyFeed({ now: () => 0 });
  const delivered = [];
  const notifier = { deliver: (body) => { delivered.push(body); return { delivered: true }; } };
  const timers = [];
  const patrol = createPatrol({
    supervisor: fakeSupervisor({ repos: [] }),
    feed,
    notifier,
    debounceMs: 10,
    setTimer: (fn) => { timers.push(fn); return { unref() {} }; },
    clearTimer: () => {},
  });
  feed.push({ kind: 'card-failed', repo: '/r', cardId: 'a-1' });
  patrol.scheduleFlush();
  patrol.scheduleFlush();
  assert.equal(timers.length, 1, 'a second event while a flush is armed does not arm another');
  timers[0]();
  assert.equal(delivered.length, 1);
  assert.equal(feed.pendingCount(), 0);

  const immediateFeed = createAnomalyFeed({ now: () => 0 });
  immediateFeed.push({ kind: 'card-failed', repo: '/r', cardId: 'a-2' });
  const immediate = createPatrol({ supervisor: fakeSupervisor({ repos: [] }), feed: immediateFeed, notifier, debounceMs: 0 });
  assert.equal(immediate.scheduleFlush().delivered, true);
});

test('start arms one interval and stop clears it', () => {
  const feed = createAnomalyFeed({ now: () => 0 });
  const cleared = [];
  const patrol = createPatrol({
    supervisor: fakeSupervisor({ repos: [] }),
    feed,
    intervalMs: 1_000,
    setIntervalFn: (fn) => ({ fn, unref() {} }),
    clearIntervalFn: (timer) => cleared.push(timer),
  });
  assert.equal(patrol.isRunning(), false);
  patrol.start();
  assert.equal(patrol.isRunning(), true);
  patrol.start();
  patrol.stop();
  assert.equal(patrol.isRunning(), false);
  assert.equal(cleared.length, 1);
});

test('a supervisor whose status throws never breaks the patrol', async () => {
  const feed = createAnomalyFeed({ now: () => 0 });
  const patrol = createPatrol({ supervisor: { status: () => { throw new Error('boom'); } }, feed });
  await assert.doesNotReject(() => patrol.patrol());
});
test('a paused repository keeps its anomaly digest pending', () => {
  const pending = [{ id: 'a-1', kind: 'card-failed', repo: '/repos/alpha', summary: 'A failed' }];
  const feed = { push() {}, pending: () => pending, markDelivered(ids) { for (const id of ids) { const i = pending.findIndex((e) => e.id === id); if (i >= 0) pending.splice(i, 1); } } };
  const delivered = [];
  const patrol = createPatrol({
    supervisor: { status: () => ({ repos: [{ repo: '/repos/alpha', paused: true, pausedBy: 'manual' }] }) },
    feed,
    notifier: { deliver(body, repo) { delivered.push({ body, repo }); return { delivered: true }; } },
  });
  const result = patrol.flushPending();
  assert.equal(delivered.length, 0);
  assert.equal(result.delivered, false);
  assert.equal(pending.length, 1);
});
