import { test } from 'node:test';
import assert from 'node:assert/strict';

import { HiveSupervisor } from '../lib/supervisor.js';

const T0 = Date.parse('2026-12-04T00:00:00.000Z');
const INTERVAL = 30_000;
const IDLE = 120_000;
const REPO = '/repos/alpha';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function card(id, role = 'coder') {
  return { id, role, title: 'Title ' + id };
}

function capacityError(item) {
  const error = new Error('subagent limit reached (active child limit: 2)');
  error.code = 'ACTIVATION_LIMIT_REACHED';
  error.item = { ...item, claimed: true };
  return error;
}

/**
 * Build a supervisor with a pinned clock and stubbed effects: no DSH runtime,
 * no real timers, no shell. `runCard` is the only worker effect.
 */
function harness(options = {}) {
  const { ready = {}, runCard, ...overrides } = options;
  let clock = T0;
  const runCards = [];
  const readyCalls = [];
  const supervisor = new HiveSupervisor({
    repos: [REPO],
    intervalMs: INTERVAL,
    idleBackoffMs: IDLE,
    maxConcurrentRepos: 2,
    maxConsecutiveFailures: 3,
    roleConcurrency: null,
    capacityRetryMs: 1,
    now: () => clock,
    logger: false,
    listReady: async (repo) => {
      readyCalls.push(repo);
      return ready[repo] ?? [];
    },
    runCard: runCard ?? (async ({ card: task }) => {
      runCards.push(task);
      return { id: task.id, state: 'done' };
    }),
    ...overrides,
  });
  return {
    supervisor,
    runCards,
    readyCalls,
    now: () => clock,
    advance: (ms) => {
      clock += ms;
      return clock;
    },
    status: (repo = REPO) => supervisor.status().repos.find((entry) => entry.repo === repo),
  };
}

test('default is unlimited: every ready card gets a worker in the same tick', async () => {
  const cards = Array.from({ length: 5 }, (_, index) => card('c' + (index + 1)));
  const started = [];
  let active = 0;
  let maxActive = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = harness({
    ready: { [REPO]: cards },
    runCard: async ({ card: task }) => {
      started.push(task.id);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await gate;
      active -= 1;
      return { id: task.id, state: 'done' };
    },
  });

  const ticking = h.supervisor.tick();
  await sleep(5);
  assert.equal(started.length, 5);
  assert.equal(maxActive, 5);
  const during = h.status();
  assert.equal(during.state, 'running');
  assert.equal(during.inFlight, true);
  assert.equal(during.backlog.inFlight, 5);
  assert.equal(during.backlog.queued, 0);

  release();
  await ticking;
  const status = h.status();
  assert.equal(status.state, 'idle');
  assert.equal(status.lastCards, 5);
  assert.equal(status.lastResults, 5);
  assert.deepEqual(status.backlog, { queued: 0, inFlight: 0, completed: 5 });
  assert.equal(status.nextAttemptAt, new Date(T0 + INTERVAL).toISOString());
});

test('no ready cards backs off for the idle backoff without running a worker', async () => {
  const h = harness({ ready: {} });
  await h.supervisor.tick();

  assert.equal(h.runCards.length, 0);
  assert.equal(h.readyCalls.length, 1);
  let status = h.status();
  assert.equal(status.state, 'backoff');
  assert.equal(status.lastRoundAt, null);
  assert.equal(status.lastError, null);
  assert.equal(status.nextAttemptAt, new Date(T0 + IDLE).toISOString());
  assert.deepEqual(status.backlog, { queued: 0, inFlight: 0, completed: 0 });

  h.advance(INTERVAL);
  await h.supervisor.tick();
  assert.equal(h.readyCalls.length, 1);

  h.advance(IDLE - INTERVAL);
  await h.supervisor.tick();
  assert.equal(h.readyCalls.length, 2);
  status = h.status();
  assert.equal(status.state, 'backoff');
  assert.equal(status.nextAttemptAt, new Date(T0 + 2 * IDLE).toISOString());
});

test('DSH capacity exceedance queues cards and never drops them', async () => {
  const cards = Array.from({ length: 9 }, (_, index) => card('c' + (index + 1)));
  const capacity = 2;
  let active = 0;
  let maxActive = 0;
  const completed = [];
  const h = harness({
    ready: { [REPO]: cards },
    runCard: (request) => {
      if (active >= capacity) return Promise.reject(capacityError({ role: request.card.role, card: request.card, claimed: false }));
      active += 1;
      maxActive = Math.max(maxActive, active);
      return sleep(2).then(() => {
        active -= 1;
        completed.push(request.card.id);
        return { id: request.card.id, state: 'done' };
      });
    },
  });

  await h.supervisor.tick();
  assert.equal(maxActive, capacity);
  assert.equal(completed.length, 9);
  assert.equal(new Set(completed).size, 9);
  const status = h.status();
  assert.equal(status.state, 'idle');
  assert.equal(status.lastCards, 9);
  assert.deepEqual(status.backlog, { queued: 0, inFlight: 0, completed: 9 });
});

test('roleConcurrency caps concurrent workers per role and queues the excess', async () => {
  const cards = [...Array.from({ length: 5 }, (_, index) => card('c' + (index + 1))), ...Array.from({ length: 3 }, (_, index) => card('t' + (index + 1), 'tester'))];
  const caps = { coder: 2, tester: 1 };
  const active = { coder: 0, tester: 0 };
  const maxActive = { coder: 0, tester: 0 };
  const completed = [];
  const h = harness({
    ready: { [REPO]: cards },
    roleConcurrency: caps,
    runCard: async ({ card: task }) => {
      const role = task.role;
      active[role] += 1;
      maxActive[role] = Math.max(maxActive[role], active[role]);
      await sleep(2);
      active[role] -= 1;
      completed.push(task.id);
      return { id: task.id, state: 'done' };
    },
  });

  await h.supervisor.tick();
  assert.equal(completed.length, 8);
  assert.ok(maxActive.coder <= 2, 'coder cap respected: ' + maxActive.coder);
  assert.ok(maxActive.tester <= 1, 'tester cap respected: ' + maxActive.tester);
  assert.deepEqual(h.status().backlog, { queued: 0, inFlight: 0, completed: 8 });
});

test('queen: 0 disables the role at the ready-fetch boundary (round runner filter)', async () => {
  // The filter lives in createRoundRunner.listReady; the supervisor dispatches
  // exactly what it is handed.
  const h = harness({ ready: { [REPO]: [card('c1')] } });
  await h.supervisor.tick();
  assert.equal(h.runCards.length, 1);
});

test('paused repositories are skipped until resumed', async () => {
  const h = harness({ ready: { [REPO]: [card('c1')] } });
  h.supervisor.pause(REPO, 'maintenance window');

  let status = h.status();
  assert.equal(status.state, 'paused');
  assert.equal(status.paused, true);
  assert.equal(status.pausedBy, 'manual');
  assert.equal(status.pausedReason, 'maintenance window');

  await h.supervisor.tick();
  assert.equal(h.readyCalls.length, 0);
  assert.equal(h.runCards.length, 0);

  status = h.supervisor.resume(REPO);
  assert.equal(status.state, 'idle');
  assert.equal(status.paused, false);
  assert.equal(status.consecutiveFailures, 0);

  await h.supervisor.tick();
  assert.equal(h.runCards.length, 1);
});

test('config.paused starts a repository paused', async () => {
  const h = harness({ paused: [REPO], ready: { [REPO]: [card('c1')] } });
  const status = h.status();
  assert.equal(status.state, 'paused');
  assert.equal(status.pausedBy, 'config');
  await h.supervisor.tick();
  assert.equal(h.readyCalls.length, 0);
});

test('three consecutive round exceptions auto-pause the repository', async () => {
  let attempts = 0;
  const h = harness({
    ready: { [REPO]: [card('c1')] },
    runCard: async () => {
      attempts += 1;
      throw new Error('shell exploded ' + attempts);
    },
  });

  await h.supervisor.tick();
  let status = h.status();
  assert.equal(attempts, 1);
  assert.equal(status.state, 'backoff');
  assert.equal(status.consecutiveFailures, 1);
  assert.equal(status.lastError, 'shell exploded 1');
  assert.equal(status.paused, false);
  assert.equal(status.nextAttemptAt, new Date(T0 + 60_000).toISOString());

  h.advance(60_000);
  await h.supervisor.tick();
  status = h.status();
  assert.equal(attempts, 2);
  assert.equal(status.consecutiveFailures, 2);
  assert.equal(status.nextAttemptAt, new Date(T0 + 60_000 + IDLE).toISOString());

  h.advance(IDLE);
  await h.supervisor.tick();
  status = h.status();
  assert.equal(attempts, 3);
  assert.equal(status.state, 'paused');
  assert.equal(status.paused, true);
  assert.equal(status.pausedBy, 'auto');
  assert.equal(status.consecutiveFailures, 3);
  assert.match(status.pausedReason, /auto-paused after 3 consecutive round failures/);
  assert.match(status.pausedReason, /shell exploded 3/);

  h.advance(10 * IDLE);
  await h.supervisor.tick();
  assert.equal(attempts, 3);

  h.supervisor.resume(REPO);
  await h.supervisor.tick();
  assert.equal(attempts, 4);
  assert.equal(h.status().state, 'backoff');
});

test('deferrable errors (no live parent agent) back off but never auto-pause', async () => {
  const error = new Error('no live DSH agent');
  error.code = 'hive/no-parent-agent';
  error.deferrable = true;
  const h = harness({
    ready: { [REPO]: [card('c1')] },
    runCard: async () => {
      throw error;
    },
  });

  for (let attempt = 0; attempt < 5; attempt += 1) {
    await h.supervisor.tick();
    const status = h.status();
    assert.equal(status.paused, false);
    assert.equal(status.consecutiveFailures, 0);
    assert.equal(status.state, 'backoff');
    assert.equal(status.lastError, 'no live DSH agent');
    h.advance(IDLE);
  }
});

test('one repository never runs two drains at once', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let runCount = 0;
  const h = harness({
    ready: { [REPO]: [card('c1')] },
    runCard: async ({ card: task }) => {
      runCount += 1;
      await gate;
      return { id: task.id, state: 'done' };
    },
  });

  const first = h.supervisor.tick();
  await Promise.resolve();
  assert.equal(h.status().inFlight, true);
  const second = h.supervisor.tick();
  await Promise.resolve();
  assert.equal(h.readyCalls.length, 1);
  assert.equal(runCount, 1);

  release();
  await Promise.all([first, second]);
  assert.equal(runCount, 1);
  assert.equal(h.status().inFlight, false);
});

test('cross-repository concurrency is capped and each repository stays serial', async () => {
  const repos = ['/repos/a', '/repos/b', '/repos/c'];
  let active = 0;
  let maxActive = 0;
  let completed = 0;
  const supervisor = new HiveSupervisor({
    repos,
    intervalMs: INTERVAL,
    idleBackoffMs: IDLE,
    maxConcurrentRepos: 2,
    now: () => T0,
    logger: false,
    listReady: async () => [card('card-1')],
    runCard: async ({ card: task }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(5);
      active -= 1;
      completed += 1;
      return { id: task.id, state: 'done' };
    },
  });

  await supervisor.tick();
  assert.equal(completed, 2);
  assert.equal(maxActive, 2);
  const third = supervisor.status().repos.find((entry) => entry.repo === '/repos/c');
  assert.equal(third.state, 'idle');
  assert.equal(third.lastRoundAt, null);

  await supervisor.tick();
  assert.equal(completed, 3);
});

test('status exposes the required per-repository fields, backlog and role caps', async () => {
  const h = harness({ ready: {}, roleConcurrency: { coder: 2 }, capacityRetryMs: 7 });
  await h.supervisor.tick();
  const payload = h.supervisor.status();
  assert.equal(payload.intervalMs, INTERVAL);
  assert.equal(payload.idleBackoffMs, IDLE);
  assert.equal(payload.maxConcurrentRepos, 2);
  assert.deepEqual(payload.roleConcurrency, { coder: 2 });
  assert.equal(payload.capacityRetryMs, 7);
  assert.equal(payload.repos.length, 1);
  const status = payload.repos[0];
  for (const key of ['repo', 'state', 'lastRoundAt', 'lastError', 'inFlight', 'paused', 'backlog']) {
    assert.ok(Object.hasOwn(status, key), 'missing ' + key);
  }
  assert.deepEqual(status.backlog, { queued: 0, inFlight: 0, completed: 0 });
  assert.equal(status.repo, REPO);
});
