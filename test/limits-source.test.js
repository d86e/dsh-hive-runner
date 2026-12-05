import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RepoLimits } from '../lib/limits.js';
import { drainQueue } from '../lib/queue.js';
import { HiveSupervisor } from '../lib/supervisor.js';

const T0 = Date.parse('2026-12-05T00:00:00.000Z');
const ROLE_DEFAULTS = { roleConcurrency: { coder: 5, tester: 5 }, repoRoleConcurrency: {}, defaultRoleConcurrency: 5 };

function tempRepo(limits) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-limits-'));
  fs.mkdirSync(path.join(repo, '.hive'), { recursive: true });
  if (limits !== undefined) fs.writeFileSync(path.join(repo, '.hive', 'limits.json'), JSON.stringify(limits) + '\n');
  return repo;
}

test('a task role undefined in roles.yaml gets its limit from limits.json and reports the source', () => {
  const repo = tempRepo({ worker: 20 });
  try {
    const limits = new RepoLimits({ ...ROLE_DEFAULTS });
    assert.equal(limits.limitFor(repo, 'worker'), 20);
    assert.equal(limits.sourceFor(repo, 'worker'), 'limits.json');
    assert.ok(limits.rolesFor(repo, []).includes('worker'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('an unset task role falls back to defaultRoleConcurrency and reports default', () => {
  const repo = tempRepo(undefined);
  try {
    const limits = new RepoLimits({ ...ROLE_DEFAULTS, defaultRoleConcurrency: 3 });
    assert.equal(limits.limitFor(repo, 'worker'), 3);
    assert.equal(limits.sourceFor(repo, 'worker'), 'default');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a configured role reports config as its limit source', () => {
  const repo = tempRepo(undefined);
  try {
    const limits = new RepoLimits({ ...ROLE_DEFAULTS });
    assert.equal(limits.limitFor(repo, 'coder'), 5);
    assert.equal(limits.sourceFor(repo, 'coder'), 'config');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('status exposes board-only task roles with their limit and source', async () => {
  const repo = tempRepo({ worker: 20 });
  try {
    const limits = new RepoLimits({ ...ROLE_DEFAULTS });
    const supervisor = new HiveSupervisor({
      repos: [repo],
      ...ROLE_DEFAULTS,
      limits,
      queenSession: { sessionId: 'queen-default' },
      now: () => T0,
      logger: false,
      listReady: async () => [],
      listAll: async () => [{ id: 'task-d626', state: 'pending', role: 'worker', title: 'Worker task' }],
      runCard: async () => ({ state: 'done' }),
    });
    await supervisor.filterDispatchable(repo, [], {});
    const status = supervisor.status().repos[0];
    assert.ok(status.taskRoles.includes('worker'));
    assert.equal(status.roles.worker.limit, 20);
    assert.equal(status.roles.worker.source, 'limits.json');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('limits.json worker=20 allows up to 20 live workers', async () => {
  const repo = tempRepo({ worker: 20 });
  try {
    const limits = new RepoLimits({ ...ROLE_DEFAULTS });
    const cards = Array.from({ length: 25 }, (_, index) => ({ id: 'worker-' + String(index + 1), role: 'worker' }));
    const observed = [];
    await drainQueue({
      queue: cards.map((card) => ({ role: card.role, card, claimed: false })),
      roleNames: limits.rolesFor(repo, ['worker']),
      limitFor: (role) => limits.limitFor(repo, role),
      onState: (snapshot) => observed.push(snapshot),
      runCard: async () => ({ state: 'done' }),
    });
    const workerStates = observed.map((snapshot) => snapshot.roles.worker).filter(Boolean);
    assert.equal(Math.max(...workerStates.map((role) => role.live)), 20);
    assert.ok(workerStates.some((role) => role.queued > 0), 'cards beyond the limit stay queued');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
test('a new ready card wakes an idle repository instead of waiting for the idle backoff', async () => {
  const repo = tempRepo(undefined);
  try {
    let ready = [];
    const runCards = [];
    const supervisor = new HiveSupervisor({
      repos: [repo],
      ...ROLE_DEFAULTS,
      queenSession: { sessionId: 'queen-default' },
      intervalMs: 30_000,
      idleBackoffMs: 120_000,
      now: () => T0,
      logger: false,
      listReady: async () => ready,
      runCard: async ({ card }) => { runCards.push(card.id); return { state: 'done' }; },
    });
    await supervisor.tick();
    assert.equal(supervisor.status().repos[0].state, 'backoff');
    ready = [{ id: 'task-d626', role: 'worker', title: 'Worker task' }];
    assert.equal(supervisor.wake(repo), true);
    for (let attempt = 0; attempt < 100 && runCards.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.deepEqual(runCards, ['task-d626']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
test('an undefined role on a card dispatches with the default adapter/limit', async () => {
  const repo = tempRepo(undefined);
  try {
    const runCards = [];
    const supervisor = new HiveSupervisor({
      repos: [repo],
      ...ROLE_DEFAULTS,
      defaultRoleConcurrency: 5,
      queenSession: { sessionId: 'queen-default' },
      now: () => T0,
      logger: false,
      listReady: async () => [{ id: 'task-d626', role: 'worker', title: 'Worker task' }],
      runCard: async ({ card }) => { runCards.push(card.id); return { state: 'done' }; },
    });
    await supervisor.tick();
    assert.deepEqual(runCards, ['task-d626']);
    const status = supervisor.status().repos[0];
    assert.equal(status.roles.worker.limit, 5);
    assert.equal(status.roles.worker.source, 'default');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
test('an in-flight worker batch does not block coder cards from top-up dispatch', async () => {
  const repo = tempRepo({ worker: 20, coder: 20 });
  try {
    const limits = new RepoLimits({ ...ROLE_DEFAULTS, defaultRoleConcurrency: 5 });
    const starts = [];
    const active = [];
    const gates = new Map();
    const release = () => { for (const resolve of gates.values()) resolve(); gates.clear(); };
    const supervisor = new HiveSupervisor({
      repos: [repo],
      ...ROLE_DEFAULTS,
      defaultRoleConcurrency: 5,
      limits,
      queenSession: { sessionId: 'queen-default' },
      intervalMs: 30_000,
      idleBackoffMs: 120_000,
      now: () => T0,
      logger: false,
      activeRuns: () => [...active],
      listReady: async () => ready,
      runCard: async ({ card }) => {
        starts.push(card.id);
        const descriptor = { cardId: card.id, role: card.role, sessionId: 'session-' + card.id };
        active.push(descriptor);
        try {
          await new Promise((resolve) => gates.set(card.id, resolve));
          return { state: 'done' };
        } finally {
          const index = active.indexOf(descriptor);
          if (index >= 0) active.splice(index, 1);
        }
      },
    });
    let ready = Array.from({ length: 5 }, (_, index) => ({ id: 'worker-' + String(index + 1), role: 'worker', title: 'W' }));
    const tickPromise = supervisor.tick();
    for (let attempt = 0; attempt < 200 && starts.length < 5; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(starts.length, 5, 'worker batch is running');

    ready = [
      ...ready,
      ...Array.from({ length: 6 }, (_, index) => ({ id: 'coder-' + String(index + 1), role: 'coder', title: 'C' })),
    ];
    supervisor.wake(repo);
    for (let attempt = 0; attempt < 500 && starts.length < 11; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(starts.filter((id) => id.startsWith('coder-')).length, 6, 'all coder cards top up while workers run');
    assert.equal(supervisor.status().repos[0].roles.coder.live, 6);
    release();
    await tickPromise;
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
test('restarting with a preset limits file never rewrites it and keeps the persisted caps', async () => {
  const repo = tempRepo({ coder: 20, worker: 20 });
  const file = path.join(repo, '.hive', 'limits.json');
  const before = fs.readFileSync(file, 'utf8');
  try {
    const limits = new RepoLimits({ roleConcurrency: { coder: 1, worker: 1 }, defaultRoleConcurrency: 1 });
    const supervisor = new HiveSupervisor({
      repos: [repo],
      roleConcurrency: { coder: 1, worker: 1 },
      defaultRoleConcurrency: 1,
      limits,
      queenSession: { sessionId: 'queen-default' },
      now: () => T0,
      logger: false,
      listReady: async () => [],
      recoverOrphans: async () => ({ orphans: [], recovered: [], failed: [] }),
      listAll: async () => [],
      runCard: async () => ({ state: 'skipped' }),
    });
    await supervisor.tick();
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'startup tick must not rewrite limits.json');
    const status = supervisor.status().repos[0];
    assert.equal(status.roles.coder.limit, 20);
    assert.equal(status.roles.worker.limit, 20);
    assert.equal(status.roles.coder.source, 'limits.json');
    assert.equal(status.roles.worker.source, 'limits.json');
    assert.equal(limits.fileLimits(repo).coder, 20);
    assert.equal(limits.fileLimits(repo).worker, 20);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
