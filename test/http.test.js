import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHiveRunnerRoute, handleHiveRunnerRequest, HIVE_RUNNER_PATH } from '../lib/http.js';
import { LIMITS_FILE } from '../lib/limits.js';
import { HiveSupervisor } from '../lib/supervisor.js';

const REPO = '/repos/alpha';
const OTHER = '/repos/beta';
const ROLE_DEFAULTS = { roleConcurrency: { coder: 5, tester: 5 }, repoRoleConcurrency: {}, defaultRoleConcurrency: 5 };

/** In-memory limits store: HTTP tests do not need real files. */
function memoryLimits(initial = { coder: 5, tester: 5 }) {
  const files = new Map();
  return {
    rolesFor(repo, extra = []) {
      return [...new Set([...Object.keys(initial), ...Object.keys(files.get(repo) ?? {}), ...extra])];
    },
    limitFor(repo, role) {
      return files.get(repo)?.[role] ?? initial[role] ?? 5;
    },
    refresh() {
      return { limits: {}, error: null };
    },
    errorFor() {
      return null;
    },
    write(repo, roleLimits) {
      files.set(repo, { ...(files.get(repo) ?? {}), ...roleLimits });
      return files.get(repo);
    },
  };
}

function makeSupervisor(options = {}) {
  return new HiveSupervisor({
    repos: [options.repo ?? REPO],
    ...ROLE_DEFAULTS,
    limits: options.limits ?? memoryLimits(),
    now: () => Date.parse('2026-12-04T00:00:00.000Z'),
    logger: false,
    listReady: async () => [],
    runCard: async ({ card }) => ({ id: card?.id, state: 'done' }),
  });
}

function call(supervisor, url, init) {
  return handleHiveRunnerRequest(new Request('http://127.0.0.1:59403' + url, init), supervisor);
}

test('GET ?op=status returns the supervisor, per-repository and per-role state', async () => {
  const supervisor = makeSupervisor();
  const response = await call(supervisor, HIVE_RUNNER_PATH + '?op=status');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.op, 'status');
  assert.equal(body.intervalMs, 30_000);
  assert.equal(body.idleBackoffMs, 120_000);
  assert.deepEqual(body.roleConcurrency, { coder: 5, tester: 5 });
  assert.equal(body.defaultRoleConcurrency, 5);
  assert.equal(body.capacityRetryMs, 2_000);
  assert.equal(body.repos.length, 1);
  const repo = body.repos[0];
  assert.equal(repo.repo, REPO);
  assert.equal(repo.state, 'idle');
  assert.equal(repo.paused, false);
  assert.equal(body.queenSessionId, null);
  assert.equal(body.waiting, 'no-queen-session');
  assert.equal(repo.waiting, 'no-queen-session');
  assert.deepEqual(repo.roles.coder, { limit: 5, live: 0, queued: 0, source: 'default' });
  assert.deepEqual(repo.backlog, { queued: 0, inFlight: 0, completed: 0 });
});

test('POST ?op=queen registers the queen session and clears waiting', async () => {
  const supervisor = makeSupervisor();
  const response = await call(supervisor, HIVE_RUNNER_PATH + '?op=queen', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'queen-session-1' }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.op, 'queen');
  assert.equal(body.queenSessionId, 'queen-session-1');
  assert.equal(body.waiting, null);

  const status = await call(supervisor, HIVE_RUNNER_PATH + '?op=status');
  const snapshot = await status.json();
  assert.equal(snapshot.queenSessionId, 'queen-session-1');
  assert.equal(snapshot.waiting, null);
});

test('POST ?op=queen requires a sessionId', async () => {
  const supervisor = makeSupervisor();
  const missing = await call(supervisor, HIVE_RUNNER_PATH + '?op=queen', { method: 'POST' });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error.code, 'hive/missing-session-id');

  const wrongMethod = await call(supervisor, HIVE_RUNNER_PATH + '?op=queen&sessionId=x');
  assert.equal(wrongMethod.status, 405);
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
  assert.equal(body.repo.state, 'paused');
  assert.equal(body.repo.paused, true);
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
});

test('unknown op is a 400 with a coded error', async () => {
  const response = await call(makeSupervisor(), HIVE_RUNNER_PATH + '?op=explode');
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, 'hive/unknown-op');
});

test('pause without a repo is a 400 and an unknown repo is a 404', async () => {
  const supervisor = makeSupervisor();
  const missing = await call(supervisor, HIVE_RUNNER_PATH + '?op=pause', { method: 'POST' });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error.code, 'hive/missing-repo');

  const unknown = await call(supervisor, HIVE_RUNNER_PATH + '?op=pause&repo=' + encodeURIComponent(OTHER), {
    method: 'POST',
  });
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error.code, 'hive/unknown-repo');
});

test('POST ?op=limits applies role limits immediately and returns the new state', async () => {
  const supervisor = makeSupervisor();
  const response = await call(supervisor, HIVE_RUNNER_PATH + '?op=limits', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo: REPO, roleLimits: { coder: 1, tester: 0 } }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.op, 'limits');
  assert.deepEqual(body.repo.roles.coder, { limit: 1, live: 0, queued: 0, source: 'default' });
  assert.deepEqual(body.repo.roles.tester, { limit: 0, live: 0, queued: 0, source: 'default' });
});

test('op=limits persists to <repo>/.hive/limits.json and is restored on restart', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-http-'));
  try {
    const supervisor = new HiveSupervisor({
      repos: [repo],
      ...ROLE_DEFAULTS,
      now: () => Date.parse('2026-12-04T00:00:00.000Z'),
      logger: false,
      listReady: async () => [],
      runCard: async () => ({ state: 'skipped' }),
    });
    const response = await call(supervisor, HIVE_RUNNER_PATH + '?op=limits', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo, roleLimits: { coder: 2 } }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, LIMITS_FILE), 'utf8')), { coder: 2 });

    const restarted = new HiveSupervisor({
      repos: [repo],
      ...ROLE_DEFAULTS,
      now: () => Date.parse('2026-12-04T00:00:00.000Z'),
      logger: false,
      listReady: async () => [],
      runCard: async () => ({ state: 'skipped' }),
    });
    assert.equal(restarted.status().repos[0].roles.coder.limit, 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('op=limits rejects malformed values with a 400', async () => {
  const supervisor = makeSupervisor();
  const post = (body) => call(supervisor, HIVE_RUNNER_PATH + '?op=limits', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  for (const roleLimits of [
    { coder: -1 },
    { coder: 1000 },
    { coder: 1.5 },
    { 'bad role': 1 },
    { coder: '2' },
    [1, 2],
    null,
  ]) {
    const response = await post({ repo: REPO, roleLimits });
    assert.equal(response.status, 400, 'roleLimits ' + JSON.stringify(roleLimits));
    assert.equal((await response.json()).error.code, 'hive/invalid-role-limits');
  }

  const missing = await post({ repo: REPO });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error.code, 'hive/invalid-role-limits');

  const unknown = await post({ repo: OTHER, roleLimits: { coder: 1 } });
  assert.equal(unknown.status, 404);
});

test('op=limits requires POST', async () => {
  const response = await call(makeSupervisor(), HIVE_RUNNER_PATH + '?op=limits&repo=' + encodeURIComponent(REPO));
  assert.equal(response.status, 405);
  assert.equal((await response.json()).error.code, 'hive/method-not-allowed');
});

test('route descriptor matches the Connection exact Fetch contract', () => {
  const route = createHiveRunnerRoute(makeSupervisor());
  assert.equal(route.path, '/api/hive-runner');
  assert.deepEqual(route.methods, ['GET', 'POST']);
  assert.equal(route.requestBody, 'buffered');
  assert.equal(typeof route.fetch, 'function');
});

/** An in-memory anomaly feed double for the route tests. */
function memoryFeed() {
  const items = [
    { id: 'anomaly-1', kind: 'card-failed', repo: REPO, cardId: 'a-1', count: 1, deliveredAt: null },
    { id: 'anomaly-2', kind: 'auto-paused', repo: REPO, cardId: null, count: 1, deliveredAt: null },
  ];
  return {
    list({ pendingOnly } = {}) {
      return items.filter((item) => !pendingOnly || item.deliveredAt === null);
    },
    pendingCount() {
      return items.filter((item) => item.deliveredAt === null).length;
    },
    markDelivered(ids) {
      let changed = 0;
      for (const item of items) {
        if (ids.includes(item.id) && item.deliveredAt === null) {
          item.deliveredAt = '2026-12-04T00:00:00.000Z';
          changed += 1;
        }
      }
      return changed;
    },
  };
}

test('GET ?op=pending lists the undelivered queen anomalies', async () => {
  const feed = memoryFeed();
  const response = await handleHiveRunnerRequest(
    new Request('http://127.0.0.1:59403' + HIVE_RUNNER_PATH + '?op=pending'),
    makeSupervisor(),
    feed,
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.op, 'pending');
  assert.equal(body.count, 2);
  assert.equal(body.items.length, 2);
  const all = await handleHiveRunnerRequest(
    new Request('http://127.0.0.1:59403' + HIVE_RUNNER_PATH + '?op=pending&all=1'),
    makeSupervisor(),
    feed,
  );
  assert.equal((await all.json()).items.length, 2);
});

test('POST ?op=ack marks anomalies delivered', async () => {
  const feed = memoryFeed();
  const response = await handleHiveRunnerRequest(
    new Request('http://127.0.0.1:59403' + HIVE_RUNNER_PATH + '?op=ack', {
      method: 'POST',
      body: JSON.stringify({ ids: ['anomaly-1'] }),
    }),
    makeSupervisor(),
    feed,
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.changed, 1);
  assert.equal(feed.pendingCount(), 1);

  const getResponse = await handleHiveRunnerRequest(
    new Request('http://127.0.0.1:59403' + HIVE_RUNNER_PATH + '?op=ack', { method: 'GET' }),
    makeSupervisor(),
    feed,
  );
  assert.equal(getResponse.status, 405);
  const empty = await handleHiveRunnerRequest(
    new Request('http://127.0.0.1:59403' + HIVE_RUNNER_PATH + '?op=ack', { method: 'POST', body: '{}' }),
    makeSupervisor(),
    feed,
  );
  assert.equal(empty.status, 400);
  assert.equal((await empty.json()).error.code, 'hive/missing-ids');
});

test('the route passes the anomaly feed through', async () => {
  const feed = memoryFeed();
  const route = createHiveRunnerRoute(makeSupervisor(), { anomalies: feed });
  const response = await route.fetch(new Request('http://127.0.0.1:59403' + HIVE_RUNNER_PATH + '?op=pending'));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).count, 2);
  // Without a feed the op still answers cleanly with an empty list.
  const bare = await createHiveRunnerRoute(makeSupervisor()).fetch(
    new Request('http://127.0.0.1:59403' + HIVE_RUNNER_PATH + '?op=pending'),
  );
  const body = await bare.json();
  assert.equal(body.items.length, 0);
  assert.equal(body.count, 0);
});
test('a panel action=pause with repoPath reaches supervisor.pause', async () => {
  const supervisor = makeSupervisor();
  const response = await call(supervisor, HIVE_RUNNER_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'pause', repoPath: REPO, reason: 'panel pause' }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.repo.paused, true);
  assert.equal(body.repo.pausedReason, 'panel pause');
  assert.equal(supervisor.status().repos[0].paused, true);
});
test('op=queen-off clears the queen and the repo can be registered again', async () => {
  const supervisor = makeSupervisor();
  supervisor.setQueenSession('queen-1', REPO);
  const off = await call(supervisor, HIVE_RUNNER_PATH + '?op=queen-off', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo: REPO, sessionId: 'queen-1' }),
  });
  assert.equal(off.status, 200);
  const offBody = await off.json();
  assert.deepEqual(offBody.queens, []);
  assert.equal(offBody.repos.find((entry) => entry.repo === REPO).unmanaged, true);
  assert.equal(supervisor.queenFor(REPO), null);

  const on = await call(supervisor, HIVE_RUNNER_PATH + '?op=queen', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo: REPO, sessionId: 'queen-2' }),
  });
  assert.equal(on.status, 200);
  assert.deepEqual((await on.json()).queens, [{ repo: REPO, sessionId: 'queen-2' }]);
});
test('op=limits merges partial role updates and keeps previous roles', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-http-merge-'));
  try {
    const supervisor = new HiveSupervisor({
      repos: [repo],
      ...ROLE_DEFAULTS,
      now: () => Date.parse('2026-12-04T00:00:00.000Z'),
      logger: false,
      listReady: async () => [],
      runCard: async () => ({ state: 'skipped' }),
    });
    const first = await call(supervisor, HIVE_RUNNER_PATH + '?op=limits', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo, roleLimits: { coder: 20, worker: 20 } }),
    });
    assert.equal(first.status, 200);
    const second = await call(supervisor, HIVE_RUNNER_PATH + '?op=limits', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo, roleLimits: { queen: 1 } }),
    });
    assert.equal(second.status, 200);
    const body = await second.json();
    assert.equal(body.repo.roles.coder.limit, 20);
    assert.equal(body.repo.roles.worker.limit, 20);
    assert.equal(body.repo.roles.queen.limit, 1);
    const persisted = JSON.parse(fs.readFileSync(path.join(repo, LIMITS_FILE), 'utf8'));
    assert.deepEqual(persisted, { coder: 20, worker: 20, queen: 1 });
    const events = fs.readFileSync(path.join(repo, '.hive', 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const audit = events.at(-1);
    assert.equal(audit.kind, 'limits_changed');
    assert.equal(audit.actor, 'panel');
    assert.equal(audit.caller, 'http:op=limits');
    assert.equal(audit.source, 'panel');
    assert.deepEqual(audit.requested, { queen: 1 });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
