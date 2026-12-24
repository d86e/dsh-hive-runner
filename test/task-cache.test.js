import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TaskIndexCache, readyCacheKey } from '../lib/task-cache.js';

test('task index cache reuses one load per ref SHA and invalidates on SHA change', async () => {
  let sha = 'sha-a';
  let loads = 0;
  const cache = new TaskIndexCache({
    readSha: async () => sha,
    load: async () => { loads += 1; return [{ id: 'c1', state: 'pending' }]; },
  });
  const first = await cache.get('/repo');
  const second = await cache.get('/repo');
  assert.equal(loads, 1);
  assert.equal(first, second);
  sha = 'sha-b';
  await cache.get('/repo');
  assert.equal(loads, 2);
});

test('a missing tasks ref falls back without caching', async () => {
  let loads = 0;
  const cache = new TaskIndexCache({
    readSha: async () => null,
    load: async () => { loads += 1; return []; },
  });
  await cache.get('/repo');
  await cache.get('/repo');
  assert.equal(loads, 2);
  assert.equal(cache.stats.fallbacks, 2);
});

test('an unreadable git ref falls back to the loader', async () => {
  let loads = 0;
  const cache = new TaskIndexCache({
    readSha: async () => { throw new Error('not a git repo'); },
    load: async () => { loads += 1; return [{ id: 'c1' }]; },
  });
  const tasks = await cache.get('/repo');
  assert.equal(tasks.length, 1);
  assert.equal(loads, 1);
});


test('the ready cache key changes when freeze mode or role caps change', () => {
  assert.equal(readyCacheKey(null, '', ''), null);
  const base = readyCacheKey('tasks-sha', 'mode-a', 'coder=5,tester=5,worker=5');
  assert.notEqual(readyCacheKey('tasks-sha', 'mode-b', 'coder=5,tester=5,worker=5'), base);
  assert.notEqual(readyCacheKey('tasks-sha', 'mode-a', 'coder=0,tester=5,worker=5'), base);
  assert.equal(readyCacheKey('tasks-sha', 'mode-a', 'coder=5,tester=5,worker=5'), base);
});
