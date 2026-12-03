import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { normalizeRepoKey, resolveConfig } from '../lib/config.js';

const REPO = path.resolve('/repos/alpha');

test('defaults match the documented supervisor timing', () => {
  const config = resolveConfig({});
  assert.deepEqual(config.repos, []);
  assert.equal(config.intervalMs, 30_000);
  assert.equal(config.idleBackoffMs, 120_000);
  assert.equal(config.maxConcurrentRepos, 2);
  assert.equal(config.maxConsecutiveFailures, 3);
  assert.equal(config.autoDiscover, false);
  assert.deepEqual(config.paused, []);
  assert.equal(config.concurrency, 3);
  assert.equal(config.agent, 'dsh');
  assert.equal(config.ttl, '5m');
  assert.equal(config.provider, 'spawn');
  assert.equal(config.tasksBin, process.env.HIVE_TASKS_BIN || 'hive-tasks');
  assert.equal(config.gitBin, 'git');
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
