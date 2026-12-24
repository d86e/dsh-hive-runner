import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createAnomalyFeed, renderDigest } from '../lib/anomalies.js';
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
  const patrol = createPatrol({ supervisor, feed, notifier, now: () => now, compact: false });
  const result = await patrol.patrol();
  assert.equal(result.delivered, true);
  assert.equal(result.count, 2);
  assert.equal(notifier.digests.length, 1);
  assert.match(notifier.digests[0], /auto-paused/);
  assert.doesNotMatch(notifier.digests[0], /heartbeat-warn/);
  assert.match(notifier.digests[0], /card-timeout task=a-2 role=tester/);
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
function digestEntry(id, overrides = {}) {
  return {
    id,
    kind: 'card-failed',
    severity: 'warn',
    repo: '/repos/alpha',
    cardId: id,
    role: 'coder',
    summary: 'card failed',
    detail: 'failed ' + id,
    count: 1,
    at: 0,
    lastAt: 0,
    deliveredAt: null,
    ...overrides,
  };
}

test('the same anomaly-id set is never delivered twice and is acked', () => {
  let clock = 0;
  const feed = createAnomalyFeed({ now: () => clock, coalesceMs: 0 });
  const notifier = fakeNotifier();
  const patrol = createPatrol({ feed, notifier, now: () => clock });
  feed.push({ kind: 'card-failed', repo: '/repos/alpha', cardId: 'a-1', detail: 'boom' });
  feed.push({ kind: 'card-timeout', repo: '/repos/alpha', cardId: 'a-2', detail: 'late' });
  const first = patrol.flushPending();
  assert.equal(first.delivered, true);
  assert.equal(notifier.digests.length, 1);
  assert.equal(feed.pendingCount(), 0);

  clock += 1;
  feed.push({ kind: 'card-failed', repo: '/repos/alpha', cardId: 'a-1', detail: 'boom' });
  feed.push({ kind: 'card-timeout', repo: '/repos/alpha', cardId: 'a-2', detail: 'late' });
  const second = patrol.flushPending();
  assert.equal(second.delivered, false);
  assert.equal(second.deduped, 2);
  assert.equal(notifier.digests.length, 1, 'same set is not re-sent');
  assert.equal(feed.pendingCount(), 0, 'duplicate entries are acknowledged');
});

test('a changed set is rate-limited to one digest per window and flushed after it', () => {
  let clock = 0;
  const feed = createAnomalyFeed({ now: () => clock, coalesceMs: 0 });
  const notifier = fakeNotifier();
  const patrol = createPatrol({ feed, notifier, now: () => clock, digestRateLimitMs: 10 * 60_000, compact: false });
  feed.push({ kind: 'card-failed', repo: '/repos/alpha', cardId: 'a-1', detail: 'boom' });
  assert.equal(patrol.flushPending().delivered, true);
  feed.push({ kind: 'card-timeout', repo: '/repos/alpha', cardId: 'a-2', detail: 'late' });
  const throttled = patrol.flushPending();
  assert.equal(throttled.delivered, false);
  assert.equal(throttled.reason, 'rate-limited');
  assert.equal(feed.pendingCount(), 1, 'the new item waits instead of flooding');
  clock += 10 * 60_000;
  const delivered = patrol.flushPending();
  assert.equal(delivered.delivered, true);
  assert.equal(notifier.digests.length, 2);
  assert.match(notifier.digests[1], /card-timeout/);
});

test('arch-review-missing folds into one line with at most three examples', () => {
  const entries = Array.from({ length: 12 }, (_, index) => digestEntry('review-' + String(index), {
    kind: 'arch-review-missing',
    cardId: 'card-' + String(index),
    summary: 'done card has no arch_review event',
    detail: 'card card-' + String(index) + ' is done but was never reviewed',
  }));
  const digest = renderDigest(entries, { max: 10 });
  assert.equal((digest.match(/- arch-review-missing/g) ?? []).length, 1, 'one folded line');
  assert.match(digest, /arch-review-missing ×12: 12 done task\(s\) without arch_review/);
  assert.match(digest, /card-0, card-1, card-2/);
  assert.doesNotMatch(digest, /card-3/);
});

test('persisted delivery signatures prevent a restart from re-sending the digest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-patrol-state-'));
  const statePath = path.join(dir, 'state.json');
  try {
    const feed = createAnomalyFeed({ now: () => 0 });
    const firstNotifier = fakeNotifier();
    const firstPatrol = createPatrol({ feed, notifier: firstNotifier, now: () => 0, statePath });
    feed.push({ kind: 'arch-review-missing', repo: '/repos/alpha', cardId: 'a-1', detail: 'unreviewed a-1' });
    assert.equal(firstPatrol.flushPending().delivered, true);
    assert.equal(fs.existsSync(statePath), true);

    const restartedFeed = createAnomalyFeed({ now: () => 0 });
    const restartedNotifier = fakeNotifier();
    const restartedPatrol = createPatrol({ feed: restartedFeed, notifier: restartedNotifier, now: () => 0, statePath });
    restartedFeed.push({ kind: 'arch-review-missing', repo: '/repos/alpha', cardId: 'a-1', detail: 'unreviewed a-1' });
    const result = restartedPatrol.flushPending();
    assert.equal(result.delivered, false);
    assert.equal(restartedNotifier.digests.length, 0, 'no re-delivery after restart');
    assert.equal(restartedFeed.pendingCount(), 0, 'the unchanged item is acknowledged');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('the pending backlog is capped and the digest summarizes overflow', () => {
  const feed = createAnomalyFeed({ max: 50, now: () => 0, coalesceMs: 0 });
  for (let index = 0; index < 60; index += 1) {
    feed.push({ kind: 'card-failed', repo: '/repos/alpha', cardId: 'card-' + String(index), detail: 'failed' });
  }
  assert.equal(feed.pending().length, 50, 'pending entries stay capped');
  const digest = renderDigest(feed.pending(), { max: 10 });
  assert.match(digest, /more \(hive_anomalies lists all\)/);
  assert.ok(digest.split('\n').length < 25, 'the digest stays bounded');
});

test('default digest delivery is a <=100-character trigger pointing at hive_anomalies', () => {
  const feed = createAnomalyFeed({ now: () => 0, coalesceMs: 0 });
  const notifier = fakeNotifier();
  const patrol = createPatrol({ feed, notifier, now: () => 0 });
  feed.push({ kind: 'card-failed', repo: '/repos/alpha', cardId: 'a-1', detail: 'very long detail '.repeat(50) });
  const result = patrol.flushPending();
  assert.equal(result.delivered, true);
  assert.equal(notifier.digests.length, 1);
  assert.ok(notifier.digests[0].length <= 100, 'digest is ' + notifier.digests[0].length + ' chars');
  assert.match(notifier.digests[0], /hive_anomalies/);
  assert.match(notifier.digests[0], /\/repos\/alpha/);
  assert.equal(result.chars <= 100, true);
  assert.equal(result.digestItems, 1);
});

test('the patrol suggests restoring runtime only after 10 minutes of pending work', async () => {
  const now = Date.parse('2026-01-01T00:20:00.000Z');
  const oldSince = new Date(now - 11 * 60_000).toISOString();
  const feed = createAnomalyFeed({ now: () => now });
  const notifier = fakeNotifier();
  const status = {
    repos: [{
      repo: '/repo',
      paused: false,
      consecutiveFailures: 0,
      environmentError: null,
      readyCount: 3,
      backlog: { queued: 2, inFlight: 0, completed: 0 },
      queue: [],
      limits: {
        cap: { coder: 5 },
        runtime: { coder: 2 },
        effective: { coder: 2 },
        difference: { coder: 3 },
        runtimeSince: { coder: oldSince },
      },
    }],
  };
  const patrol = createPatrol({ supervisor: fakeSupervisor(status), feed, notifier, now: () => now, compact: false });
  await patrol.patrol();
  assert.equal(notifier.digests.length, 1);
  assert.match(notifier.digests[0], /runtime-underutilized/);
  assert.match(notifier.digests[0], /action=concurrency/);
  assert.match(notifier.digests[0], /Patrol does not change runtime/);
  await patrol.patrol();
  assert.equal(notifier.digests.length, 1, 'the same hint is not repeated');
});
test('cross-repo anomalies never enter another queen digest', async () => {
  const feed = createAnomalyFeed({ now: () => 1000 });
  feed.push({ kind: 'worker-aborted', repo: '/repos/panel', cardId: 'restart-service-dev-740e' });
  feed.push({ kind: 'card-failed', repo: '/repos/zt', cardId: 'zt-1' });
  const notifier = fakeNotifier();
  const supervisor = fakeSupervisor({ repos: [] });
  const patrol = createPatrol({
    supervisor,
    feed,
    notifier,
    queenRepoFor: (repo) => (repo === '/repos/panel' ? '/repos/zt' : '/repos/zt'),
    compact: false,
    now: () => 1000,
  });
  const result = await patrol.flushPending();
  assert.equal(result.delivered, true);
  assert.equal(notifier.digests.length, 1);
  assert.match(notifier.digests[0], /zt-1/);
  assert.equal(notifier.digests[0].includes('panel'), false);
  assert.equal(notifier.digests[0].includes('restart-service-dev-740e'), false);
  assert.equal(feed.pending('/repos/panel').length, 1, 'foreign anomaly stays pending for its own queen');
  assert.equal(feed.pending('/repos/zt').length, 0);
});

test('same-repo anomalies are delivered normally', async () => {
  const feed = createAnomalyFeed({ now: () => 1000 });
  feed.push({ kind: 'card-failed', repo: '/repos/zt', cardId: 'zt-2' });
  const notifier = fakeNotifier();
  const patrol = createPatrol({
    supervisor: fakeSupervisor({ repos: [] }),
    feed,
    notifier,
    queenRepoFor: () => '/repos/zt',
    compact: false,
    now: () => 1000,
  });
  await patrol.flushPending();
  assert.equal(notifier.digests.length, 1);
  assert.match(notifier.digests[0], /zt-2/);
  assert.equal(feed.pendingCount(), 0);
});

test('a dormant repository sends no digest and its pending anomalies are swallowed', async () => {
  const feed = createAnomalyFeed({ now: () => 0 });
  feed.push({ kind: 'arch-review-missing', repo: '/repo', cardId: 'done-1', summary: 'missing review', detail: 'never reviewed' });
  const notifier = fakeNotifier();
  const supervisor = fakeSupervisor({ repos: [{ repo: '/repo', environmentError: 'boom', workers: [] }] });
  const patrol = createPatrol({ supervisor, feed, notifier, isDormant: (repo) => repo === '/repo' });
  const result = await patrol.patrol();
  assert.equal(notifier.digests.length, 0, 'a dormant repo never wakes the queen');
  assert.equal(feed.pending().length, 0, 'dormant anomalies are marked delivered without a digest');
  assert.equal(result.delivered, false);
});

test('heartbeat hints and boundary overreach never wake the queen', async () => {
  const feed = createAnomalyFeed({ now: () => 0 });
  feed.push({ kind: 'heartbeat-warn', repo: '/repo', cardId: 'a-1' });
  feed.push({ kind: 'queen-boundary-violation', repo: '/repo', cardId: null, summary: 'blocked bash', detail: 'queen called bash' });
  const notifier = fakeNotifier();
  const patrol = createPatrol({ supervisor: fakeSupervisor({ repos: [] }), feed, notifier });
  await patrol.patrol();
  assert.equal(notifier.digests.length, 0);
  assert.equal(feed.pending().length, 0);
});
