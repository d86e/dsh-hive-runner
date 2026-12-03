import { test } from 'node:test';
import assert from 'node:assert/strict';

import { HiveSupervisor } from '../lib/supervisor.js';

const T0 = Date.parse('2026-12-04T00:00:00.000Z');
const INTERVAL = 30_000;
const IDLE = 120_000;
const REPO = '/repos/alpha';

/**
 * Build a supervisor with a pinned clock and stubbed effects. The supervisor is
 * the seam: no DSH runtime, no timers, no shell.
 */
function harness(options = {}) {
  const { ready = {}, runRound, ...overrides } = options;
  let clock = T0;
  const rounds = [];
  const readyCalls = [];
  const supervisor = new HiveSupervisor({
    repos: [REPO],
    intervalMs: INTERVAL,
    idleBackoffMs: IDLE,
    maxConcurrentRepos: 2,
    maxConsecutiveFailures: 3,
    now: () => clock,
    logger: false,
    listReady: async (repo) => {
      readyCalls.push(repo);
      return ready[repo] ?? [];
    },
    runRound: runRound ?? (async (request) => {
      rounds.push(request);
      return request.cards.map((card) => ({ id: card.id, state: 'done' }));
    }),
    ...overrides,
  });
  return {
    supervisor,
    rounds,
    readyCalls,
    now: () => clock,
    advance: (ms) => {
      clock += ms;
      return clock;
    },
    setClock: (value) => {
      clock = value;
    },
    status: (repo = REPO) => supervisor.status().repos.find((entry) => entry.repo === repo),
  };
}

test('a ready card starts exactly one round and waits one interval', async () => {
  const h = harness({ ready: { [REPO]: [{ id: 'card-1' }] } });
  const outcomes = await h.supervisor.tick();

  assert.equal(h.rounds.length, 1);
  assert.deepEqual(h.rounds[0].repo, REPO);
  assert.deepEqual(h.rounds[0].cards.map((card) => card.id), ['card-1']);
  assert.equal(outcomes.length, 1);

  const status = h.status();
  assert.equal(status.state, 'idle');
  assert.equal(status.inFlight, false);
  assert.equal(status.lastRoundAt, new Date(T0).toISOString());
  assert.equal(status.lastError, null);
  assert.equal(status.nextAttemptAt, new Date(T0 + INTERVAL).toISOString());
  assert.equal(status.lastCards, 1);
});

test('no ready cards backs off for the idle backoff without running a round', async () => {
  const h = harness({ ready: {} });
  await h.supervisor.tick();

  assert.equal(h.rounds.length, 0);
  assert.equal(h.readyCalls.length, 1);
  let status = h.status();
  assert.equal(status.state, 'backoff');
  assert.equal(status.lastRoundAt, null);
  assert.equal(status.lastError, null);
  assert.equal(status.nextAttemptAt, new Date(T0 + IDLE).toISOString());

  // One tick later is still inside the backoff.
  h.advance(INTERVAL);
  await h.supervisor.tick();
  assert.equal(h.readyCalls.length, 1);

  // At the deadline the repository is polled again.
  h.advance(IDLE - INTERVAL);
  await h.supervisor.tick();
  assert.equal(h.readyCalls.length, 2);
  status = h.status();
  assert.equal(status.state, 'backoff');
  assert.equal(status.nextAttemptAt, new Date(T0 + 2 * IDLE).toISOString());
});

test('paused repositories are skipped until resumed', async () => {
  const h = harness({ ready: { [REPO]: [{ id: 'card-1' }] } });
  h.supervisor.pause(REPO, 'maintenance window');

  let status = h.status();
  assert.equal(status.state, 'paused');
  assert.equal(status.paused, true);
  assert.equal(status.pausedBy, 'manual');
  assert.equal(status.pausedReason, 'maintenance window');

  await h.supervisor.tick();
  assert.equal(h.readyCalls.length, 0);
  assert.equal(h.rounds.length, 0);

  status = h.supervisor.resume(REPO);
  assert.equal(status.state, 'idle');
  assert.equal(status.paused, false);
  assert.equal(status.consecutiveFailures, 0);

  await h.supervisor.tick();
  assert.equal(h.rounds.length, 1);
});

test('config.paused starts a repository paused', async () => {
  const h = harness({ paused: [REPO], ready: { [REPO]: [{ id: 'card-1' }] } });
  const status = h.status();
  assert.equal(status.state, 'paused');
  assert.equal(status.pausedBy, 'config');
  await h.supervisor.tick();
  assert.equal(h.readyCalls.length, 0);
});

test('three consecutive round exceptions auto-pause the repository', async () => {
  let attempts = 0;
  const h = harness({
    ready: { [REPO]: [{ id: 'card-1' }] },
    runRound: async () => {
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

  // Requires manual resume: no further attempts even after a long wait.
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
    ready: { [REPO]: [{ id: 'card-1' }] },
    runRound: async () => {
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

test('one repository never runs two rounds at once', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let runCount = 0;
  const h = harness({
    ready: { [REPO]: [{ id: 'card-1' }] },
    runRound: async () => {
      runCount += 1;
      await gate;
      return [{ id: 'card-1', state: 'done' }];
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
    listReady: async () => [{ id: 'card-1' }],
    runRound: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      completed += 1;
      return [{ id: 'card-1', state: 'done' }];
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

test('status exposes the required per-repository fields', async () => {
  const h = harness({ ready: {} });
  await h.supervisor.tick();
  const payload = h.supervisor.status();
  assert.equal(payload.intervalMs, INTERVAL);
  assert.equal(payload.idleBackoffMs, IDLE);
  assert.equal(payload.maxConcurrentRepos, 2);
  assert.equal(payload.repos.length, 1);
  const status = payload.repos[0];
  for (const key of ['repo', 'state', 'lastRoundAt', 'lastError', 'inFlight', 'paused']) {
    assert.ok(Object.hasOwn(status, key), 'missing ' + key);
  }
  assert.equal(status.repo, REPO);
});
