import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stablePage } from '../lib/pagination.js';

function task(id, at) {
  return { id, stateChangedAt: new Date(at).toISOString(), title: id };
}

test('stablePage keeps the page boundary when a newer task is inserted', () => {
  const base = [task('a', 1), task('b', 2), task('c', 3)];
  const first = stablePage(base, { limit: 2 });
  assert.deepEqual(first.items.map((item) => item.id), ['c', 'b']);
  assert.equal(first.hasMore, true);
  const withInsert = [task('x', 4), ...base];
  const second = stablePage(withInsert, { limit: 2, cursor: first.cursor });
  assert.deepEqual(second.items.map((item) => item.id), ['a'], 'insert before the cursor does not shift the page');
});

test('stablePage survives deleting a task before the cursor', () => {
  const base = [task('a', 1), task('b', 2), task('c', 3), task('d', 4)];
  const first = stablePage(base, { limit: 2 });
  assert.deepEqual(first.items.map((item) => item.id), ['d', 'c']);
  const withoutNewest = [base[0], base[1], base[2]];
  const second = stablePage(withoutNewest, { limit: 2, cursor: first.cursor });
  assert.deepEqual(second.items.map((item) => item.id), ['b', 'a']);
});
