import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCheckpointController } from '../lib/checkpoint.js';
import { createPatrol } from '../lib/patrol.js';
import { createQueenNotifier } from '../lib/notify.js';
import { createQueenHiveScopeEnforcer, QUEEN_REPO_SCOPE_MESSAGE } from '../lib/queen-scope.js';
import { appendArchReview, eventsPath } from '../lib/events.js';
import { HiveSupervisor } from '../lib/supervisor.js';

const T0 = Date.parse('2026-12-05T00:00:00.000Z');
const A = path.resolve('/repos/alpha');
const B = path.resolve('/repos/beta');
const ROLE_DEFAULTS = { roleConcurrency: { coder: 5, tester: 5 }, repoRoleConcurrency: {}, defaultRoleConcurrency: 5 };

function card(id, repo = '') {
  return { id, role: 'coder', title: 'Task ' + id, repo };
}

function supervisorFor({ repos = [A, B], runCard, recoverOrphans, crossRepoBlocked } = {}) {
  const runCalls = [];
  const supervisor = new HiveSupervisor({
    repos,
    intervalMs: 30_000,
    idleBackoffMs: 120_000,
    maxConcurrentRepos: 2,
    maxConsecutiveFailures: 3,
    ...ROLE_DEFAULTS,
    capacityRetryMs: 1,
    now: () => T0,
    logger: false,
    listReady: async (repo) => [card('card-' + path.basename(repo), repo)],
    runCard: runCard ?? (async (request) => {
      runCalls.push(request.repo);
      return { id: request.card.id, state: 'done' };
    }),
    recoverOrphans,
    crossRepoBlocked,
  });
  return { supervisor, runCalls };
}

test('dispatch layer: only a repo with its own queen dispatches; unmanaged repos do not', async () => {
  const { supervisor, runCalls } = supervisorFor();
  supervisor.setQueenSession('queen-alpha', A);
  let status = supervisor.status();
  assert.deepEqual(status.queens, [{ repo: A, sessionId: 'queen-alpha' }]);
  assert.equal(status.queens.length, 1);
  const alpha = status.repos.find((entry) => entry.repo === A);
  const beta = status.repos.find((entry) => entry.repo === B);
  assert.equal(alpha.unmanaged, false);
  assert.equal(alpha.queenSessionId, 'queen-alpha');
  assert.equal(beta.unmanaged, true);
  assert.equal(beta.queenSessionId, null);

  await supervisor.tick();
  assert.deepEqual(runCalls, [A], 'only the managed repo dispatched');

  supervisor.setQueenSession('queen-beta', B);
  status = supervisor.status();
  assert.equal(status.queens.length, 2);
  assert.equal(status.queenSessionId, null, 'no misleading global queen when multiple queens exist');
  await supervisor.tick();
  assert.ok(runCalls.includes(B), 'the newly managed repo dispatches');
});

test('same repo keeps the latest queen; different repos never share a queen', () => {
  const { supervisor } = supervisorFor();
  supervisor.setQueenSession('queen-alpha-1', A);
  supervisor.setQueenSession('queen-alpha-2', A);
  supervisor.setQueenSession('queen-beta', B);
  assert.equal(supervisor.queenFor(A), 'queen-alpha-2');
  assert.equal(supervisor.queenFor(B), 'queen-beta');
  assert.equal(supervisor.isQueenSession('queen-alpha-2'), true);
  assert.equal(supervisor.isQueenSession('queen-alpha-1'), false);
  assert.deepEqual(supervisor.status().queens, [
    { repo: A, sessionId: 'queen-alpha-2' },
    { repo: B, sessionId: 'queen-beta' },
  ]);
});

test('concurrency layer: pausing repo A does not stop repo B', async () => {
  const { supervisor, runCalls } = supervisorFor();
  supervisor.setQueenSession('queen-alpha', A);
  supervisor.setQueenSession('queen-beta', B);
  supervisor.pause(A);
  await supervisor.tick();
  assert.deepEqual(runCalls, [B], 'B still dispatches while A is paused');
  assert.equal(supervisor.status().repos.find((entry) => entry.repo === A).state, 'paused');
});

test('delivery layer: notifier resolves each repo to its own queen only', () => {
  const received = [];
  const agents = new Map([
    ['queen-a', { followup: (message) => received.push({ sessionId: 'queen-a', text: message.content[0].text }) }],
    ['queen-b', { followup: (message) => received.push({ sessionId: 'queen-b', text: message.content[0].text }) }],
  ]);
  const notifier = createQueenNotifier({
    ctx: { get: () => agents },
    resolveSessionId: (repo) => (repo === A ? 'queen-a' : repo === B ? 'queen-b' : null),
  });
  assert.equal(notifier.deliver('for alpha', A).delivered, true);
  assert.equal(notifier.deliver('for beta', B).delivered, true);
  assert.deepEqual(received, [
    { sessionId: 'queen-a', text: 'for alpha' },
    { sessionId: 'queen-b', text: 'for beta' },
  ]);
  assert.equal(notifier.deliver('unmatched', '/repos/other').delivered, false);
  assert.equal(received.length, 2, 'no cross-repo fallback');
});

test('delivery layer: anomaly digests are grouped by repo and unmatched entries stay pending', () => {
  const pending = [
    { id: 'a-1', kind: 'card-failed', repo: A, summary: 'A failed' },
    { id: 'b-1', kind: 'card-failed', repo: B, summary: 'B failed' },
  ];
  const deliveries = [];
  const feed = {
    push() {},
    pending: () => pending,
    markDelivered(ids) {
      for (const id of ids) {
        const index = pending.findIndex((entry) => entry.id === id);
        if (index >= 0) pending.splice(index, 1);
      }
    },
  };
  const notifier = {
    deliver(body, repo) {
      deliveries.push({ repo, body });
      return { delivered: repo === A };
    },
  };
  const patrol = createPatrol({ feed, notifier });
  const result = patrol.flushPending();
  assert.deepEqual(deliveries.map((entry) => entry.repo).sort(), [A, B]);
  assert.match(deliveries.find((entry) => entry.repo === A).body, /repo: \/repos\/alpha/);
  assert.doesNotMatch(deliveries.find((entry) => entry.repo === A).body, /repos\/beta/);
  assert.match(deliveries.find((entry) => entry.repo === B).body, /repo: \/repos\/beta/);
  assert.deepEqual(pending.map((entry) => entry.id), ['b-1'], 'unmatched B digest stays pending');
  assert.equal(result.delivered, true);
  assert.equal(result.pending, 1);
});

test('delivery layer: checkpoints never cross repos and unmatched repo queues pending', async () => {
  const messages = [];
  const dates = new Map([
    [A, { tasks: [{ id: 'a-1', state: 'done', title: 'A done' }], ready: [] }],
    [B, { tasks: [{ id: 'b-1', state: 'done', title: 'B done' }], ready: [] }],
  ]);
  const queens = new Map([[A, 'queen-a']]);
  const controller = createCheckpointController({
    supervisor: { status: () => ({ repos: [{ repo: A, gate: { phase: 'group', releaseReady: false } }, { repo: B, gate: { phase: 'group', releaseReady: false } }] }) },
    loadBoard: async (repo) => dates.get(repo),
    loadEvents: () => [],
    notifier: { deliver: (body, repo) => { messages.push({ body, repo }); return { delivered: true }; } },
    queenForRepo: (repo) => queens.get(repo) ?? null,
    now: () => T0,
    startedAt: T0 - 5_000,
  });
  await controller.tick();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].repo, A);
  assert.match(messages[0].body, /alpha/);
  assert.equal(controller.pendingCount(), 1, 'B has no queen yet');
  queens.set(B, 'queen-b');
  controller.flushPending();
  assert.equal(messages.length, 2);
  assert.equal(messages[1].repo, B);
  assert.match(messages[1].body, /beta/);
  assert.equal(controller.pendingCount(), 0);
});

test('tool layer: queen hive_* repo must equal cwd; all required tools reject B and allow cwd', () => {
  const blocked = [];
  const enforce = createQueenHiveScopeEnforcer({
    isQueenSession: (id) => id === 'queen',
    resolveCwd: () => A,
    hasQueenRole: () => false,
    onBlocked: (info) => blocked.push(info),
  });
  const exec = { agent: { session: { id: 'queen' } } };
  for (const name of ['hive_tasks', 'hive_intervene', 'hive_arch_review', 'hive_board', 'hive_events', 'hive_ops']) {
    assert.throws(
      () => enforce(name, { repo: { type: 'string' } }, { repo: B }, exec),
      (error) => error.message === QUEEN_REPO_SCOPE_MESSAGE,
      name + ' must reject another repo',
    );
    assert.equal(enforce(name, { repo: { type: 'string' } }, { repo: A }, exec).repo, A);
    const omitted = enforce(name, { repo: { type: 'string' } }, {}, exec);
    assert.equal(omitted.repo, A, name + ' defaults omitted repo to cwd');
  }
  assert.equal(blocked.length, 6);
  assert.deepEqual(blocked.map((entry) => entry.tool).sort(), ['hive_arch_review', 'hive_board', 'hive_events', 'hive_intervene', 'hive_ops', 'hive_tasks']);
  // A worker is not scope-restricted by this queen-only wrapper.
  assert.equal(enforce('hive_tasks', { repo: { type: 'string' } }, { repo: B }, { agent: { session: { id: 'worker' } } }).repo, B);
});

test('event layer: event path is absolute and cannot escape through a .hive symlink', () => {
  assert.throws(() => eventsPath('relative/repo'), /absolute/);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-isolation-repo-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-isolation-outside-'));
  fs.symlinkSync(outside, path.join(repo, '.hive'), 'dir');
  assert.throws(
    () => appendArchReview(repo, { card: 'a-1', verdict: 'pass', findings: [] }),
    /escapes/,
  );
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing escaped to the outside directory');
});

test('recovery layer: orphan recovery is invoked per repo with that repo active cards', async () => {
  const recovered = [];
  const { supervisor } = supervisorFor({
    recoverOrphans: async (repo, options) => {
      recovered.push({ repo, active: [...options.activeCardIds] });
      return { orphans: [], recovered: [], failed: [] };
    },
  });
  supervisor.setQueenSession('queen-alpha', A);
  supervisor.setQueenSession('queen-beta', B);
  await supervisor.tick();
  assert.deepEqual(recovered.map((entry) => entry.repo).sort(), [A, B]);
  assert.ok(recovered.every((entry) => Array.isArray(entry.active)));
});

test('status layer: workers and queen mapping are grouped under their repository', () => {
  const { supervisor } = supervisorFor();
  supervisor.setQueenSession('queen-alpha', A);
  const status = supervisor.status();
  assert.deepEqual(status.queens, [{ repo: A, sessionId: 'queen-alpha' }]);
  for (const repo of status.repos) {
    assert.equal(repo.unmanaged, repo.repo !== A);
    assert.ok(Array.isArray(repo.workers));
    assert.equal(repo.queenSessionId, repo.repo === A ? 'queen-alpha' : null);
  }
});
test('status layer: crossRepoBlocked count and per-repo workers are exposed', () => {
  const { supervisor } = supervisorFor({ crossRepoBlocked: () => ({ count: 3, last: { tool: 'hive_tasks', repo: B } }) });
  supervisor.setQueenSession('queen-alpha', A);
  const status = supervisor.status();
  assert.equal(status.crossRepoBlocked, 3);
  assert.deepEqual(status.lastCrossRepoBlocked, { tool: 'hive_tasks', repo: B });
  assert.ok(status.repos.every((entry) => Array.isArray(entry.workers)));
});
test('concurrency layer: per-repo role limits isolate A from B', async () => {
  const limits = {
    refresh() {},
    errorFor() { return null; },
    rolesFor() { return ['coder']; },
    limitFor(repo) { return repo === A ? 0 : 5; },
  };
  const runCalls = [];
  const supervisor = new HiveSupervisor({
    repos: [A, B],
    ...ROLE_DEFAULTS,
    limits,
    intervalMs: 30_000,
    idleBackoffMs: 120_000,
    now: () => T0,
    logger: false,
    listReady: async (repo) => [card('card-' + path.basename(repo), repo)],
    runCard: async (request) => { runCalls.push(request.repo); return { id: request.card.id, state: 'done' }; },
  });
  supervisor.setQueenSession('queen-alpha', A);
  supervisor.setQueenSession('queen-beta', B);
  await supervisor.tick();
  assert.deepEqual(runCalls, [B], 'A role limit 0 does not block B');
});
test('tool layer: the plugin routes every hive_* tool through the mechanical scope wrapper', () => {
  const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  assert.match(source, /createQueenHiveScopeEnforcer/);
  assert.match(source, /execute: async \(args = \{\}, exec = \{\}\) => execute\(enforceQueenHiveScope\(name, parameters, args, exec\), exec\)/);
});
