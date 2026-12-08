import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LIMITS_FILE, RepoLimits } from '../lib/limits.js';
import { HiveSupervisor } from '../lib/supervisor.js';

const T0 = Date.parse('2026-12-04T00:00:00.000Z');
const INTERVAL = 30_000;
const IDLE = 120_000;
const REPO = '/repos/alpha';
const ROLE_DEFAULTS = { roleConcurrency: { coder: 5, tester: 5 }, repoRoleConcurrency: {}, defaultRoleConcurrency: 5 };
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

/** Gate every worker so live/queued transitions can be observed. */
function gates() {
  const pending = new Map();
  const started = [];
  let live = 0;
  let maxLive = 0;
  return {
    started,
    pending,
    start(item) {
      started.push(item.card.id);
      live += 1;
      maxLive = Math.max(maxLive, live);
      return new Promise((resolve) => pending.set(item.card.id, () => {
        live -= 1;
        resolve({ id: item.card.id, state: 'done' });
      }));
    },
    release(id) {
      const resolve = pending.get(id);
      if (resolve === undefined) throw new Error('not started: ' + id);
      pending.delete(id);
      resolve();
    },
    releaseAll() {
      for (const resolve of [...pending.values()]) resolve();
      pending.clear();
    },
    live: () => live,
    maxLive: () => maxLive,
  };
}

function harness(options = {}) {
  const {
    ready = {},
    runCard,
    repo = REPO,
    // Existing tests assume the panel already registered the queen Session;
    // the waiting tests pass their own empty queenSession.
    queenSession = { sessionId: 'queen-default' },
    ...overrides
  } = options;
  let clock = T0;
  const readyCalls = [];
  const runCards = [];
  const supervisor = new HiveSupervisor({
    repos: [repo],
    queenSession,
    intervalMs: INTERVAL,
    idleBackoffMs: IDLE,
    maxConcurrentRepos: 2,
    maxConsecutiveFailures: 3,
    ...ROLE_DEFAULTS,
    capacityRetryMs: 1,
    now: () => clock,
    logger: false,
    listReady: async (target) => {
      readyCalls.push(target);
      return ready[target] ?? [];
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
    status: (target = REPO) => supervisor.status().repos.find((entry) => entry.repo === target),
  };
}

test('default is five live workers per role; queued cards do not take a slot', async () => {
  const cards = Array.from({ length: 8 }, (_, index) => card('c' + (index + 1)));
  const gate = gates();
  const h = harness({ ready: { [REPO]: cards }, runCard: (request) => gate.start(request) });

  const ticking = h.supervisor.tick();
  await sleep(5);
  assert.deepEqual(gate.started.sort(), ['c1', 'c2', 'c3', 'c4', 'c5']);
  let status = h.status();
  assert.equal(status.state, 'running');
  assert.deepEqual(status.roles.coder, { limit: 5, live: 5, queued: 3, source: 'config' });
  assert.deepEqual(status.roles.tester, { limit: 5, live: 0, queued: 0, source: 'config' });

  // Completion frees the slot immediately: the next card starts without waiting
  // for the other four workers.
  gate.release('c1');
  await sleep(1);
  assert.ok(gate.live() <= 5);
  assert.ok(gate.started.includes('c6'));

  const releaseLoop = setInterval(() => gate.releaseAll(), 1);
  await ticking;
  clearInterval(releaseLoop);
  status = h.status();
  assert.equal(status.state, 'idle');
  assert.equal(status.lastCards, 8);
  assert.equal(status.roles.coder.live, 0);
  assert.equal(status.roles.coder.queued, 0);
  assert.deepEqual(status.backlog, { queued: 0, inFlight: 0, completed: 8 });
});

test('limit 2 starts only two and refills the slot on completion', async () => {
  const cards = [card('c1'), card('c2'), card('c3')];
  const gate = gates();
  const h = harness({
    ready: { [REPO]: cards },
    roleConcurrency: { coder: 2 },
    runCard: (request) => gate.start(request),
  });

  const ticking = h.supervisor.tick();
  await sleep(5);
  assert.equal(gate.started.length, 2);
  let status = h.status();
  assert.equal(status.roles.coder.limit, 2);
  assert.equal(status.roles.coder.live, 2);
  assert.equal(status.roles.coder.queued, 1);

  gate.release('c1');
  await sleep(1);
  assert.equal(gate.started.length, 3);
  assert.ok(gate.started.includes('c3'));
  assert.equal(status.roles.coder.live >= 2, true);
  assert.equal(status.roles.coder.limit, 2);

  gate.releaseAll();
  await ticking;
  status = h.status();
  assert.equal(status.lastResults, 3);
  assert.equal(status.roles.coder.queued, 0);
});

test('limit 0 pauses the role: no worker is started and cards stay on the board', async () => {
  const cards = [card('c1'), card('c2'), card('t1', 'tester')];
  const started = [];
  const h = harness({
    ready: { [REPO]: cards },
    roleConcurrency: { coder: 0 },
    runCard: async ({ card: task }) => {
      started.push(task.id);
      return { id: task.id, state: 'done' };
    },
  });

  await h.supervisor.tick();
  assert.deepEqual(started, ['t1']);
  const status = h.status();
  assert.equal(status.roles.coder.limit, 0);
  assert.equal(status.roles.coder.live, 0);
  assert.equal(status.roles.coder.queued, 0);
});

test('unlisted roles fall back to defaultRoleConcurrency (5)', async () => {
  const cards = Array.from({ length: 7 }, (_, index) => card('r' + (index + 1), 'reviewer'));
  const active = { reviewer: 0 };
  let maxActive = 0;
  const h = harness({
    ready: { [REPO]: cards },
    runCard: async ({ card: task }) => {
      active.reviewer += 1;
      maxActive = Math.max(maxActive, active.reviewer);
      await sleep(2);
      active.reviewer -= 1;
      return { id: task.id, state: 'done' };
    },
  });
  await h.supervisor.tick();
  assert.equal(maxActive, 5);
  assert.equal(h.status().roles.reviewer.limit, 5);
});

test('no ready cards backs off and resets live counters', async () => {
  const h = harness({ ready: {} });
  await h.supervisor.tick();
  let status = h.status();
  assert.equal(status.state, 'backoff');
  assert.equal(status.nextAttemptAt, new Date(T0 + IDLE).toISOString());
  assert.deepEqual(status.roles.coder, { limit: 5, live: 0, queued: 0, source: 'config' });
  assert.equal(status.lastRoundAt, null);
});

test('paused repositories are skipped until resumed', async () => {
  const h = harness({ ready: { [REPO]: [card('c1')] } });
  h.supervisor.pause(REPO, 'maintenance window');
  let status = h.status();
  assert.equal(status.state, 'paused');
  assert.equal(status.pausedBy, 'manual');
  assert.equal(status.pausedReason, 'maintenance window');
  await h.supervisor.tick();
  assert.equal(h.runCards.length, 0);

  status = h.supervisor.resume(REPO);
  assert.equal(status.paused, false);
  await h.supervisor.tick();
  assert.equal(h.runCards.length, 1);
});

test('config.paused starts a repository paused', async () => {
  const h = harness({ paused: [REPO], ready: { [REPO]: [card('c1')] } });
  assert.equal(h.status().pausedBy, 'config');
  await h.supervisor.tick();
  assert.equal(h.readyCalls.length, 0);
});

test('three consecutive drain exceptions auto-pause the repository', async () => {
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

  h.advance(60_000);
  await h.supervisor.tick();
  status = h.status();
  assert.equal(attempts, 2);
  assert.equal(status.consecutiveFailures, 2);

  h.advance(IDLE);
  await h.supervisor.tick();
  status = h.status();
  assert.equal(attempts, 3);
  assert.equal(status.state, 'paused');
  assert.equal(status.pausedBy, 'auto');
  assert.equal(status.resumeAvailable, true, 'auto-paused repositories expose resume in status');
  assert.equal(status.autoPaused, true);
  assert.match(status.pausedReason, /auto-paused after 3 consecutive round failures/);

  h.advance(10 * IDLE);
  await h.supervisor.tick();
  assert.equal(attempts, 3);
  h.supervisor.resume(REPO);
  await h.supervisor.tick();
  assert.equal(attempts, 4);
});

test('deferrable errors back off but never auto-pause', async () => {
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
  const gate = gates();
  const h = harness({ ready: { [REPO]: [card('c1')] }, runCard: (request) => gate.start(request) });
  const first = h.supervisor.tick();
  await Promise.resolve();
  assert.equal(h.status().inFlight, true);
  const second = h.supervisor.tick();
  await Promise.resolve();
  assert.equal(h.readyCalls.length, 2, 'in-flight tick performs a top-up refresh');
  assert.equal(gate.started.length, 1, 'still only one drain/worker starts');

  gate.releaseAll();
  await Promise.all([first, second]);
  assert.equal(h.status().inFlight, false);
});

test('cross-repository concurrency is capped and each repository stays serial', async () => {
  const repos = ['/repos/a', '/repos/b', '/repos/c'];
  let active = 0;
  let maxActive = 0;
  let completed = 0;
  const supervisor = new HiveSupervisor({
    repos,
    queenSession: { sessionId: 'queen-default' },
    intervalMs: INTERVAL,
    idleBackoffMs: IDLE,
    maxConcurrentRepos: 2,
    ...ROLE_DEFAULTS,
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
  assert.equal(third.lastRoundAt, null);
  await supervisor.tick();
  assert.equal(completed, 3);
});

test('status exposes per-role limit/live/queued and the configured defaults', async () => {
  const h = harness({ ready: {} });
  await h.supervisor.tick();
  const payload = h.supervisor.status();
  assert.deepEqual(payload.roleConcurrency, { coder: 5, tester: 5 });
  assert.equal(payload.defaultRoleConcurrency, 5);
  assert.equal(payload.capacityRetryMs, 1);
  const status = payload.repos[0];
  for (const key of ['repo', 'state', 'lastRoundAt', 'lastError', 'inFlight', 'paused', 'roles', 'backlog']) {
    assert.ok(Object.hasOwn(status, key), 'missing ' + key);
  }
  assert.deepEqual(status.roles.coder, { limit: 5, live: 0, queued: 0, source: 'config' });
});

function tempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-supervisor-'));
}

function makePersistentSupervisor(repo, options = {}) {
  return new HiveSupervisor({
    repos: [repo],
    queenSession: { sessionId: 'queen-default' },
    ...ROLE_DEFAULTS,
    ...options,
    now: () => T0,
    logger: false,
    listReady: options.listReady ?? (async () => [card('c1'), card('c2'), card('c3'), card('c4'), card('c5'), card('c6')]),
    runCard: options.runCard ?? (async ({ card: task }) => ({ id: task.id, state: 'done' })),
  });
}

test('persisted per-repo limits apply immediately and survive a restart', async () => {
  const repo = tempRepo();
  try {
    const first = makePersistentSupervisor(repo);
    await first.tick();
    assert.equal(first.status().repos[0].roles.coder.limit, 5);

    const updated = first.setRoleLimits(repo, { coder: 1 });
    assert.equal(updated.roles.coder.limit, 1);
    const file = path.join(repo, LIMITS_FILE);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { coder: 1 });

    // The next drain honours the new limit immediately.
    let maxLive = 0;
    let live = 0;
    const second = makePersistentSupervisor(repo, {
      runCard: async ({ card: task }) => {
        live += 1;
        maxLive = Math.max(maxLive, live);
        await sleep(1);
        live -= 1;
        return { id: task.id, state: 'done' };
      },
    });
    await second.tick();
    assert.equal(maxLive, 1);

    // Simulate a DSH restart: a fresh supervisor reads the file.
    const restarted = makePersistentSupervisor(repo);
    assert.equal(restarted.status().repos[0].roles.coder.limit, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('setRoleLimits appends limits_changed with the before and after maps', () => {
  const repo = tempRepo();
  try {
    const supervisor = makePersistentSupervisor(repo);
    supervisor.setRoleLimits(repo, { coder: 20, worker: 20 });
    supervisor.setRoleLimits(repo, { queen: 1 });
    const events = fs.readFileSync(path.join(repo, '.hive', 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(events.length, 2);
    assert.equal(events[0].kind, 'limits_changed');
    assert.equal(events[0].actor, 'supervisor');
    assert.deepEqual(events[0].before, {});
    assert.deepEqual(events[0].after, { coder: 20, worker: 20 });
    assert.deepEqual(events[1].before, { coder: 20, worker: 20 });
    assert.deepEqual(events[1].after, { coder: 20, worker: 20, queen: 1 });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('external edits to .hive/limits.json are hot-reloaded on the next drain', async () => {
  const repo = tempRepo();
  try {
    let active = 0;
    let maxActive = 0;
    const supervisor = makePersistentSupervisor(repo, {
      listReady: async () => [card('c1'), card('c2'), card('c3'), card('c4'), card('c5'), card('c6')],
      runCard: async ({ card: task }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await sleep(2);
        active -= 1;
        return { id: task.id, state: 'done' };
      },
    });
    await supervisor.tick();
    assert.equal(maxActive, 5);

    fs.mkdirSync(path.join(repo, '.hive'), { recursive: true });
    const file = path.join(repo, LIMITS_FILE);
    fs.writeFileSync(file, JSON.stringify({ coder: 2 }, null, 2));
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(file, future, future);

    maxActive = 0;
    supervisor.resume(repo); // due immediately for the next tick
    await supervisor.tick();
    assert.equal(supervisor.status().repos[0].roles.coder.limit, 2);
    assert.equal(maxActive, 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
test('freeze mode skips non-fix cards without failing or auto-pausing', async () => {
  const readyCards = [
    { ...card('c1'), tags: [] },
    { ...card('c2'), tags: ['fix'] },
  ];
  const h = harness({
    ready: { [REPO]: readyCards },
    readMode: async () => ({ mode: 'freeze', reason: 'release window' }),
  });

  await h.supervisor.tick();
  assert.deepEqual(h.runCards.map((task) => task.id), [], 'freeze is a full stop, including fix cards');
  const status = h.status();
  assert.equal(status.mode, 'freeze');
  assert.equal(status.frozenSkipped, 2);
  assert.match(status.lastSkipReason, /mode=freeze: paused dispatch; skipped 2 card/);
  assert.equal(status.lastError, null);
  assert.equal(status.consecutiveFailures, 0);
  assert.equal(status.paused, false);
});

test('a missing merge-on-commit hook is an environment error, not a failure or auto-pause', async () => {
  const error = new Error('merge-on-commit pre-commit hook is not ready: missing; run hive init first');
  error.code = 'hive/no-pre-commit-hook';
  error.deferrable = true;
  const h = harness({
    ready: { [REPO]: [card('c1')] },
    preflight: () => {
      throw error;
    },
  });

  for (let attempt = 0; attempt < 5; attempt += 1) {
    await h.supervisor.tick();
    const status = h.status();
    assert.equal(status.state, 'backoff');
    assert.equal(status.paused, false);
    assert.equal(status.consecutiveFailures, 0);
    assert.match(status.lastError, /hive init/);
    assert.match(status.environmentError, /hive init/);
    h.advance(IDLE);
  }
  assert.equal(h.runCards.length, 0);
});
test('status exposes the live workers with sessionId and start time', async () => {
  const workers = [{
    cardId: 'readme-89ab',
    role: 'coder',
    agent: 'dsh',
    sessionId: 'session-123',
    agentName: 'agent-1',
    startedAt: '2026-12-04T00:00:00.000Z',
    lastOutputAt: '2026-12-04T00:05:00.000Z',
    heartbeat: 'warn',
    claimDeadline: '2026-12-04T00:05:00.000Z',
    timeoutAt: '2026-12-04T00:15:00.000Z',
  }];
  const h = harness({ activeRuns: () => workers });
  await h.supervisor.tick();
  const status = h.status();
  assert.deepEqual(status.workers, workers);
});
test('status waits with no-queen-session until the queen Session is registered', async () => {
  const queenSession = { sessionId: null };
  const h = harness({ queenSession });
  await h.supervisor.tick();
  const before = h.supervisor.status();
  assert.equal(before.queenSessionId, null);
  assert.equal(before.waiting, 'no-queen-session');
  assert.equal(before.repos[0].waiting, 'no-queen-session');

  h.supervisor.setQueenSession('queen-session-1');
  const after = h.supervisor.status();
  assert.equal(after.queenSessionId, 'queen-session-1');
  assert.equal(after.waiting, null);
  assert.equal(after.repos[0].waiting, null);
});

test('setQueenSession rejects a blank session id', () => {
  const h = harness({ queenSession: { sessionId: null } });
  assert.throws(() => h.supervisor.setQueenSession(''), /non-empty string/);
});

test('gate cards wait until the previous gate is all green', async () => {
  const base = { ...card('base-1'), tags: [] };
  const group = { ...card('group-1'), tags: ['gate:group'] };
  const overall = { ...card('overall-1'), tags: ['gate:overall'] };
  let tasks = [
    { ...base, state: 'pending' },
    { ...group, state: 'pending' },
    { ...overall, state: 'pending' },
  ];
  const h = harness({
    ready: { [REPO]: [base, group, overall] },
    listAll: async () => tasks.map((task) => ({ ...task })),
  });

  await h.supervisor.tick();
  assert.deepEqual(h.runCards.map((task) => task.id), ['base-1'], 'base work runs first');
  assert.equal(h.status().gate.phase, 'base');
  assert.equal(h.status().gate.releaseReady, false);

  tasks = [
    { ...base, state: 'done' },
    { ...group, state: 'pending' },
    { ...overall, state: 'pending' },
  ];
  h.advance(INTERVAL);
  await h.supervisor.tick();
  assert.deepEqual(h.runCards.map((task) => task.id), ['base-1', 'group-1'], 'group gate runs once base is green');
  assert.equal(h.status().gate.phase, 'group');

  tasks = [
    { ...base, state: 'done' },
    { ...group, state: 'done' },
    { ...overall, state: 'pending' },
  ];
  h.advance(INTERVAL);
  await h.supervisor.tick();
  assert.deepEqual(h.runCards.map((task) => task.id), ['base-1', 'group-1', 'overall-1']);
  assert.equal(h.status().gate.phase, 'overall');

  tasks = [
    { ...base, state: 'done' },
    { ...group, state: 'done' },
    { ...overall, state: 'done' },
  ];
  h.advance(INTERVAL);
  await h.supervisor.tick();
  assert.equal(h.status().gate.phase, 'released');
  assert.equal(h.status().gate.releaseReady, true, 'release is allowed only after every gate is green');
});

test('a failed base card keeps the group gate closed', async () => {
  const base = { ...card('base-1'), tags: [] };
  const group = { ...card('group-1'), tags: ['gate:group'] };
  const h = harness({
    ready: { [REPO]: [group] },
    listAll: async () => [
      { ...base, state: 'failed' },
      { ...group, state: 'pending' },
    ],
  });
  await h.supervisor.tick();
  assert.deepEqual(h.runCards, [], 'a failed base card blocks the next gate (not green)');
  assert.equal(h.status().gate.phase, 'base');
});

test('a manual round filters ready cards through the same gate phase', async () => {
  const group = { ...card('group-1'), tags: ['gate:group'] };
  const h = harness({
    listAll: async () => [
      { ...card('base-1'), state: 'pending' },
      { ...group, state: 'pending' },
    ],
  });
  const result = await h.supervisor.filterDispatchable(REPO, [group], {});
  assert.deepEqual(result.cards, []);
  assert.equal(result.gate.phase, 'base');
});

test('round failures and auto-pause reach the anomaly sink', async () => {
  const events = [];
  const h = harness({
    ready: { [REPO]: [card('a-1')] },
    runCard: async () => {
      throw new Error('boom');
    },
    maxConsecutiveFailures: 2,
    onAnomaly: (event) => events.push(event),
  });
  await h.supervisor.tick();
  // The first exception backs off exponentially; move the clock past it.
  h.advance(10 * 60_000);
  await h.supervisor.tick();
  const kinds = events.map((event) => event.kind);
  assert.ok(kinds.includes('round-failed'), 'a non-deferrable round error is an anomaly');
  assert.ok(kinds.includes('auto-paused'), 'auto-pause is an anomaly');
  assert.deepEqual(
    [...new Set(events.filter((event) => event.kind === 'round-failed').map((event) => event.repo))],
    [REPO],
  );
  assert.match(events.find((event) => event.kind === 'auto-paused').detail, /auto-paused after 2/);
});

test('status exposes the undelivered anomaly count and resumes by registering a queen session', async () => {
  const h = harness({ pendingAnomalies: () => 3 });
  const status = h.supervisor.status();
  assert.equal(status.pendingAnomalies, 3);
  // A broken pending provider must never break status.
  const broken = new HiveSupervisor({
    repos: [REPO],
    queenSession: { sessionId: null },
    intervalMs: INTERVAL,
    idleBackoffMs: IDLE,
    ...ROLE_DEFAULTS,
    now: () => T0,
    logger: false,
    pendingAnomalies: () => {
      throw new Error('boom');
    },
  });
  assert.equal(broken.status().pendingAnomalies, 0);
});

test('registering a queen Session invokes the onQueenSession hook once', () => {
  const sessions = [];
  const h = harness({ queenSession: { sessionId: null }, onQueenSession: (id) => sessions.push(id) });
  h.supervisor.setQueenSession('queen-1');
  assert.deepEqual(sessions, ['queen-1']);
  const failing = harness({
    queenSession: { sessionId: null },
    onQueenSession: () => {
      throw new Error('boom');
    },
  });
  assert.doesNotThrow(() => failing.supervisor.setQueenSession('queen-2'));
});

function tempInitializedHiveRepo({ refs = true, queenRole = false } = {}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-add-repo-'));
  if (refs) fs.mkdirSync(path.join(repo, '.git', 'refs', 'hive', 'v1'), { recursive: true });
  if (queenRole) {
    fs.mkdirSync(path.join(repo, '.hive', 'roles'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hive', 'roles', 'queen.md'), '# Queen\n');
  }
  return repo;
}

function makeRepoSupervisor(options = {}) {
  return new HiveSupervisor({
    repos: [],
    ...ROLE_DEFAULTS,
    queenSession: { sessionId: null },
    now: () => T0,
    logger: false,
    listReady: options.listReady ?? (async () => []),
    runCard: options.runCard ?? (async ({ card: task }) => ({ id: task?.id, state: 'done' })),
    ...options,
  });
}

test('addRepo is idempotent, validates absolute initialized paths, and is visible in status', () => {
  const repo = tempInitializedHiveRepo();
  try {
    const supervisor = makeRepoSupervisor();
    const first = supervisor.addRepo(repo);
    assert.equal(first.repo, repo);
    assert.equal(supervisor.hasRepo(repo), true);
    assert.equal(supervisor.status().repoCount, 1);
    assert.deepEqual(supervisor.status().repos.map((entry) => entry.repo), [repo]);

    // Trailing slash / repeated registration is idempotent (no duplicate entry).
    const second = supervisor.addRepo(repo + path.sep);
    assert.equal(second.repo, repo);
    assert.equal(supervisor.status().repoCount, 1);
    assert.deepEqual(supervisor.status().repos.map((entry) => entry.repo), [repo]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('addRepo accepts a queen-role marker as initialization and rejects invalid paths', () => {
  const queenRepo = tempInitializedHiveRepo({ refs: false, queenRole: true });
  const plainRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-add-plain-'));
  try {
    const supervisor = makeRepoSupervisor();
    assert.equal(supervisor.addRepo(queenRepo).repo, queenRepo);
    assert.throws(() => supervisor.addRepo('relative/repo'), /absolute path/);
    assert.throws(() => supervisor.addRepo(''), /non-empty absolute path/);
    assert.throws(() => supervisor.addRepo(plainRepo), /not an initialized Hive repository/);
  } finally {
    fs.rmSync(queenRepo, { recursive: true, force: true });
    fs.rmSync(plainRepo, { recursive: true, force: true });
  }
});

test('a repo added at runtime dispatches only after the queen session is registered', async () => {
  const repo = tempInitializedHiveRepo();
  try {
    const calls = [];
    const supervisor = makeRepoSupervisor({
      listReady: async () => [{ id: 'c1', role: 'coder', title: 'Do it', scope: [], acceptance: '', goal: 'Do it' }],
      runCard: async ({ repo: target, card: task }) => {
        calls.push({ repo: target, id: task?.id });
        return { id: task?.id, state: 'done' };
      },
    });
    supervisor.addRepo(repo);
    await supervisor.tick();
    assert.equal(calls.length, 0, 'no queen session: no dispatch');
    assert.equal(supervisor.status().repos[0].waiting, 'no-queen-session');

    supervisor.setQueenSession('queen-session');
    await supervisor.tick();
    assert.deepEqual(calls, [{ repo, id: 'c1' }], 'registered repo + queen session dispatches');
    assert.equal(supervisor.status().repos[0].repo, repo);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
test('the first tick recovers orphaned claims and immediately dispatches the reopened card', async () => {
  const ready = { [REPO]: [] };
  const recoverCalls = [];
  const h = harness({
    ready,
    recoverOrphans: async (repo, options) => {
      recoverCalls.push({ repo, options });
      ready[REPO] = [card('c1')];
      return { orphans: ['c1'], recovered: ['c1'], failed: [] };
    },
  });

  await h.supervisor.tick();

  assert.equal(recoverCalls.length, 1, 'recovery runs exactly once at startup');
  assert.equal(recoverCalls[0].repo, REPO);
  assert.ok(recoverCalls[0].options.activeCardIds instanceof Set);
  assert.deepEqual(h.runCards.map((task) => task.id), ['c1'], 'the reopened card is dispatched in the same tick');
  assert.equal(h.status().claimedButOrphaned, 1);
  assert.equal(h.status().orphanRecovered, 1);
  assert.notEqual(h.status().orphanRecoveryAt, null);
  assert.equal(h.supervisor.status().claimedButOrphaned, 1);

  await h.supervisor.tick();
  assert.equal(recoverCalls.length, 1, 'later ticks do not re-run recovery');
});

test('orphan recovery receives the currently live worker card ids', async () => {
  let received = null;
  const h = harness({
    activeRuns: () => [{ cardId: 'c-live' }],
    recoverOrphans: async (_repo, options) => {
      received = options.activeCardIds;
      return { orphans: [], recovered: [], failed: [] };
    },
  });
  await h.supervisor.tick();
  assert.deepEqual([...received], ['c-live']);
});

test('a recoverOrphans failure backs off without dispatching or consuming failures', async () => {
  const h = harness({
    ready: { [REPO]: [card('c1')] },
    recoverOrphans: async () => { throw new Error('board unreadable'); },
  });
  await h.supervisor.tick();
  assert.equal(h.status().state, 'backoff');
  assert.match(h.status().lastError, /orphan claim recovery failed/);
  assert.deepEqual(h.runCards, []);
  assert.equal(h.status().consecutiveFailures, 0);
});
test('supervisor exposes worker Session ids and detects worker Sessions', () => {
  const h = harness({
    activeRuns: () => [
      { cardId: 'c1', sessionId: 'worker-1' },
      { cardId: 'c2', sessionId: 'worker-2' },
    ],
  });
  assert.equal(h.supervisor.isWorkerSession('worker-1'), true);
  assert.equal(h.supervisor.isWorkerSession('not-a-worker'), false);
  assert.deepEqual(h.supervisor.workerSessionIds().sort(), ['worker-1', 'worker-2']);
  assert.deepEqual(h.supervisor.status().workerSessionIds.sort(), ['worker-1', 'worker-2']);
  assert.deepEqual(h.status().workers.map((worker) => worker.sessionId), ['worker-1', 'worker-2']);
});
test('status exposes the pending checkpoint count', () => {
  const h = harness({ pendingCheckpoints: () => 2 });
  assert.equal(h.supervisor.status().pendingCheckpoints, 2);
});
test('onGateChange reports a phase advance for the immediate checkpoint path', async () => {
  const changes = [];
  let tasks = [];
  const supervisor = new HiveSupervisor({
    repos: [REPO],
    queenSession: { sessionId: 'queen-default' },
    ...ROLE_DEFAULTS,
    now: () => T0,
    logger: false,
    listReady: async () => [],
    listAll: async () => tasks,
    onGateChange: (event) => changes.push(event),
  });
  await supervisor.filterDispatchable(REPO, [], {});
  tasks = [{ id: 'g1', state: 'pending', tags: ['gate:group'] }];
  await supervisor.filterDispatchable(REPO, [], {});
  assert.equal(changes.length, 1);
  assert.equal(changes[0].repo, REPO);
  assert.equal(changes[0].previous.phase, 'no-overall');
  assert.equal(changes[0].gate.phase, 'group');
});
test('status exposes the queen tool diagnostic and the host arch-review fallback', async () => {
  const reviews = [];
  const h = harness({
    queenTools: () => ({
      names: ['hive_arch_review', 'hive_events', 'run_code'],
      sessionId: 'queen-session',
      listedAt: '2026-12-05T09:00:00.000Z',
      error: null,
    }),
    archReview: async (repo, review) => {
      reviews.push({ repo, review });
      return { kind: 'arch_review', task: review.card, verdict: review.verdict };
    },
  });
  const status = h.supervisor.status();
  assert.deepEqual(status.queenTools, ['hive_arch_review', 'hive_events', 'run_code']);
  assert.equal(status.queenToolsSessionId, 'queen-session');
  assert.equal(status.queenToolsListedAt, '2026-12-05T09:00:00.000Z');
  assert.equal(status.queenToolsError, null);

  const event = await h.supervisor.recordArchReview('/repo', { card: 'c1', verdict: 'pass', findings: [], summary: 'ok' });
  assert.equal(event.verdict, 'pass');
  assert.deepEqual(reviews, [{ repo: '/repo', review: { card: 'c1', verdict: 'pass', findings: [], summary: 'ok' } }]);
});

test('recordArchReview fails loudly when no host fallback is configured', async () => {
  const h = harness();
  await assert.rejects(() => h.supervisor.recordArchReview('/repo', { card: 'c1', verdict: 'pass' }), /not configured/);
});
test('pause aborts live workers through the injected pauseWorkers hook and resume leaves paused state', () => {
  const calls = [];
  const h = harness({ pauseWorkers: (repo, reason) => { calls.push({ repo, reason }); return { aborted: ['c1'] }; } });
  h.supervisor.pause(REPO, 'maintenance');
  assert.deepEqual(calls, [{ repo: REPO, reason: 'maintenance' }]);
  let status = h.status();
  assert.equal(status.paused, true);
  assert.equal(status.state, 'paused');
  h.supervisor.resume(REPO);
  status = h.status();
  assert.equal(status.paused, false);
  assert.equal(status.state, 'idle');
});
test('clearQueenSession removes the repo queen, marks it unmanaged and allows re-registration', () => {
  const supervisor = new HiveSupervisor({ repos: [REPO], ...ROLE_DEFAULTS, logger: false, listReady: async () => [], runCard: async () => ({}) });
  supervisor.setQueenSession('queen-1', REPO);
  assert.deepEqual(supervisor.status().queens, [{ repo: REPO, sessionId: 'queen-1' }]);
  const cleared = supervisor.clearQueenSession(REPO, 'queen-1');
  assert.deepEqual(cleared.queens, []);
  const repo = cleared.repos.find((entry) => entry.repo === REPO);
  assert.equal(repo.unmanaged, true);
  assert.equal(repo.waiting, 'no-queen-session');
  assert.equal(supervisor.queenFor(REPO), null);
  // Idempotent and reversible.
  supervisor.clearQueenSession(REPO, 'queen-1');
  supervisor.setQueenSession('queen-2', REPO);
  assert.equal(supervisor.queenFor(REPO), 'queen-2');
  assert.deepEqual(supervisor.status().queens, [{ repo: REPO, sessionId: 'queen-2' }]);
});

test('tick aborts a worker whose card disappeared or was superseded', async () => {
  let tasks = [];
  const aborted = [];
  const anomalies = [];
  const supervisor = new HiveSupervisor({
    repos: [REPO],
    ...ROLE_DEFAULTS,
    queenSession: { sessionId: 'queen-default' },
    now: () => T0,
    logger: false,
    listReady: async () => [],
    listAll: async () => tasks,
    activeRuns: () => [{ cardId: 'c1', role: 'worker' }],
    abortWorker: (repo, cardId, reason) => { aborted.push({ repo, cardId, reason }); return { aborted: true }; },
    onAnomaly: (event) => anomalies.push(event),
    runCard: async () => ({ state: 'done' }),
  });
  await supervisor.tick();
  assert.deepEqual(aborted, [{ repo: REPO, cardId: 'c1', reason: 'task missing' }]);
  assert.equal(anomalies.at(-1).kind, 'worker-aborted');
  assert.equal(anomalies.at(-1).detail, 'task missing');

  aborted.length = 0;
  tasks = [{ id: 'c1', state: 'claimed', superseded: true }];
  const supervisor2 = new HiveSupervisor({
    repos: [REPO],
    ...ROLE_DEFAULTS,
    queenSession: { sessionId: 'queen-default' },
    now: () => T0,
    logger: false,
    listReady: async () => [],
    listAll: async () => tasks,
    activeRuns: () => [{ cardId: 'c1', role: 'worker' }],
    abortWorker: (repo, cardId, reason) => { aborted.push({ repo, cardId, reason }); return { aborted: true }; },
    runCard: async () => ({ state: 'done' }),
  });
  await supervisor2.tick();
  assert.deepEqual(aborted, [{ repo: REPO, cardId: 'c1', reason: 'task superseded' }]);
});
test('pause freezes recovery and resume relaunches claimed cards without re-claiming', async () => {
  let recovered = 0;
  const runCards = [];
  const pausedWorkers = [];
  const tasks = [{ id: 'c1', state: 'claimed', owner: 'dsh', role: 'coder', superseded: false }];
  const supervisor = new HiveSupervisor({
    repos: [REPO],
    ...ROLE_DEFAULTS,
    queenSession: { sessionId: 'queen-default' },
    claimAgent: 'dsh',
    now: () => T0,
    logger: false,
    listReady: async () => [],
    listAll: async () => tasks,
    listClaimed: async () => tasks,
    recoverOrphans: async () => { recovered += 1; return { orphans: [], recovered: [], failed: [] }; },
    pauseWorkers: (repo, reason) => { pausedWorkers.push({ repo, reason }); return { aborted: ['c1'] }; },
    runCard: async ({ card, claimed, resumed }) => { runCards.push({ id: card.id, claimed, resumed }); return { state: 'done' }; },
  });
  supervisor.pause(REPO, 'manual pause');
  await supervisor.tick();
  assert.equal(recovered, 0, 'paused repositories do not recover orphaned claims');
  assert.equal(runCards.length, 0, 'paused repositories do not dispatch, even fix cards');
  assert.deepEqual(pausedWorkers, [{ repo: REPO, reason: 'manual pause' }]);

  supervisor.resume(REPO);
  await supervisor.tick();
  assert.deepEqual(runCards, [{ id: 'c1', claimed: true, resumed: true }]);
  assert.equal(recovered, 0, 'claimed cards from pause are not treated as orphans');
});
test('limits_changed records the caller, actor and explicit args; partial roles keep prior values', () => {
  const repo = tempRepo();
  try {
    const supervisor = makePersistentSupervisor(repo);
    supervisor.setRoleLimits(repo, { coder: 20, worker: 20 }, {
      actor: 'panel', caller: 'http:op=limits', source: 'panel', args: { roleLimits: { coder: 20, worker: 20 } },
    });
    supervisor.setRoleLimits(repo, { queen: 1 }, {
      actor: 'queen', caller: 'hive_ops', source: 'tool', args: { action: 'limits', roleLimits: { queen: 1 } },
    });
    const events = fs.readFileSync(path.join(repo, '.hive', 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const second = events.at(-1);
    assert.equal(second.kind, 'limits_changed');
    assert.equal(second.actor, 'queen');
    assert.equal(second.caller, 'hive_ops');
    assert.equal(second.source, 'tool');
    assert.deepEqual(second.args, { action: 'limits', roleLimits: { queen: 1 } });
    assert.deepEqual(second.before, { coder: 20, worker: 20 });
    assert.deepEqual(second.after, { coder: 20, worker: 20, queen: 1 });
    assert.deepEqual(second.requested, { queen: 1 }, 'only explicitly passed roles are recorded');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, '.hive', 'limits.json'), 'utf8')), {
      coder: 20,
      worker: 20,
      queen: 1,
    });
    const status = supervisor.status().repos.find((entry) => entry.repo === repo);
    assert.equal(status.lastLimitsChange.actor, 'queen');
    assert.equal(status.lastLimitsChange.caller, 'hive_ops');
    assert.equal(status.lastLimitsChange.source, 'tool');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('setRoleLimits rejects an empty role map instead of filling defaults', () => {
  const repo = tempRepo();
  try {
    const supervisor = makePersistentSupervisor(repo);
    assert.throws(() => supervisor.setRoleLimits(repo, {}), /at least one role explicitly/);
    assert.equal(fs.existsSync(path.join(repo, '.hive', 'limits.json')), false, 'no file is written for an empty update');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a paused repository persists .hive/paused.json across restart and never dispatches', async () => {
  const repo = tempRepo();
  try {
    const first = makePersistentSupervisor(repo);
    first.pause(repo, 'maintenance window', { by: 'panel' });
    const marker = JSON.parse(fs.readFileSync(path.join(repo, '.hive', 'paused.json'), 'utf8'));
    assert.equal(marker.reason, 'maintenance window');
    assert.equal(marker.by, 'panel');
    assert.equal(marker.kind, 'manual');
    assert.equal(typeof marker.at, 'string');

    let readyCalls = 0;
    let runCards = 0;
    const restarted = makePersistentSupervisor(repo, {
      listReady: async () => {
        readyCalls += 1;
        return [card('c1')];
      },
      runCard: async () => {
        runCards += 1;
        return { id: 'c1', state: 'done' };
      },
    });
    const status = restarted.status().repos.find((entry) => entry.repo === repo);
    assert.equal(status.paused, true);
    assert.equal(status.pausedBy, 'manual');
    assert.equal(status.pausedReason, 'maintenance window');
    assert.equal(status.pausedActor, 'panel');
    await restarted.tick();
    assert.equal(readyCalls, 0, 'a loaded paused repository is not dispatched');
    assert.equal(runCards, 0);

    restarted.resume(repo);
    assert.equal(fs.existsSync(path.join(repo, '.hive', 'paused.json')), false, 'resume clears the marker');
    assert.equal(restarted.status().repos.find((entry) => entry.repo === repo).paused, false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('claim reconciliation runs for a paused repository too', async () => {
  const calls = [];
  const h = harness({
    paused: [REPO],
    listAll: async () => [],
    reconcileClaims: async (repo, options) => {
      calls.push({ repo, active: [...options.activeCardIds] });
      return { checked: 1, done: [], reopened: ['c1'], leadReleased: [], failed: [] };
    },
  });
  await h.supervisor.tick();
  assert.equal(calls.length, 1, 'paused repositories still reconcile stale claims');
  assert.equal(calls[0].repo, REPO);
  assert.equal(h.status().paused, true);
});

test('top-up does not bypass freeze mode', async () => {
  let mode = 'free';
  let ready = [card('c1')];
  const active = [];
  const starts = [];
  const releases = [];
  const supervisor = new HiveSupervisor({
    repos: [REPO],
    ...ROLE_DEFAULTS,
    queenSession: { sessionId: 'queen-default' },
    now: () => T0,
    logger: false,
    readMode: async () => ({ mode }),
    listReady: async () => ready,
    listAll: async () => ready,
    activeRuns: () => active,
    runCard: async ({ card: task }) => {
      starts.push(task.id);
      active.push({ cardId: task.id, role: task.role });
      await new Promise((resolve) => { releases.push(resolve); });
      active.splice(0, active.length);
      return { state: 'done' };
    },
  });
  const first = supervisor.tick();
  for (let attempt = 0; attempt < 100 && starts.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.deepEqual(starts, ['c1']);
  mode = 'freeze';
  ready = [...ready, card('c2')];
  supervisor.wake(REPO);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(starts, ['c1'], 'freeze also stops the top-up path');
  for (const release of releases) release();
  await first;
});

test('resume immediately reconciles claims with resume semantics', async () => {
  const calls = [];
  const supervisor = new HiveSupervisor({
    repos: [REPO],
    ...ROLE_DEFAULTS,
    queenSession: { sessionId: 'queen-default' },
    claimAgent: 'dsh',
    now: () => T0,
    logger: false,
    listReady: async () => [],
    runCard: async () => ({ state: 'done' }),
    reconcileClaims: async (repo, options) => { calls.push({ repo, options }); return { checked: 0, done: [], reopened: [], leadReleased: [], foreignReleased: [], failed: [] }; },
  });
  supervisor.pause(REPO, 'temporary');
  supervisor.resume(REPO);
  await Promise.resolve();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.paused, false);
  assert.equal(calls[0].options.resume, true);
});

test('run-record heartbeat never counts as a live worker; only activeRuns does', () => {
  const repo = tempRepo();
  try {
    fs.mkdirSync(path.join(repo, '.hive', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hive', 'runs', 'c1.json'), JSON.stringify({ cardId: 'c1', status: 'running', heartbeat: 'ok' }));
    const supervisor = new HiveSupervisor({
      repos: [repo],
      ...ROLE_DEFAULTS,
      queenSession: { sessionId: 'queen-default' },
      activeRuns: () => [],
      logger: false,
      listReady: async () => [],
      runCard: async () => ({ state: 'done' }),
    });
    assert.deepEqual(supervisor.status().repos[0].workers, [], 'terminal/run heartbeat is not liveness');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('claim reconciliation runs on every tick, not only the first', async () => {
  let calls = 0;
  const supervisor = new HiveSupervisor({
    repos: [REPO],
    ...ROLE_DEFAULTS,
    queenSession: { sessionId: 'queen-default' },
    now: () => T0,
    logger: false,
    listReady: async () => [],
    listAll: async () => [],
    runCard: async () => ({ state: 'done' }),
    reconcileClaims: async () => {
      calls += 1;
      return { checked: 0, done: [], reopened: [], leadReleased: [], foreignReleased: [], failed: [] };
    },
  });
  await supervisor.tick();
  await supervisor.tick();
  assert.equal(calls, 2, 'reconciliation is per-tick');
});

test('an in-flight tick fills newly ready slots instead of waiting for a wake', async () => {
  let ready = [card('c1')];
  const active = [];
  const starts = [];
  const releases = [];
  const supervisor = new HiveSupervisor({
    repos: [REPO],
    ...ROLE_DEFAULTS,
    queenSession: { sessionId: 'queen-default' },
    now: () => T0,
    logger: false,
    listReady: async () => ready,
    listAll: async () => ready,
    activeRuns: () => active,
    runCard: async ({ card: task }) => {
      starts.push(task.id);
      active.push({ cardId: task.id, role: task.role });
      await new Promise((resolve) => { releases.push(resolve); });
      active.splice(0, active.length);
      return { state: 'done' };
    },
  });
  const first = supervisor.tick();
  for (let attempt = 0; attempt < 100 && starts.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.deepEqual(starts, ['c1']);
  ready = [...ready, card('c2')];
  await supervisor.tick();
  for (let attempt = 0; attempt < 100 && starts.length < 2; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.deepEqual(starts, ['c1', 'c2'], 'tick top-up dispatches new ready cards while the first drain is in flight');
  const status = supervisor.status().repos[0];
  assert.equal(status.readyCount, 2);
  assert.equal(status.workers.length, 2);
  assert.equal(status.queue.length, 1, 'the original in-flight item remains visible');
  for (const release of releases) release();
  await first;
});

test('a capacity rejection is retried by the next tick top-up', async () => {
  let ready = [card('c1')];
  const active = [];
  const attempts = [];
  const releases = [];
  const capacity = new Error('subagent limit reached');
  capacity.code = 'ACTIVATION_LIMIT_REACHED';
  capacity.capacity = true;
  const supervisor = new HiveSupervisor({
    repos: [REPO],
    ...ROLE_DEFAULTS,
    queenSession: { sessionId: 'queen-default' },
    now: () => T0,
    logger: false,
    listReady: async () => ready,
    listAll: async () => ready,
    activeRuns: () => active,
    runCard: async ({ card: task }) => {
      attempts.push(task.id);
      if (task.id === 'c2' && attempts.filter((id) => id === 'c2').length === 1) throw capacity;
      active.push({ cardId: task.id, role: task.role });
      await new Promise((resolve) => { releases.push(resolve); });
      active.splice(0, active.length);
      return { state: 'done' };
    },
  });
  const first = supervisor.tick();
  for (let attempt = 0; attempt < 100 && attempts.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  ready = [...ready, card('c2')];
  await supervisor.tick();
  for (let attempt = 0; attempt < 100 && attempts.filter((id) => id === 'c2').length < 1; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  await supervisor.tick();
  for (let attempt = 0; attempt < 100 && attempts.filter((id) => id === 'c2').length < 2; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(attempts.filter((id) => id === 'c2').length, 2, 'capacity rejection is retried');
  for (const release of releases) release();
  await first;
});

test('done claim conflicts are deferrable and never consume the auto-pause failure budget', async () => {
  const conflict = new Error('done claim conflict: task pending, not claimed');
  conflict.code = 'hive/done-claim-conflict';
  conflict.deferrable = true;
  const h = harness({
    ready: { [REPO]: [card('c1')] },
    runCard: async () => { throw conflict; },
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await h.supervisor.tick();
    h.advance(IDLE);
  }
  const status = h.status();
  assert.equal(status.paused, false, 'deferrable done conflicts must not auto-pause');
  assert.equal(status.consecutiveFailures, 0);
  assert.equal(status.resumeAvailable, false);
  assert.match(status.environmentError, /not claimed/);
});

test('runtime concurrency is separate from the persistent cap and clamps to it', () => {
  const repo = tempRepo();
  try {
    const supervisor = makePersistentSupervisor(repo);
    supervisor.setRoleLimits(repo, { coder: 5 }, { actor: 'panel', caller: 'http:op=limits', source: 'panel' });
    supervisor.setRuntimeLimits(repo, { coder: 2 }, { actor: 'queen', caller: 'hive_supervisor_control', reason: 'calm down' });
    let status = supervisor.status().repos.find((entry) => entry.repo === repo);
    assert.equal(status.roles.coder.limit, 2);
    assert.equal(status.roles.coder.source, 'runtime');
    assert.equal(status.limits.cap.coder, 5);
    assert.equal(status.limits.runtime.coder, 2);
    assert.equal(status.limits.effective.coder, 2);
    assert.equal(typeof status.limits.runtimeSince.coder, 'string');
    assert.equal(status.limits.difference.coder, 3);
    assert.equal(supervisor.status().repos.find((entry) => entry.repo === repo).lastConcurrencyChange.actor, 'queen');

    supervisor.setRuntimeLimits(repo, { coder: 4 }, { actor: 'queen' });
    assert.equal(supervisor.status().repos.find((entry) => entry.repo === repo).roles.coder.limit, 4);
    supervisor.setRuntimeLimits(repo, { coder: 5 }, { actor: 'queen' });
    assert.equal(supervisor.status().repos.find((entry) => entry.repo === repo).limits.runtimeSince.coder, undefined);
    assert.throws(() => supervisor.setRuntimeLimits(repo, { coder: 6 }, { actor: 'queen' }), /must be <= cap 5/);
    const rejected = fs.readFileSync(path.join(repo, '.hive', 'events.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line))
      .filter((event) => event.kind === 'concurrency_changed' && event.ok === false);
    assert.equal(rejected.length, 1);
    assert.match(rejected[0].error, /must be <= cap 5/);

    supervisor.setRoleLimits(repo, { coder: 3 }, { actor: 'panel' });
    status = supervisor.status().repos.find((entry) => entry.repo === repo);
    assert.equal(status.limits.cap.coder, 3);
    assert.equal(status.limits.runtime.coder, 3, 'a smaller human cap clamps runtime');
    assert.equal(status.roles.coder.limit, 3);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, '.hive', 'limits.json'), 'utf8')), { coder: 3 });

    const restarted = makePersistentSupervisor(repo);
    const restartedStatus = restarted.status().repos.find((entry) => entry.repo === repo);
    assert.equal(restartedStatus.limits.cap.coder, 3);
    assert.equal(restartedStatus.limits.runtime.coder, 3, 'runtime resets to cap after restart');
    assert.equal(restartedStatus.roles.coder.limit, 3);

    const events = fs.readFileSync(path.join(repo, '.hive', 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.ok(events.some((event) => event.kind === 'concurrency_changed'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('dispatch honours min(cap, runtime)', async () => {
  const starts = [];
  let releaseFirst;
  const h = harness({
    ready: { [REPO]: [card('c1'), card('c2'), card('c3')] },
    runCard: async ({ card: task }) => {
      starts.push(task.id);
      if (starts.length === 1) await new Promise((resolve) => { releaseFirst = resolve; });
      return { id: task.id, state: 'done' };
    },
  });
  h.supervisor.setRuntimeLimits(REPO, { coder: 1 }, { actor: 'queen' });
  const tick = h.supervisor.tick();
  for (let attempt = 0; attempt < 100 && starts.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.deepEqual(starts, ['c1'], 'runtime=1 allows one live coder');
  releaseFirst();
  await tick;
  assert.equal(starts.length, 3, 'completion refills the single slot');
});


const SYNC_JSON = path.join('.hive', 'sync.json');
function writeNodeSync(repo, config) {
  fs.mkdirSync(path.join(repo, '.hive'), { recursive: true });
  fs.writeFileSync(path.join(repo, SYNC_JSON), JSON.stringify(config, null, 2) + '\n');
}
function nodeOf(h, repo) {
  return (h.supervisor.status().repos.find((entry) => entry.repo === repo) || {}).node;
}

test('without sync.json the supervisor keeps local single-node behaviour', async () => {
  const repo = tempRepo();
  try {
    let syncCalls = 0;
    const h = harness({ repo, syncOnce: async () => { syncCalls += 1; } });
    await h.supervisor.tick();
    assert.equal(syncCalls, 0);
    assert.equal(nodeOf(h, repo), null);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a worker syncs once before every tick and reports node status', async () => {
  const repo = tempRepo();
  try {
    writeNodeSync(repo, { v: 1, role: 'worker', name: 'm2', remote: 'git@hub:panel.git' });
    const calls = [];
    const h = harness({
      repo,
      syncOnce: async (target) => { calls.push(target); },
      ready: { [repo]: [] },
      listClaimed: async () => [],
    });
    await h.supervisor.tick();
    assert.deepEqual(calls, [repo]);
    const node = nodeOf(h, repo);
    assert.equal(node.name, 'm2');
    assert.equal(node.role, 'worker');
    assert.equal(node.remote, 'git@hub:panel.git');
    assert.equal(node.online, true);
    assert.equal(typeof node.lastSyncAt, 'string');
    assert.equal(node.lastSyncError, null);
    assert.deepEqual(node.peers, []);
    await h.supervisor.tick();
    assert.equal(calls.length, 2, 'sync runs every tick');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a failed worker sync blocks new claims for that round', async () => {
  const repo = tempRepo();
  try {
    writeNodeSync(repo, { v: 1, role: 'worker', name: 'm3', remote: 'git@hub:panel.git' });
    const h = harness({
      repo,
      ready: { [repo]: [card('c1')] },
      listClaimed: async () => [],
      syncOnce: async () => { throw new Error('remote unreachable'); },
    });
    await h.supervisor.tick();
    assert.equal(h.runCards.length, 0, 'no new task is claimed while sync is down');
    assert.match(nodeOf(h, repo).lastSyncError, /remote unreachable/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('peers are derived from unexpired leases only', async () => {
  const repo = tempRepo();
  try {
    writeNodeSync(repo, { v: 1, role: 'hub', name: 'hub-1', remote: 'git@hub:panel.git' });
    const h = harness({
      repo,
      listClaimed: async () => [
        { id: 'task-live', owner: 'w1', claimedUntil: new Date(h.now() + 60_000).toISOString() },
        { id: 'task-dead', owner: 'w2', claimedUntil: new Date(h.now() - 60_000).toISOString() },
      ],
    });
    await h.supervisor.tick();
    const node = nodeOf(h, repo);
    assert.equal(node.role, 'hub');
    const live = node.peers.find((peer) => peer.name === 'w1');
    const dead = node.peers.find((peer) => peer.name === 'w2');
    assert.equal(live.online, true);
    assert.equal(live.task, 'task-live');
    assert.equal(typeof live.lastActivity, 'string');
    assert.equal(dead.online, false);
    assert.equal(dead.task, 'task-dead');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('no leases means no peers', async () => {
  const repo = tempRepo();
  try {
    writeNodeSync(repo, { v: 1, role: 'hub', name: 'hub-2', remote: 'git@hub:panel.git' });
    const h = harness({ repo, listClaimed: async () => [] });
    await h.supervisor.tick();
    assert.deepEqual(nodeOf(h, repo).peers, []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('status exposes cross-repo watches from the controller', async () => {
  const repo = tempRepo();
  try {
    const h = harness({ repo, watches: () => [{ name: 'backend', repo: '/x', ref: 'main', online: true }] });
    const status = h.supervisor.status().repos.find((entry) => entry.repo === repo);
    assert.deepEqual(status.watches, [{ name: 'backend', repo: '/x', ref: 'main', online: true }]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a round claims ready tasks in one batch call', async () => {
  const claimCalls = [];
  const h = harness({
    ready: { [REPO]: [card('c1'), card('c2'), card('c3')] },
    claimBatch: async (repo, cards) => {
      claimCalls.push(cards.map((entry) => entry.id));
      return new Set(cards.map((entry) => entry.id));
    },
  });
  await h.supervisor.tick();
  assert.equal(claimCalls.length, 1, 'one CAS batch per round');
  assert.deepEqual(claimCalls[0], ['c1', 'c2', 'c3']);
  assert.deepEqual(h.runCards.map((entry) => entry.id), ['c1', 'c2', 'c3']);
});

test('partial batch claim only dispatches the claimed ids', async () => {
  const h = harness({
    ready: { [REPO]: [card('c1'), card('c2'), card('c3')] },
    claimBatch: async () => new Set(['c1', 'c3']),
  });
  await h.supervisor.tick();
  assert.deepEqual(h.runCards.map((entry) => entry.id), ['c1', 'c3']);
});

test('a failed batch claim falls back to per-card dispatch without failing the round', async () => {
  const h = harness({
    ready: { [REPO]: [card('c1'), card('c2')] },
    claimBatch: async () => { throw new Error('claim-many unavailable'); },
  });
  const result = await h.supervisor.tick();
  assert.equal(result[0].error, undefined);
  assert.deepEqual(h.runCards.map((entry) => entry.id), ['c1', 'c2']);
});

test('a long coder task no longer blocks tester dispatch: background round + top-up', async () => {
  const ready = { [REPO]: [card('c1', 'coder')] };
  const starts = [];
  let release;
  const h = harness({
    ready,
    runCard: async ({ card: task }) => {
      starts.push(task.id);
      if (task.id === 'c1') await new Promise((resolve) => { release = resolve; });
      return { id: task.id, state: 'done' };
    },
  });
  await h.supervisor.tick();
  assert.deepEqual(starts, ['c1']);
  ready[REPO].push(card('t1', 'tester'));
  await h.supervisor.tick();
  for (let attempt = 0; attempt < 100 && !starts.includes('t1'); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.ok(starts.includes('t1'), 'tester runs while the coder worker is still alive');
  assert.equal(h.status().inFlight, true, 'the repository round remains open for top-ups');
  release();
});

test('a full coder capacity does not over-dispatch during top-up', async () => {
  const ready = { [REPO]: [card('c1', 'coder')] };
  const starts = [];
  let release;
  const h = harness({
    ready,
    roleConcurrency: { coder: 1, tester: 5 },
    runCard: async ({ card: task }) => {
      starts.push(task.id);
      await new Promise((resolve) => { release = release ?? resolve; });
      return { id: task.id, state: 'done' };
    },
  });
  await h.supervisor.tick();
  ready[REPO].push(card('c2', 'coder'));
  await h.supervisor.tick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(starts, ['c1'], 'coder cap=1 is respected by top-up');
  release();
});

test('top-up never dispatches the same task twice', async () => {
  const ready = { [REPO]: [card('c1', 'coder')] };
  const starts = [];
  let release;
  const h = harness({
    ready,
    runCard: async ({ card: task }) => {
      starts.push(task.id);
      await new Promise((resolve) => { release = release ?? resolve; });
      return { id: task.id, state: 'done' };
    },
  });
  await h.supervisor.tick();
  ready[REPO].push(card('c1', 'coder'), card('t1', 'tester'));
  await h.supervisor.tick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(starts.filter((id) => id === 'c1').length, 1);
  assert.ok(starts.includes('t1'));
  release();
});
