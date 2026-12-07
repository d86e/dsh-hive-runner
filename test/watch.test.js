import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWatchController, readWatchConfig } from '../lib/watch.js';

function localRepo(watches) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-watch-'));
  fs.mkdirSync(path.join(repo, '.hive'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hive', 'watch.json'), JSON.stringify({ watches }, null, 2) + '\n');
  return repo;
}

function watch(overrides = {}) {
  return { name: 'backend', repo: '/remote/backend', ref: 'main', paths: ['openapi.yaml'], createTasks: true, ...overrides };
}

test('watch.json parses normalized entries and ignores invalid ones', () => {
  const repo = localRepo([watch(), { name: 'bad' }]);
  try {
    const watches = readWatchConfig(repo);
    assert.equal(watches.length, 1);
    assert.equal(watches[0].name, 'backend');
    assert.equal(watches[0].createTasks, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('the first snapshot is a baseline and does not trigger', async () => {
  const repo = localRepo([watch()]);
  try {
    const events = [];
    const tasks = [];
    const snapshots = [{ files: { 'openapi.yaml': 'sha-a' }, gateGreen: true }];
    const controller = createWatchController({
      listRepos: () => [repo],
      readSnapshot: async () => snapshots.shift(),
      appendEvent: (target, event) => events.push({ target, event }),
      addTask: async (target, task) => { tasks.push({ target, task }); return { id: 'w-1' }; },
      now: () => 1000,
    });
    await controller.tick();
    assert.equal(events.length, 0);
    assert.equal(tasks.length, 0);
    assert.equal(controller.status(repo).length, 1);
    assert.equal(controller.status(repo)[0].gateGreen, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a changed file on a green target writes an event and creates an adapter task', async () => {
  const repo = localRepo([watch()]);
  try {
    const events = [];
    const tasks = [];
    const snapshots = [
      { files: { 'openapi.yaml': 'sha-a' }, gateGreen: true },
      { files: { 'openapi.yaml': 'sha-b' }, gateGreen: true },
    ];
    const controller = createWatchController({
      listRepos: () => [repo],
      readSnapshot: async () => snapshots.shift(),
      appendEvent: (target, event) => events.push({ target, event }),
      addTask: async (target, task) => { tasks.push({ target, task }); return { id: 'w-1' }; },
      now: () => 1000,
    });
    await controller.tick();
    await controller.tick();
    assert.equal(events.length, 1);
    assert.equal(events[0].target, repo);
    assert.equal(events[0].event.kind, 'cross_repo_change');
    assert.equal(events[0].event.path, 'openapi.yaml');
    assert.equal(events[0].event.oldSha, 'sha-a');
    assert.equal(events[0].event.newSha, 'sha-b');
    assert.equal(events[0].event.gate, true);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].target, repo);
    assert.equal(tasks[0].task.title, '适配 /remote/backend 契约变更：openapi.yaml');
    assert.equal(tasks[0].task.role, 'coder');
    assert.deepEqual(tasks[0].task.scope, ['openapi.yaml']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a non-green target does not trigger until it becomes green', async () => {
  const repo = localRepo([watch()]);
  try {
    const events = [];
    const snapshots = [
      { files: { 'openapi.yaml': 'sha-a' }, gateGreen: true },
      { files: { 'openapi.yaml': 'sha-b' }, gateGreen: false },
      { files: { 'openapi.yaml': 'sha-b' }, gateGreen: true },
    ];
    const controller = createWatchController({
      listRepos: () => [repo],
      readSnapshot: async () => snapshots.shift(),
      appendEvent: (target, event) => events.push(event),
      addTask: async () => null,
      now: () => 1000,
    });
    await controller.tick();
    await controller.tick();
    assert.equal(events.length, 0, 'non-green target is silent');
    await controller.tick();
    assert.equal(events.length, 1, 'the pending change fires once green');
    assert.equal(events[0].oldSha, 'sha-a');
    assert.equal(events[0].newSha, 'sha-b');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('the same (repo,path,newSha) is emitted only once', async () => {
  const repo = localRepo([watch()]);
  try {
    const events = [];
    const tasks = [];
    const snapshots = [
      { files: { 'openapi.yaml': 'sha-a' }, gateGreen: true },
      { files: { 'openapi.yaml': 'sha-b' }, gateGreen: true },
      { files: { 'openapi.yaml': 'sha-b' }, gateGreen: true },
    ];
    const controller = createWatchController({
      listRepos: () => [repo],
      readSnapshot: async () => snapshots.shift(),
      appendEvent: (target, event) => events.push(event),
      addTask: async (target, task) => { tasks.push(task); return { id: 'w-1' }; },
      now: () => 1000,
    });
    await controller.tick();
    await controller.tick();
    await controller.tick();
    assert.equal(events.length, 1);
    assert.equal(tasks.length, 1, 'the same (repo,path,newSha) is not duplicated');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('createTasks=false writes the event but creates no task', async () => {
  const repo = localRepo([watch({ createTasks: false })]);
  try {
    const events = [];
    const tasks = [];
    const snapshots = [
      { files: { 'openapi.yaml': 'sha-a' }, gateGreen: true },
      { files: { 'openapi.yaml': 'sha-b' }, gateGreen: true },
    ];
    const controller = createWatchController({
      listRepos: () => [repo],
      readSnapshot: async () => snapshots.shift(),
      appendEvent: (target, event) => events.push(event),
      addTask: async (target, task) => { tasks.push(task); return { id: 'w-1' }; },
      now: () => 1000,
    });
    await controller.tick();
    await controller.tick();
    assert.equal(events.length, 1);
    assert.equal(tasks.length, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('an unreachable target backs off without throwing', async () => {
  const repo = localRepo([watch()]);
  try {
    let calls = 0;
    let clock = 1000;
    const controller = createWatchController({
      listRepos: () => [repo],
      readSnapshot: async () => { calls += 1; throw new Error('remote unreachable'); },
      appendEvent: () => {},
      addTask: async () => null,
      now: () => clock,
      backoffMs: 5000,
    });
    await controller.tick();
    assert.equal(calls, 1);
    const status = controller.status(repo)[0];
    assert.match(status.lastError, /remote unreachable/);
    assert.notEqual(status.nextRetryAt, null);
    await controller.tick();
    assert.equal(calls, 1, 'backoff suppresses immediate retry');
    clock += 6000;
    await controller.tick();
    assert.equal(calls, 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
