import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import {
  DEFAULT_CAPACITY_RETRY_MS,
  DEFAULT_CARD_TIMEOUT_MS,
  DEFAULT_DEFAULT_ROLE_CONCURRENCY,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HEARTBEAT_WARN_MS,
  DEFAULT_ROLE_CONCURRENCY,
  normalizeRepoKey,
  resolveConfig,
  roleLimitForRepo,
  roleNamesForRepo,
} from '../lib/config.js';

const REPO = path.resolve('/repos/alpha');
const OTHER = path.resolve('/repos/beta');

test('defaults match the documented supervisor configuration', () => {
  const config = resolveConfig({});
  assert.deepEqual(config.repos, []);
  assert.equal(config.intervalMs, 30_000);
  assert.equal(config.idleBackoffMs, 120_000);
  assert.equal(config.maxConcurrentRepos, 2);
  assert.equal(config.maxConsecutiveFailures, 3);
  assert.equal(config.autoDiscover, false);
  assert.deepEqual(config.paused, []);
  // Five live workers per role by default.
  assert.deepEqual(config.roleConcurrency, { coder: 5, tester: 5, worker: 5 });
  assert.deepEqual(config.roleConcurrency, DEFAULT_ROLE_CONCURRENCY);
  assert.equal(config.defaultRoleConcurrency, 5);
  assert.equal(config.defaultRoleConcurrency, DEFAULT_DEFAULT_ROLE_CONCURRENCY);
  assert.deepEqual(config.repoRoleConcurrency, {});
  assert.equal(config.capacityRetryMs, 2_000);
  assert.equal(config.capacityRetryMs, DEFAULT_CAPACITY_RETRY_MS);
  assert.equal(config.cardTimeoutMs, 30 * 60_000);
  assert.equal(config.cardTimeoutMs, DEFAULT_CARD_TIMEOUT_MS);
  assert.equal(config.heartbeatWarnMs, 5 * 60_000);
  assert.equal(config.heartbeatWarnMs, DEFAULT_HEARTBEAT_WARN_MS);
  assert.equal(config.heartbeatIntervalMs, 30_000);
  assert.equal(config.heartbeatIntervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS);
  assert.equal(config.patrolIntervalMs, 5_000);
  assert.equal(config.checkpointDrainMs, 10 * 60_000);
  assert.equal(config.checkpointIdleMs, 10 * 60_000);
  assert.equal(config.agent, 'dsh');
  assert.equal(config.ttl, '20m');
  assert.equal(config.provider, 'spawn');
  assert.equal(config.tasksBin, process.env.HIVE_TASKS_BIN || 'hive-tasks');
  assert.equal(config.gitBin, 'git');
});

test('patrolMs is accepted as a legacy alias for patrolIntervalMs', () => {
  const config = resolveConfig({ patrolMs: 12_000 });
  assert.equal(config.patrolIntervalMs, 12_000);
  assert.equal(config.patrolMs, 12_000);
});

test('roleConcurrency supports global role caps and absolute-repo overrides', () => {
  const config = resolveConfig({
    roleConcurrency: {
      coder: 9,
      tester: 0,
      queen: 3,
      [OTHER]: { coder: 1, queen: 0 },
    },
  });
  // Global caps are merged over the package default; unlisted roles stay out.
  assert.deepEqual(config.roleConcurrency, { coder: 9, tester: 0, queen: 3, worker: 5 });
  assert.deepEqual(config.repoRoleConcurrency, { [OTHER]: { coder: 1, queen: 0 } });

  // Repo override > global role entry > defaultRoleConcurrency.
  assert.equal(roleLimitForRepo(config, OTHER, 'coder'), 1);
  assert.equal(roleLimitForRepo(config, OTHER, 'queen'), 0);
  assert.equal(roleLimitForRepo(config, OTHER, 'tester'), 0);
  assert.equal(roleLimitForRepo(config, OTHER, 'reviewer'), 5); // fallback default
  assert.equal(roleLimitForRepo(config, REPO, 'coder'), 9);
  assert.equal(roleLimitForRepo(config, REPO, 'queen'), 3);
  assert.equal(roleLimitForRepo(config, REPO, 'reviewer'), 5);
});

test('defaultRoleConcurrency is the finite fallback for unlisted roles', () => {
  const config = resolveConfig({ roleConcurrency: { coder: 2 }, defaultRoleConcurrency: 3 });
  assert.equal(roleLimitForRepo(config, REPO, 'coder'), 2);
  assert.equal(roleLimitForRepo(config, REPO, 'reviewer'), 3);
  assert.equal(roleLimitForRepo(resolveConfig({}), REPO, 'reviewer'), 5);
});

test('roleConcurrency and defaultRoleConcurrency are validated', () => {
  for (const value of [{ coder: -1 }, { coder: 1.5 }, { coder: 1000 }, { coder: '2' }]) {
    assert.throws(() => resolveConfig({ roleConcurrency: value }), /integer in 0\.\.999/);
  }
  assert.throws(() => resolveConfig({ roleConcurrency: { 'bad role': 1 } }), /role name or an absolute repository path/);
  assert.throws(() => resolveConfig({ roleConcurrency: { 'relative/repo': {} } }), /role name or an absolute repository path/);
  assert.throws(() => resolveConfig({ roleConcurrency: [1, 2] }), /roleConcurrency must be/);
  assert.throws(() => resolveConfig({ roleConcurrency: { [REPO]: { coder: -1 } } }), /integer in 0\.\.999/);
  assert.throws(() => resolveConfig({ roleConcurrency: { [REPO]: 5 } }), /must be an object/);
  assert.throws(() => resolveConfig({ defaultRoleConcurrency: -1 }), /defaultRoleConcurrency/);
  assert.throws(() => resolveConfig({ defaultRoleConcurrency: 1000 }), /defaultRoleConcurrency/);
});

test('roleNamesForRepo merges global roles, repo override keys and observed roles', () => {
  const config = resolveConfig({
    roleConcurrency: { coder: 2, [REPO]: { reviewer: 1 } },
  });
  assert.deepEqual(roleNamesForRepo(config, REPO).sort(), ['coder', 'reviewer', 'tester', 'worker']);
  assert.deepEqual(roleNamesForRepo(config, REPO, ['queen']).sort(), ['coder', 'queen', 'reviewer', 'tester', 'worker']);
});

test('repositories and paused entries must be absolute and are de-duplicated', () => {
  const config = resolveConfig({ repos: [REPO, REPO], paused: [REPO] });
  assert.deepEqual(config.repos, [REPO]);
  assert.deepEqual(config.paused, [REPO]);
  assert.throws(() => resolveConfig({ repos: ['relative/repo'] }), /must be absolute/);
  assert.throws(() => resolveConfig({ paused: ['oops'] }), /must be absolute/);
});

test('numeric and identity config is validated', () => {
  assert.throws(() => resolveConfig({ intervalMs: 0 }), /positive number/);
  assert.throws(() => resolveConfig({ idleBackoffMs: -1 }), /positive number/);
  assert.throws(() => resolveConfig({ maxConcurrentRepos: 1.5 }), /positive integer/);
  assert.throws(() => resolveConfig({ maxConsecutiveFailures: 0 }), /positive integer/);
  assert.throws(() => resolveConfig({ discoverDepth: 99 }), /<= 8/);
  assert.throws(() => resolveConfig({ cardTimeoutMs: 0 }), /positive number/);
  assert.throws(() => resolveConfig({ heartbeatWarnMs: -1 }), /positive number/);
  assert.throws(() => resolveConfig({ agent: 'not a safe agent' }), /safe identity/);
  assert.throws(() => resolveConfig({ ttl: '5 minutes' }), /ttl must look like/);
  assert.throws(() => resolveConfig({ autoDiscover: 'yes' }), /boolean/);
});

test('autoDiscover falls back to the parents of configured repositories', () => {
  const config = resolveConfig({ repos: [REPO], autoDiscover: true });
  assert.deepEqual(config.discoverRoots, [path.dirname(REPO)]);
  const explicit = resolveConfig({ autoDiscover: true, discoverRoots: [path.resolve('/scan')] });
  assert.deepEqual(explicit.discoverRoots, [path.resolve('/scan')]);
});

test('HIVE_TASKS_BIN and HIVE_BIN override the PATH defaults', () => {
  const previousTasks = process.env.HIVE_TASKS_BIN;
  const previousHive = process.env.HIVE_BIN;
  process.env.HIVE_TASKS_BIN = '/opt/hive/bin/hive-tasks';
  process.env.HIVE_BIN = '/opt/hive/bin/hive';
  try {
    const config = resolveConfig({});
    assert.equal(config.tasksBin, '/opt/hive/bin/hive-tasks');
    assert.equal(config.hiveBin, '/opt/hive/bin/hive');
    const explicit = resolveConfig({ tasksBin: '/custom/tasks' });
    assert.equal(explicit.tasksBin, '/custom/tasks');
  } finally {
    if (previousTasks === undefined) delete process.env.HIVE_TASKS_BIN;
    else process.env.HIVE_TASKS_BIN = previousTasks;
    if (previousHive === undefined) delete process.env.HIVE_BIN;
    else process.env.HIVE_BIN = previousHive;
  }
});

test('normalizeRepoKey resolves and normalizes keys', () => {
  assert.equal(normalizeRepoKey('/a/b/../c'), path.normalize('/a/b/../c'));
  assert.equal(normalizeRepoKey('relative'), path.resolve('relative'));
  assert.throws(() => normalizeRepoKey(''), /non-empty/);
});

test('cardTimeoutMs can be overridden explicitly', () => {
  assert.equal(resolveConfig({ cardTimeoutMs: 1_234_567 }).cardTimeoutMs, 1_234_567);
});
test('lessonPromptLimit defaults to 3 and can be configured', () => {
  assert.equal(resolveConfig({}).lessonPromptLimit, 3);
  assert.equal(resolveConfig({ lessonPromptLimit: 1 }).lessonPromptLimit, 1);
});
test('workerEffort defaults to low and can be configured', () => {
  assert.equal(resolveConfig({}).workerEffort, 'low');
  assert.equal(resolveConfig({ workerEffort: 'medium' }).workerEffort, 'medium');
});
