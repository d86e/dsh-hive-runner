import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createHiveRunnerRoute, handleHiveRunnerRequest, HIVE_RUNNER_PATH } from '../lib/http.js';
import { HiveSupervisor } from '../lib/supervisor.js';

const REPO = '/repos/alpha';
const OTHER = '/repos/beta';

function makeSupervisor() {
  return new HiveSupervisor({
    repos: [REPO],
    intervalMs: 30_000,
    idleBackoffMs: 120_000,
    now: () => Date.parse('2026-12-04T00:00:00.000Z'),
    logger: false,
    listReady: async () => [],
    runCard: async ({ card }) => ({ id: card?.id, state: 'done' }),
  });
}

function call(supervisor, url, init) {
  return handleHiveRunnerRequest(new Request('http://127.0.0.1:59403' + url, init), supervisor);
}

test('GET ?op=status returns the supervisor and per-repository state', async () => {
  const supervisor = makeSupervisor();
  const response = await call(supervisor, HIVE_RUNNER_PATH + '?op=status');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.op, 'status');
  assert.equal(body.intervalMs, 30_000);
  assert.equal(body.idleBackoffMs, 120_000);
  assert.equal(body.roleConcurrency, null);
  assert.equal(body.capacityRetryMs, 2_000);
  assert.equal(body.repos.length, 1);
  const repo = body.repos[0];
  assert.equal(repo.repo, REPO);
  assert.equal(repo.state, 'idle');
  assert.equal(repo.inFlight, false);
  assert.equal(repo.paused, false);
  assert.deepEqual(repo.backlog, { queued: 0, inFlight: 0, completed: 0 });
});

test('POST ?op=pause pauses a repository; JSON body carries repo', async () => {
  const supervisor = makeSupervisor();
  const response = await call(supervisor, HIVE_RUNNER_PATH + '?op=pause', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo: REPO }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.repo.state, 'paused');
  assert.equal(body.repo.paused, true);
  assert.equal(body.repo.pausedBy, 'manual');
});

test('POST ?op=resume resumes via query parameter', async () => {
  const supervisor = makeSupervisor();
  supervisor.pause(REPO, 'hold');
  const response = await call(supervisor, HIVE_RUNNER_PATH + '?op=resume&repo=' + encodeURIComponent(REPO), {
    method: 'POST',
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.repo.paused, false);
  assert.equal(body.repo.state, 'idle');
});

test('unknown op is a 400 with a coded error', async () => {
  const supervisor = makeSupervisor();
  const response = await call(supervisor, HIVE_RUNNER_PATH + '?op=explode');
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'hive/unknown-op');
});

test('pause without a repo is a 400', async () => {
  const supervisor = makeSupervisor();
  const response = await call(supervisor, HIVE_RUNNER_PATH + '?op=pause', { method: 'POST' });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, 'hive/missing-repo');
});

test('pause of an unknown repo is a 404', async () => {
  const supervisor = makeSupervisor();
  const response = await call(supervisor, HIVE_RUNNER_PATH + '?op=pause&repo=' + encodeURIComponent(OTHER), {
    method: 'POST',
  });
  assert.equal(response.status, 404);
  const body = await response.json();
  assert.equal(body.error.code, 'hive/unknown-repo');
});

test('route descriptor matches the Connection exact Fetch contract', () => {
  const supervisor = makeSupervisor();
  const route = createHiveRunnerRoute(supervisor);
  assert.equal(route.path, '/api/hive-runner');
  assert.deepEqual(route.methods, ['GET', 'POST']);
  assert.equal(route.requestBody, 'buffered');
  assert.equal(typeof route.fetch, 'function');
});
