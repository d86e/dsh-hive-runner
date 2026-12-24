import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRoundRunner, limitLessons, PROMPT_LIMITS, renderPrompt, RoundError, selectPromptLessons, subagentLabel } from '../lib/round.js';

/** Most tests stub the merge-on-commit pre-commit check; hook tests use the real one. */
function makeRunner(options) {
  return createRoundRunner({ checkHook: () => {}, ...options });
}

function tempRepoWithHook(hook = '#!/bin/sh\n# merge-on-commit (moc) pre-commit hook\nexit 0\n') {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-round-'));
  fs.mkdirSync(path.join(repo, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), hook);
  return repo;
}

const BEFORE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const AFTER = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const REPO = '/repo';

function card(id, role = 'coder') {
  return { id, role, title: 'Title ' + id, scope: [], acceptance: '', goal: 'Do ' + id };
}

function makeCommands(overrides = {}) {
  const calls = [];
  let headIndex = 0;
  const heads = overrides.heads ?? [BEFORE, AFTER];
  return {
    calls,
    commands: {
      async ready(repo, options) {
        calls.push(['ready', repo, options]);
        return overrides.readyCards ?? [];
      },
      async list(repo, options) {
        calls.push(['list', repo, options]);
        return overrides.tasks ?? overrides.claimedCards ?? [];
      },
      async commitMessage(repo, sha) {
        calls.push(['commitMessage', repo, sha]);
        return overrides.commitMessage ?? '';
      },
      async add(repo, task, options) {
        calls.push(['add', repo, task, options]);
        return overrides.addResult ?? { id: 'follow-up-1', ...task };
      },
      async claim(repo, id, options) {
        calls.push(['claim', id, options]);
        return { exitCode: overrides.claimExit ?? 0, stdout: '', stderr: overrides.claimStderr ?? '' };
      },
      async claimMany(repo, ids, options) {
        calls.push(['claimMany', repo, ids, options]);
        return overrides.claimManyResult ?? { claimed: ids.map((id) => ({ id })), failed: [] };
      },
      async show(repo, id) {
        calls.push(['show', id]);
        if (overrides.shownById !== undefined) return overrides.shownById[id] ?? null;
        return overrides.shown ?? { ...card(id, overrides.role ?? 'coder'), title: 'Shown ' + id };
      },
      async done(repo, id, options) {
        calls.push(['done', id, options]);
        if (overrides.doneError !== undefined) throw overrides.doneError;
        return { exitCode: 0 };
      },
      async reopen(repo, id, options) {
        calls.push(['reopen', id, options]);
        return { exitCode: 0 };
      },
      async fail(repo, id, options) {
        calls.push(['fail', id, options]);
        return { exitCode: 0 };
      },
      async head() {
        calls.push(['head']);
        const value = heads[Math.min(headIndex, heads.length - 1)];
        headIndex += 1;
        return value;
      },
      async acceptance(repo, command) {
        calls.push(['acceptance', command]);
        return overrides.acceptanceResult ?? { exitCode: 0, stdout: '', stderr: '' };
      },
      async board() {
        return [];
      },
      async guard(repo, paths, options) {
        calls.push(['guard', paths, options]);
        if (typeof overrides.guardResult === 'function') return overrides.guardResult(repo, paths, options);
        return overrides.guardResult ?? {
          exitCode: 0,
          stdout: JSON.stringify({ granted: true, agent: 'dsh', keys: paths, collapsed: false, ttl: '5m00s', overlaps: [] }),
          stderr: '',
        };
      },
      async release(repo, paths, options) {
        calls.push(['release', paths, options]);
        return overrides.releaseResult ?? { exitCode: 0, stdout: '', stderr: '' };
      },
      async renew(repo, paths, options) {
        calls.push(['renew', paths, options]);
        return overrides.renewResult ?? { exitCode: 0, stdout: 'renewed', stderr: '' };
      },
      async recall(repo, query, options) {
        calls.push(['recall', query, options]);
        if (typeof overrides.recall === 'function') return overrides.recall(repo, query, options);
        return overrides.lessons ?? [];
      },
      async lessonRecord(repo, lessons, outcome, task, options) {
        calls.push(['lessonRecord', repo, lessons, outcome, task, options]);
        if (overrides.lessonRecordError !== undefined) throw overrides.lessonRecordError;
        return { exitCode: 0 };
      },
      async mode() {
        calls.push(['mode']);
        return { mode: 'free', reason: '' };
      },
    },
  };
}

function makeCtx({ agents = [], startResult = { stopReason: 'completed' }, startThrows, rejectHintedActivation = false, childHeaderConfig } = {}) {
  const starts = [];
  const envs = [];
  const instances = [];
  const taskIds = [];
  const taskScopes = [];
  let disposed = 0;
  const subagents = {
    getProvider(name) {
      return { name };
    },
    async startActivation(request) {
      starts.push(request);
      envs.push(process.env.HIVE_AGENT);
      instances.push(process.env.HIVE_INSTANCE);
      taskIds.push(process.env.HIVE_TASK_ID);
      taskScopes.push(process.env.HIVE_TASK_SCOPE);
      if (startThrows !== undefined) throw startThrows;
      if (rejectHintedActivation === true && request.agentOptions !== undefined) {
        throw new Error('model is not in the authorized list');
      }
      if (childHeaderConfig !== undefined && !agents.some((agent) => agent?.id === 'child-1')) {
        agents.push({
          id: 'child-1',
          session: { requestHeader: () => ({ config: childHeaderConfig }) },
        });
      }
      return {
        childId: 'child-1',
        name: 'agent-1',
        result: Promise.resolve(typeof startResult === 'function' ? startResult(request) : startResult),
        async dispose() {
          disposed += 1;
        },
      };
    },
  };
  const agentsService = {
    list: () => agents,
    get: (id) => agents.find((agent) => agent.id === id),
  };
  const ctx = {
    get(name) {
      if (name === 'subagents') return subagents;
      if (name === 'agents') return agentsService;
      return undefined;
    },
  };
  return { ctx, starts, envs, instances, taskIds, taskScopes, disposed: () => disposed };
}

function baseConfig(roleConcurrency = { coder: 5, tester: 5 }) {
  return {
    provider: 'spawn',
    parentSession: null,
    roleConcurrency,
    repoRoleConcurrency: {},
    defaultRoleConcurrency: 5,
    agent: 'dsh',
    ttl: '5m',
  };
}

test('listReady returns every ready card by default and filters disabled roles', async () => {
  const all = [card('c1'), card('c2'), card('c3')];
  const { commands, calls } = makeCommands({ readyCards: all });
  const { ctx } = makeCtx();
  const unlimited = makeRunner({ ctx, config: baseConfig(null), commands });
  assert.equal((await unlimited.listReady(REPO)).length, 3);
  assert.deepEqual(calls.at(-1), ['ready', REPO, { signal: undefined, session: undefined, limit: 200 }]);
  await unlimited.listReady(REPO, { limit: 7 });
  assert.deepEqual(calls.at(-1), ['ready', REPO, { signal: undefined, session: undefined, limit: 7 }]);

  const { commands: queenCommands } = makeCommands({ readyCards: [card('c1'), card('q1', 'queen')] });
  const capped = makeRunner({
    ctx,
    config: baseConfig({ queen: 0 }),
    commands: queenCommands,
  });
  const ready = await capped.listReady(REPO);
  assert.deepEqual(ready.map((entry) => entry.id), ['c1']);
});

test('a completed subagent with a new commit records done', async () => {
  const { commands, calls } = makeCommands();
  const { ctx, starts, disposed } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const result = await runner.runCard({
    repo: REPO,
    card: card('c1'),
    parent: { id: 'parent-1' },
    signal: new AbortController().signal,
  });

  assert.deepEqual(result, { id: 'c1', state: 'done', sha: AFTER });
  assert.equal(starts.length, 1);
  assert.equal(starts[0].provider, 'spawn');
  assert.equal(starts[0].cwd, REPO);
  assert.equal(starts[0].parent.id, 'parent-1');
  assert.equal(starts[0].delivery, 'caller');
  assert.match(starts[0].prompt[0].text, /Do c1/);
  assert.equal(disposed(), 1);
  assert.ok(calls.some(([name, id, options]) => name === 'claim' && id === 'c1' && options.instance === 'c1'));
  assert.ok(calls.some(([name, id, options]) => name === 'done' && id === 'c1' && options.sha === AFTER && options.verdict === 'pass' && options.instance === 'c1'));
});

test('no commit produced records fail instead of done', async () => {
  const { commands, calls } = makeCommands({ heads: [BEFORE] });
  const { ctx } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const result = await runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' } });

  assert.equal(result.state, 'failed');
  assert.equal(result.reason, 'no commit produced');
  assert.ok(calls.some(([name, id, options]) => name === 'fail' && id === 'c1' && options.reason === 'no commit produced'));
  assert.equal(calls.some(([name]) => name === 'done'), false);
});

test('a failed acceptance command records fail', async () => {
  const { commands, calls } = makeCommands({
    acceptanceResult: { exitCode: 1, stdout: '', stderr: 'tests failed' },
    shown: { ...card('c1'), acceptance: 'npm test' },
  });
  const { ctx } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const result = await runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' } });

  assert.equal(result.state, 'failed');
  assert.match(result.reason, /acceptance failed: tests failed/);
  assert.ok(calls.some(([name, id, options]) => name === 'fail' && id === 'c1' && /tests failed/.test(options.reason)));
});

test('a non-completed subagent records fail', async () => {
  const { commands, calls } = makeCommands();
  const { ctx } = makeCtx({ startResult: { stopReason: 'error', diagnostic: 'model exploded' } });
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const result = await runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' } });

  assert.equal(result.state, 'failed');
  assert.match(result.reason, /subagent stopped: error: model exploded/);
  assert.ok(calls.some(([name, id]) => name === 'fail' && id === 'c1'));
});

test('a rejected claim skips the card without starting a subagent', async () => {
  const { commands, calls } = makeCommands({ claimExit: 2, claimStderr: 'task is claimed' });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const result = await runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' } });

  assert.deepEqual(result, { id: 'c1', state: 'skipped', reason: 'task is claimed' });
  assert.equal(starts.length, 0);
  assert.equal(calls.some(([name]) => name === 'done' || name === 'fail'), false);
});

test('a claimed retry reuses the surviving claim and does not claim again', async () => {
  const { commands, calls } = makeCommands({
    shownById: { c1: { ...card('c1'), state: 'claimed', owner: 'dsh', claimedUntil: '2999-01-01T00:00:00Z' } },
  });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const result = await runner.runCard({ repo: REPO, card: card('c1'), claimed: true, parent: { id: 'parent-1' } });

  assert.equal(result.state, 'done');
  assert.equal(starts.length, 1);
  assert.equal(calls.some(([name]) => name === 'claim'), false);
});

test('an expired claim is reclaimed instead of reused', async () => {
  const { commands, calls } = makeCommands({
    shownById: {
      c1: {
        ...card('c1'),
        state: 'claimed',
        owner: 'dsh',
        claimedUntil: '2020-01-01T00:00:00.000Z',
      },
    },
  });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const result = await runner.runCard({ repo: REPO, card: card('c1'), claimed: true, parent: { id: 'parent-1' } });

  assert.equal(result.state, 'done');
  assert.equal(starts.length, 1);
  assert.ok(calls.some(([name]) => name === 'claim'), 'expired claim must be re-claimed');
});

test('a claimed retry whose claim is held by another agent is skipped', async () => {
  const { commands } = makeCommands({
    shownById: { c1: { ...card('c1'), state: 'claimed', owner: 'someone-else' } },
  });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const result = await runner.runCard({ repo: REPO, card: card('c1'), claimed: true, parent: { id: 'parent-1' } });

  assert.equal(result.state, 'skipped');
  assert.match(result.reason, /claim held by someone-else/);
  assert.equal(starts.length, 0);
});

test('DSH subagent capacity rejection becomes a retryable capacity error', async () => {
  const capacity = new Error('subagent limit reached (active child limit: 2)');
  capacity.code = 'ACTIVATION_LIMIT_REACHED';
  const { commands, calls } = makeCommands();
  const { ctx } = makeCtx({ startThrows: capacity });
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  await assert.rejects(
    runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' } }),
    (error) => {
      assert.ok(error instanceof RoundError);
      assert.equal(error.code, 'hive/capacity');
      assert.equal(error.capacity, true);
      assert.deepEqual(error.item?.card?.id, 'c1');
      assert.equal(error.item?.claimed, true);
      return true;
    },
  );
  // The card was claimed before the capacity rejection; the queue item keeps it.
  assert.ok(calls.some(([name, id]) => name === 'claim' && id === 'c1'));
  assert.equal(calls.some(([name]) => name === 'fail'), false);
});

test('without a live parent agent the card defers instead of failing', async () => {
  const { commands } = makeCommands();
  const { ctx, starts } = makeCtx({ agents: [] });
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  await assert.rejects(
    runner.runCard({ repo: REPO, card: card('c1') }),
    (error) => {
      assert.equal(error.code, 'hive/no-parent-agent');
      assert.equal(error.deferrable, true);
      return true;
    },
  );
  assert.equal(starts.length, 0);
});

test('a pinned parentSession must be live', async () => {
  const { commands } = makeCommands();
  const pinned = makeRunner({
    ctx: makeCtx({ agents: [{ id: 'session-live' }] }).ctx,
    config: { ...baseConfig(), parentSession: 'session-missing' },
    commands,
  });
  await assert.rejects(
    pinned.runCard({ repo: REPO, card: card('c1') }),
    (error) => error.code === 'hive/no-parent-agent',
  );

  const { ctx, starts } = makeCtx({ agents: [{ id: 'session-live' }] });
  const runner = makeRunner({ ctx, config: { ...baseConfig(), parentSession: 'session-live' }, commands });
  await runner.runCard({ repo: REPO, card: card('c1') });
  assert.equal(starts[0].parent.id, 'session-live');
});

test('renderPrompt tells the worker to consult matching skills before writing', () => {
  const prompt = renderPrompt({ id: 't-1', title: 'NocoBase plugin', role: 'coder', acceptance: 'true', scope: ['plugins/a'] });
  assert.match(prompt, /## Skills \(consult before writing\)/);
  assert.match(prompt, /nocobase-plugin-development/);
  assert.match(prompt, /skill tool/);
});

test('renderPrompt carries scope, acceptance and the no-done rule', () => {
  const prompt = renderPrompt({
    id: 'card-9',
    title: 'Fix the thing',
    role: 'coder',
    goal: 'Make tests pass',
    scope: ['src/a.ts', 'src/b.ts'],
    acceptance: 'npm test',
    reason: 'previous attempt broke',
  });
  assert.match(prompt, /# Task card-9: Fix the thing/);
  assert.match(prompt, /## Scope \(edit only these paths\)/);
  assert.match(prompt, /- src\/b\.ts/);
  assert.match(prompt, /--task card-9/, 'the worker announces with the card id so it cannot overlap with itself');
  assert.match(prompt, /## Acceptance \(the runner will run this\)/);
  assert.match(prompt, /Make tests pass/);
  assert.match(prompt, /previous attempt broke/);
  assert.match(prompt, /Do not run hive-tasks done; the runner records it\./);
});
test('prompt carries the announcement and merge-on-commit rules and no exclusive-lease wording', () => {
  const prompt = renderPrompt(card('card-9'));
  for (const needle of [
    'hive guard',
    '--task card-9',
    'resource:',
    'overlaps',
    'Keep working',
    'do not stop',
    'merge-on-commit',
    'hive release',
    'hive lesson add',
    'hive learn',
    '--no-verify',
    '--amend',
    'update-ref',
    'git reset',
    'conflict markers',
    'BOTH sides',
    'hive-tasks done',
  ]) {
    assert.ok(prompt.includes(needle), 'prompt missing ' + needle);
  }
  for (const banned of ['exits 2', 'lease enforcement skipped', 'HIVE_AGENT is not set', 'held by', 'NEVER bypass it']) {
    assert.equal(prompt.includes(banned), false, 'prompt still contains ' + banned);
  }
  assert.equal(/\blease\b/i.test(prompt), false, 'prompt must not describe exclusive leases');
  const withAgent = renderPrompt(card('card-9'), [], 'dsh');
  assert.match(withAgent, /--agent dsh/);
  assert.match(withAgent, /claim identity/);
});

test('another agent already announced the scope: the worker starts, the card completes and overlaps are logged', async () => {
  const overlap = { key: 'src/a.ts', agent: 'agent-B', task: 'card-2', expiresAt: '2026-12-04T07:00:00.000Z' };
  const withScope = { ...card('c1'), scope: ['src/a.ts'] };
  const logs = [];
  const { commands } = makeCommands({
    shown: withScope,
    guardResult: {
      exitCode: 0,
      stdout: JSON.stringify({ granted: true, agent: 'dsh', keys: ['src/a.ts'], collapsed: false, ttl: '5m00s', overlaps: [overlap] }),
      stderr: '',
    },
  });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({
    ctx,
    config: baseConfig(),
    commands,
    log: (level, message) => logs.push([level, message]),
  });

  const result = await runner.runCard({ repo: REPO, card: withScope, parent: { id: 'parent-1' } });

  assert.deepEqual(result, { id: 'c1', state: 'done', sha: AFTER });
  assert.equal(starts.length, 1, 'an advisory overlap must never block the worker');
  assert.ok(
    logs.some(([level, message]) => level === 'info' && /overlaps: agent-B/.test(message)),
    'the overlap agent must be logged',
  );
});

test('guard announces the scope, then the worker runs and releases the announcements afterwards', async () => {
  const withScope = { ...card('c1'), scope: ['src/a.ts', 'resource:port:3000'] };
  const { commands, calls } = makeCommands({ shown: withScope });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const result = await runner.runCard({ repo: REPO, card: withScope, parent: { id: 'parent-1' } });

  assert.equal(result.state, 'done');
  assert.equal(starts.length, 1);
  const guardCall = calls.find(([name]) => name === 'guard');
  assert.deepEqual(guardCall[1], ['src/a.ts', 'resource:port:3000'], 'resource: entries are announced too');
  assert.equal(guardCall[2].agent, 'dsh', 'guard must use the same agent identity as claim');
  assert.equal(guardCall[2].instance, 'c1', 'guard carries the per-card HIVE_INSTANCE');
  const releaseCall = calls.find(([name]) => name === 'release');
  assert.deepEqual(releaseCall[1], ['src/a.ts', 'resource:port:3000']);
  assert.equal(releaseCall[2].agent, 'dsh');
  assert.equal(releaseCall[2].instance, 'c1', "release clears this card's announcements");
});

test('recalled lessons are injected into the worker prompt', async () => {
  const withScope = { ...card('c1'), scope: ['src/a.ts'] };
  const { commands } = makeCommands({
    shown: withScope,
    lessons: [{ id: 'l1', status: 'confirmed', text: 'Always run the focused test first.' }],
  });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  await runner.runCard({ repo: REPO, card: withScope, parent: { id: 'parent-1' } });
  assert.match(starts[0].prompt[0].text, /Recalled experience/);
  assert.match(starts[0].prompt[0].text, /Always run the focused test first\./);
});

test('a normal commit with the merge-on-commit hook present passes verification', async () => {
  const repo = tempRepoWithHook();
  try {
    const { commands } = makeCommands();
    const { ctx } = makeCtx();
    const runner = createRoundRunner({ ctx, config: baseConfig(), commands }); // real checkHook
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    assert.equal(result.sha, AFTER);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
test('an unexpected non-zero hive guard is logged and the worker still starts', async () => {
  const withScope = { ...card('c1'), scope: ['src/a.ts'] };
  const logs = [];
  const { commands, calls } = makeCommands({
    shown: withScope,
    guardResult: { exitCode: 2, stdout: '', stderr: 'hive: unexpected CLI problem' },
  });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({
    ctx,
    config: baseConfig(),
    commands,
    log: (level, message) => logs.push([level, message]),
  });

  const result = await runner.runCard({ repo: REPO, card: withScope, parent: { id: 'parent-1' } });

  assert.equal(result.state, 'done', 'a guard CLI problem must never fail the card');
  assert.equal(starts.length, 1, 'the worker must still be started');
  assert.equal(calls.some(([name]) => name === 'fail'), false);
  assert.ok(logs.some(([level, message]) => level === 'warn' && /guard exited 2/.test(message)), 'the guard problem must be logged');
});

test('empty or invalid guard JSON means no overlaps and never fails the card', async () => {
  const withScope = { ...card('c1'), scope: ['src/a.ts'] };
  for (const guardResult of [
    { exitCode: 0, stdout: 'guarded\n', stderr: '' },
    { exitCode: 0, stdout: '', stderr: '' },
    { exitCode: 0, stdout: '{"granted":true}', stderr: '' },
  ]) {
    const { commands } = makeCommands({ shown: withScope, guardResult });
    const { ctx, starts } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo: REPO, card: withScope, parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    assert.equal(starts.length, 1);
  }
});



test('the prompt tells the worker to use the claim identity for guard', () => {
  const prompt = renderPrompt(card('card-10'), [], 'dsh');
  assert.match(prompt, /--agent dsh/);
  assert.match(prompt, /claim identity/);
});

test('workers run with the claim identity and their card instance injected, and the host env is restored', async () => {
  const previousAgent = process.env.HIVE_AGENT;
  const previousInstance = process.env.HIVE_INSTANCE;
  const previousTaskId = process.env.HIVE_TASK_ID;
  const previousTaskScope = process.env.HIVE_TASK_SCOPE;
  delete process.env.HIVE_AGENT;
  delete process.env.HIVE_INSTANCE;
  delete process.env.HIVE_TASK_ID;
  delete process.env.HIVE_TASK_SCOPE;
  try {
    const scoped = { ...card('c1'), scope: ['src/a.ts', 'proto/**'] };
    const { commands } = makeCommands({ shown: scoped });
    const { ctx, envs, instances, taskIds, taskScopes } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo: REPO, card: scoped, parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    assert.deepEqual(envs, ['dsh'], 'the worker activation must see HIVE_AGENT=dsh');
    assert.deepEqual(instances, ['c1'], 'the worker activation must see its own card id as HIVE_INSTANCE');
    assert.deepEqual(taskIds, ['c1'], 'the worker activation must see HIVE_TASK_ID');
    assert.deepEqual(taskScopes, [JSON.stringify(['src/a.ts', 'proto/**'])], 'the worker activation must see the task scope JSON');
    assert.equal(process.env.HIVE_AGENT, undefined, 'host HIVE_AGENT must be restored after the worker');
    assert.equal(process.env.HIVE_INSTANCE, undefined, 'host HIVE_INSTANCE must be restored after the worker');
    assert.equal(process.env.HIVE_TASK_ID, undefined, 'host HIVE_TASK_ID must be restored after the worker');
    assert.equal(process.env.HIVE_TASK_SCOPE, undefined, 'host HIVE_TASK_SCOPE must be restored after the worker');
  } finally {
    if (previousAgent === undefined) delete process.env.HIVE_AGENT;
    else process.env.HIVE_AGENT = previousAgent;
    if (previousInstance === undefined) delete process.env.HIVE_INSTANCE;
    else process.env.HIVE_INSTANCE = previousInstance;
    if (previousTaskId === undefined) delete process.env.HIVE_TASK_ID;
    else process.env.HIVE_TASK_ID = previousTaskId;
    if (previousTaskScope === undefined) delete process.env.HIVE_TASK_SCOPE;
    else process.env.HIVE_TASK_SCOPE = previousTaskScope;
  }
});

test('old hook-warning text in completed worker output is no longer a deferrable error', async () => {
  const { commands } = makeCommands();
  const { ctx } = makeCtx({
    startResult: {
      stopReason: 'completed',
      output: [{ type: 'text', text: '[hive] HIVE_AGENT is not set: lease enforcement skipped for this commit' }],
    },
  });
  const runner = makeRunner({ ctx, config: baseConfig(), commands });
  const result = await runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' } });
  assert.equal(result.state, 'done', 'hive-consensus 1.5.0 emits no such warning; stale text is ordinary output');
});

// ── reading lessons (hive recall) ─────────────────────────────────────────

test('every scope path and the repository root are read for lessons and the matches lead the prompt', async () => {
  const withScope = { ...card('c1'), scope: ['src/a.ts', 'src/b.ts'] };
  const lesson = { id: 'l1', status: 'confirmed', text: 'Prefer the focused test.' };
  const { commands, calls } = makeCommands({
    shown: withScope,
    recall: (repo, query) => (query === 'src/a.ts' || query === '.' ? [lesson] : []),
  });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const result = await runner.runCard({ repo: REPO, card: withScope, parent: { id: 'parent-1' } });

  assert.equal(result.state, 'done');
  const queries = calls.filter(([name]) => name === 'recall').map(([, query]) => query);
  assert.deepEqual(queries, ['src/a.ts', 'src/b.ts', '.']);
  const prompt = starts[0].prompt[0].text;
  assert.ok(prompt.includes('## Recalled experience (hive recall)'));
  assert.ok(prompt.includes('Prefer the focused test.'));
  assert.ok(prompt.indexOf('## Recalled experience (hive recall)') < prompt.indexOf('## Goal'), 'lessons lead the prompt');
});

test('a lesson written by an earlier card is read by the next card with the same scope', async () => {
  const lessons = [];
  const { commands } = makeCommands({
    shownById: { c1: { ...card('c1'), scope: ['src/a.ts'] }, c2: { ...card('c2'), scope: ['src/a.ts'] } },
    recall: (repo, query) => (query === 'src/a.ts' ? [...lessons] : []),
    heads: [BEFORE, AFTER, BEFORE, AFTER],
  });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  // The first card starts with no lessons and records one before finishing.
  await runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' } });
  assert.equal(starts[0].prompt[0].text.includes('## Recalled experience'), false);
  lessons.push({ id: 'l1', status: 'confirmed', text: 'Reuse the existing helper.' });

  // The second card on the same path reads it before it starts.
  const second = await runner.runCard({ repo: REPO, card: card('c2'), parent: { id: 'parent-1' } });
  assert.equal(second.state, 'done');
  const prompt = starts[1].prompt[0].text;
  assert.ok(prompt.includes('## Recalled experience (hive recall)'));
  assert.ok(prompt.includes('Reuse the existing helper.'));
  assert.ok(prompt.indexOf('Reuse the existing helper.') < prompt.indexOf('## Goal'));
});

test('a lesson read error is recorded on the run record, logged and never blocks the card', async () => {
  const repo = tempRunRepo();
  try {
    const withScope = { ...card('c1'), scope: ['src/a.ts'] };
    const logs = [];
    const { commands } = makeCommands({
      shown: withScope,
      recall: () => {
        throw new Error('hive recall exploded');
      },
    });
    const { ctx, starts } = makeCtx();
    const runner = makeRunner({
      ctx,
      config: baseConfig(),
      commands,
      log: (level, message) => logs.push([level, message]),
    });

    const result = await runner.runCard({ repo, card: withScope, parent: { id: 'parent-1' } });

    assert.equal(result.state, 'done', 'a lesson read failure must not block the card');
    assert.equal(starts.length, 1);
    assert.ok(logs.some(([level, message]) => level === 'warn' && /reading lessons failed/.test(message)));
    const stored = readRun(repo, 'c1');
    assert.deepEqual(stored.lessons, {
      count: 0,
      scopes: ['src/a.ts', '.'],
      error: 'hive recall exploded',
    });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('an empty lesson read is recorded as zero lessons and does not block the card', async () => {
  const repo = tempRunRepo();
  try {
    const { commands } = makeCommands();
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    assert.deepEqual(readRun(repo, 'c1').lessons, { count: 0, scopes: ['.'] });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a warning-free completed worker still passes normally', async () => {
  const { commands } = makeCommands();
  const { ctx } = makeCtx({
    startResult: { stopReason: 'completed', output: [{ type: 'text', text: 'committed abc123' }] },
  });
  const runner = makeRunner({ ctx, config: baseConfig(), commands });
  const result = await runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' } });
  assert.equal(result.state, 'done');
});

// ── last-run records (.hive/runs/<cardId>.json) ────────────────────────────

function tempRunRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-runs-round-'));
}

function readRun(repo, id) {
  return JSON.parse(fs.readFileSync(path.join(repo, '.hive', 'runs', id + '.json'), 'utf8'));
}

test('a done card writes the last-run record with the worker output and commit', async () => {
  const repo = tempRunRepo();
  try {
    const { commands } = makeCommands();
    const { ctx } = makeCtx({
      startResult: {
        stopReason: 'completed',
        output: [{ type: 'text', text: 'final answer' }],
        diagnostic: 'provider note',
      },
    });
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    const stored = readRun(repo, 'c1');
    assert.equal(stored.cardId, 'c1');
    assert.equal(stored.agent, 'dsh');
    assert.equal(stored.status, 'done');
    assert.equal(stored.exitCode, 0);
    assert.equal(stored.commit, AFTER);
    assert.equal(stored.sessionId, 'child-1', 'the done record keeps the worker Session id');
    assert.equal(stored.agentName, 'agent-1', 'the done record keeps the worker name');
    assert.equal(stored.output, 'final answer', 'only the final assistant text is stored, not the diagnostic');
    assert.deepEqual(stored.lessons, { count: 0, scopes: ['.'] }, 'every attempt records its lesson read');
    assert.equal(Number.isNaN(Date.parse(stored.startedAt)), false);
    assert.equal(Number.isNaN(Date.parse(stored.endedAt)), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('thinking, reasoning and tool blocks never reach the last-run record', async () => {
  const repo = tempRunRepo();
  try {
    const { commands } = makeCommands();
    const { ctx } = makeCtx({
      startResult: {
        stopReason: 'completed',
        output: [
          { type: 'reasoning', text: 'private chain of thought\nstep two' },
          { type: 'text', text: 'Done: merged the auth change.' },
          { type: 'tool-call', name: 'bash', arguments: { command: 'npm test -- auth' } },
        ],
        diagnostic: 'provider note',
      },
    });
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    const stored = readRun(repo, 'c1');
    assert.equal(stored.output, 'Done: merged the auth change.', 'only the text block of the final assistant message');
    assert.doesNotMatch(stored.output, /chain of thought/);
    assert.doesNotMatch(stored.output, /step two/);
    assert.doesNotMatch(stored.output, /npm test -- auth/);
    assert.doesNotMatch(stored.output, /provider note/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('with no typed text block the last non-empty text is the fallback', async () => {
  const repo = tempRunRepo();
  try {
    const { commands } = makeCommands();
    const { ctx } = makeCtx({
      startResult: { stopReason: 'completed', output: [{ type: 'reasoning', text: 'only reasoning text here' }] },
    });
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    assert.equal(readRun(repo, 'c1').output, 'only reasoning text here');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a failed card writes a failed last-run record with the failure output', async () => {
  const repo = tempRunRepo();
  try {
    const { commands } = makeCommands({ heads: [BEFORE] });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'failed');
    const stored = readRun(repo, 'c1');
    assert.equal(stored.status, 'failed');
    assert.equal(stored.exitCode, 1);
    assert.equal(stored.sessionId, 'child-1', 'a failed run started by a worker keeps its Session id');
    assert.equal(stored.agentName, 'agent-1');
    assert.match(stored.output, /no commit produced/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a card that throws while running still writes a failed last-run record', async () => {
  const repo = tempRunRepo();
  try {
    const { commands } = makeCommands();
    const { ctx } = makeCtx({ startThrows: new Error('activation exploded') });
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    await assert.rejects(runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } }));
    const stored = readRun(repo, 'c1');
    assert.equal(stored.status, 'failed');
    // The activation never existed, so there is no child Session to open.
    assert.equal(Object.hasOwn(stored, 'sessionId'), false);
    assert.equal(Object.hasOwn(stored, 'agentName'), false);
    assert.match(stored.output, /activation exploded/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('the opening running write and the terminal write carry the guard overlaps', async () => {
  const repo = tempRunRepo();
  try {
    const overlap = { key: 'src/a.ts', agent: 'agent-B', task: 'card-2', expiresAt: '2026-12-04T07:00:00.000Z' };
    const scoped = { ...card('c1'), scope: ['src/a.ts'] };
    const writes = [];
    const { commands } = makeCommands({
      shownById: { c1: scoped, c2: card('c2') },
      heads: [BEFORE, AFTER, BEFORE, AFTER],
      guardResult: (repoPath, paths, options) => (options.taskId === 'c1'
        ? { exitCode: 0, stdout: JSON.stringify({ granted: true, keys: paths, overlaps: [overlap] }), stderr: '' }
        : { exitCode: 0, stdout: JSON.stringify({ granted: true, keys: paths, overlaps: [] }), stderr: '' }),
    });
    const { ctx } = makeCtx();
    const runner = createRoundRunner({
      ctx,
      config: baseConfig(),
      commands,
      checkHook: () => {},
      writeRun: (target, value) => writes.push({ target, value: { ...value } }),
    });

    await runner.runCard({ repo, card: scoped, parent: { id: 'parent-1' } });
    assert.deepEqual(writes[0].value.overlaps, [overlap], 'the opening running write carries overlaps');
    assert.equal(writes[0].value.status, 'running');
    assert.deepEqual(writes.at(-1).value.overlaps, [overlap], 'the terminal write carries overlaps');
    assert.equal(writes.at(-1).value.status, 'done');

    // A second card whose guard reports nothing has no overlaps key at all.
    const clean = await runner.runCard({ repo, card: card('c2'), parent: { id: 'parent-1' } });
    assert.equal(clean.state, 'done');
    const cleanWrites = writes.filter((entry) => entry.value.cardId === 'c2');
    assert.ok(cleanWrites.length > 0);
    for (const entry of cleanWrites) {
      assert.equal(Object.hasOwn(entry.value, 'overlaps'), false, 'no overlaps key when none were announced');
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('two cards sharing one path: the second last-run record carries the overlap', async () => {
  const repo = tempRunRepo();
  try {
    const overlap = { key: 'src/a.ts', agent: 'dsh', task: 'c1', expiresAt: '2026-12-04T07:00:00.000Z' };
    const { commands } = makeCommands({
      shownById: {
        c1: { ...card('c1'), scope: ['src/a.ts'] },
        c2: { ...card('c2'), scope: ['src/a.ts'] },
      },
      guardResult: (repoPath, paths, options) => (options.taskId === 'c1'
        ? { exitCode: 0, stdout: JSON.stringify({ granted: true, keys: paths, overlaps: [] }), stderr: '' }
        : { exitCode: 0, stdout: JSON.stringify({ granted: true, keys: paths, overlaps: [overlap] }), stderr: '' }),
    });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });

    await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    await runner.runCard({ repo, card: card('c2'), parent: { id: 'parent-1' } });

    assert.equal(Object.hasOwn(readRun(repo, 'c1'), 'overlaps'), false);
    assert.deepEqual(readRun(repo, 'c2').overlaps, [overlap]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('the attempt starts as running and only the latest record survives', async () => {
  const repo = tempRunRepo();
  try {
    const writes = [];
    const { commands } = makeCommands();
    const { ctx } = makeCtx();
    const runner = createRoundRunner({
      ctx,
      config: baseConfig(),
      commands,
      checkHook: () => {},
      writeRun: (target, value) => writes.push({ target, value: { ...value } }),
    });
    await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(writes[0].value.status, 'running');
    assert.equal(writes[0].target, repo);
    assert.equal(Object.hasOwn(writes[0].value, 'sessionId'), false, 'the opening running write precedes activation');
    assert.equal(writes.at(-1).value.status, 'done');
    assert.equal(writes.at(-1).value.sessionId, 'child-1', 'the terminal write carries the worker Session id');

    // A real second attempt overwrites the same file instead of appending.
    const realRunner = makeRunner({ ctx, config: baseConfig(), commands });
    await realRunner.runCard({ repo, card: card('c2'), parent: { id: 'parent-1' } });
    await realRunner.runCard({ repo, card: card('c2'), parent: { id: 'parent-1' } });
    assert.deepEqual(fs.readdirSync(path.join(repo, '.hive', 'runs')).filter((name) => name.startsWith('c2')), ['c2.json']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('an in-progress card records the worker Session as soon as the activation starts', async () => {
  const repo = tempRunRepo();
  try {
    let resolveOutcome;
    const pending = new Promise((resolve) => {
      resolveOutcome = resolve;
    });
    const { commands } = makeCommands();
    const { ctx } = makeCtx({ startResult: pending });
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const running = runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });

    // The activation was accepted but its result has not settled: the record on
    // disk must already be the running one with the worker's Session identity.
    let inProgress = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      try {
        inProgress = readRun(repo, 'c1');
      } catch {
        inProgress = null;
      }
      if (inProgress !== null && inProgress.status === 'running' && inProgress.sessionId === 'child-1') break;
    }
    assert.equal(inProgress?.status, 'running', 'the record is still running while the worker works');
    assert.equal(inProgress.sessionId, 'child-1', 'the running record carries the worker Session id');
    assert.equal(inProgress.agentName, 'agent-1', 'the running record carries the worker name');
    assert.equal(inProgress.endedAt, null);
    assert.equal(inProgress.output, '');

    resolveOutcome({ stopReason: 'completed', output: [{ type: 'text', text: 'final answer' }] });
    const result = await running;
    assert.equal(result.state, 'done');
    const stored = readRun(repo, 'c1');
    assert.equal(stored.status, 'done');
    assert.equal(stored.sessionId, 'child-1', 'the terminal write keeps the worker Session id');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
// ── timeout and heartbeat ──────────────────────────────────────────────────

const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForActive(runner, repo, attempts = 200) {
  for (let index = 0; index < attempts; index += 1) {
    await waitMs(2);
    const runs = runner.activeRuns(repo);
    if (runs.length > 0 && runs[0].sessionId !== null) return runs[0];
  }
  return null;
}

test('a card exceeding cardTimeoutMs is aborted, failed, released and recorded', async () => {
  const repo = tempRunRepo();
  const scoped = { ...card('c1'), scope: ['src/a.ts'] };
  try {
    const { commands, calls } = makeCommands({ shown: scoped });
    const { ctx, disposed } = makeCtx({ startResult: () => new Promise(() => {}) });
    const runner = makeRunner({ ctx, config: { ...baseConfig(), cardTimeoutMs: 20 }, commands });

    const result = await runner.runCard({ repo, card: scoped, parent: { id: 'parent-1' } });

    assert.equal(result.state, 'failed');
    assert.match(result.reason, /task timeout after 20ms/);
    assert.ok(calls.some(([name, id]) => name === 'fail' && id === 'c1'));
    assert.ok(calls.some(([name]) => name === 'release'));
    assert.equal(runner.activeRuns(repo).length, 0);
    const stored = readRun(repo, 'c1');
    assert.equal(stored.status, 'failed');
    assert.match(stored.output, /timeout/);
    assert.ok(disposed() >= 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a running worker with no output for heartbeatWarnMs is marked heartbeat=warn', async () => {
  const { commands } = makeCommands();
  commands.head = async () => BEFORE; // HEAD never moves: no observable output
  const controller = new AbortController();
  const { ctx } = makeCtx({
    startResult: (request) => new Promise((resolve) => {
      request.signal?.addEventListener('abort', () => resolve({ stopReason: 'aborted' }), { once: true });
    }),
  });
  const runner = makeRunner({
    ctx,
    config: {
      ...baseConfig(),
      cardTimeoutMs: 60_000,
      heartbeatWarnMs: 20,
      heartbeatIntervalMs: 5,
    },
    commands,
  });

  const running = runner.runCard({
    repo: REPO,
    card: card('c1'),
    parent: { id: 'parent-1' },
    signal: controller.signal,
  });
  const active = await waitForActive(runner, REPO);
  assert.ok(active !== null);
  assert.equal(active.sessionId, 'child-1', 'status exposes the worker sessionId early');
  assert.equal(typeof active.startedAt, 'string');
  assert.equal(active.heartbeat, 'ok');

  await waitMs(60);
  const warned = runner.activeRuns(REPO)[0];
  assert.equal(warned.heartbeat, 'warn', 'no-output worker is marked in status');
  assert.equal(warned.sessionId, 'child-1');

  controller.abort();
  await running;
  assert.equal(runner.activeRuns(REPO).length, 0);
});
test('workers are parented to the registered queen session', async () => {
  const repo = tempRunRepo();
  try {
    const queen = { id: 'queen-session', session: { id: 'queen-session' } };
    const { commands } = makeCommands();
    const { ctx, starts } = makeCtx();
    const runner = makeRunner({
      ctx,
      config: baseConfig(),
      commands,
      parentProvider: async () => ({ agent: queen, source: 'queen', sessionId: 'queen-session' }),
    });

    const result = await runner.runCard({
      repo,
      card: card('c1'),
      parent: { id: 'user-session-agent' },
    });
    assert.equal(result.state, 'done');
    assert.equal(starts[0].parent, queen, 'activation parent must be the registered queen Session');
    assert.equal(readRun(repo, 'c1').parentSource, 'queen');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('live status workers carry parentSource=queen while the card runs', async () => {
  const queen = { id: 'queen-session', session: { id: 'queen-session' } };
  const controller = new AbortController();
  const { commands } = makeCommands();
  const { ctx } = makeCtx({
    startResult: (request) => new Promise((resolve) => {
      request.signal?.addEventListener('abort', () => resolve({ stopReason: 'aborted' }), { once: true });
    }),
  });
  const runner = makeRunner({
    ctx,
    config: baseConfig(),
    commands,
    parentProvider: async () => ({ agent: queen, source: 'queen', sessionId: 'queen-session' }),
  });

  const running = runner.runCard({
    repo: REPO,
    card: card('c1'),
    parent: { id: 'caller' },
    signal: controller.signal,
  });
  const active = await waitForActive(runner, REPO);
  assert.ok(active !== null);
  assert.equal(active.parentSource, 'queen');

  controller.abort();
  await running;
});

// ── supervision anomalies ──────────────────────────────────────────────────

test('a card timeout emits a card-timeout anomaly for the queen', async () => {
  const repo = tempRunRepo();
  try {
    const events = [];
    const { commands } = makeCommands();
    const { ctx } = makeCtx({ startResult: () => new Promise(() => {}) });
    const runner = makeRunner({
      ctx,
      config: { ...baseConfig(), cardTimeoutMs: 20 },
      commands,
      onAnomaly: (event) => events.push(event),
    });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'failed');
    const kinds = events.map((event) => event.kind);
    assert.ok(kinds.includes('card-timeout'), 'timeout is reported as an anomaly');
    const timeout = events.find((event) => event.kind === 'card-timeout');
    assert.equal(timeout.cardId, 'c1');
    assert.equal(timeout.role, 'coder');
    assert.equal(timeout.repo, repo);
    assert.match(timeout.detail, /task timeout after 20ms/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a stalled heartbeat emits a heartbeat-warn anomaly', async () => {
  const { commands } = makeCommands();
  commands.head = async () => BEFORE;
  const events = [];
  const controller = new AbortController();
  const { ctx } = makeCtx({
    startResult: (request) => new Promise((resolve) => {
      request.signal?.addEventListener('abort', () => resolve({ stopReason: 'aborted' }), { once: true });
    }),
  });
  const runner = makeRunner({
    ctx,
    config: { ...baseConfig(), cardTimeoutMs: 60_000, heartbeatWarnMs: 20, heartbeatIntervalMs: 5 },
    commands,
    onAnomaly: (event) => events.push(event),
  });
  const running = runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' }, signal: controller.signal });
  assert.ok(await waitForActive(runner, REPO));
  await waitMs(60);
  const warn = events.find((event) => event.kind === 'heartbeat-warn');
  assert.ok(warn !== undefined, 'heartbeat warn is reported as an anomaly');
  assert.equal(warn.cardId, 'c1');
  assert.match(warn.detail, /no commit observed/);
  controller.abort();
  await running;
});

test('a queen abort stops the live worker and fails the card with her reason', async () => {
  const { commands, calls } = makeCommands();
  const { ctx } = makeCtx({
    startResult: (request) => new Promise((resolve) => {
      request.signal?.addEventListener('abort', () => resolve({ stopReason: 'aborted' }), { once: true });
    }),
  });
  const runner = makeRunner({ ctx, config: { ...baseConfig(), cardTimeoutMs: 60_000 }, commands });
  const running = runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' } });
  const active = await waitForActive(runner, REPO);
  assert.ok(active !== null);
  assert.deepEqual(runner.abortCard(REPO, 'c1', 'goal changed: replaced by c2'), { aborted: true, cardId: 'c1' });
  const result = await running;
  assert.equal(result.state, 'failed');
  assert.match(result.reason, /aborted on request: goal changed: replaced by c2/);
  assert.equal(runner.activeRuns(REPO).length, 0);
  assert.ok(calls.some(([name]) => name === 'fail'), 'the card is recorded failed');
  // Aborting an unknown or finished card is a no-op.
  assert.deepEqual(runner.abortCard(REPO, 'c1', 'again'), { aborted: false, cardId: 'c1' });
});

test('a failing anomaly sink never fails the card', async () => {
  const repo = tempRunRepo();
  try {
    const { commands } = makeCommands();
    const { ctx } = makeCtx({ startResult: () => new Promise(() => {}) });
    const runner = makeRunner({
      ctx,
      config: { ...baseConfig(), cardTimeoutMs: 20 },
      commands,
      onAnomaly: () => {
        throw new Error('sink down');
      },
    });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'failed', 'the card verdict is unchanged');
    assert.match(result.reason, /task timeout/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('recoverOrphans releases/reopens dead and foreign claims but skips active workers', async () => {
  const { commands, calls } = makeCommands();
  const claimed = [
    { id: 'c1', state: 'claimed', owner: 'dsh', scope: ['src/a.ts'], claimedUntil: '2020-01-01T00:00:00.000Z' },
    { id: 'c2', state: 'claimed', owner: 'other', scope: ['src/b.ts'] },
    { id: 'c3', state: 'claimed', owner: 'dsh', scope: [], claimedUntil: '2020-01-01T00:00:00.000Z' },
    { id: 'c4', state: 'claimed', owner: 'dsh', scope: ['src/d.ts'] },
  ];
  commands.list = async (repo, options) => {
    calls.push(['list', repo, options]);
    return claimed;
  };
  commands.reopen = async (repo, id, options) => {
    calls.push(['reopen', id, options]);
    return { id };
  };
  const { ctx } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const result = await runner.recoverOrphans(REPO, { activeCardIds: new Set(['c4']) });

  assert.deepEqual(result.orphans, ['c1', 'c3', 'c2'], 'foreign non-runner claims are released too');
  assert.deepEqual(result.recovered, ['c1', 'c3']);
  assert.deepEqual(result.failed, []);
  const released = calls.filter(([name]) => name === 'release').map(([, paths]) => paths);
  assert.deepEqual(released, [['src/a.ts'], ['src/b.ts']], 'own and foreign claims with scopes release announcements');
  const reopened = calls.filter(([name]) => name === 'reopen').map(([, id]) => id);
  assert.deepEqual(reopened, ['c1', 'c2', 'c3']);
  assert.equal(calls.some(([name, id]) => name === 'reopen' && id === 'c4'), false);
  assert.equal(calls.some(([name]) => name === 'release'), true);
  assert.deepEqual(calls.find(([name]) => name === 'list')[2].state, 'claimed');
});
test('a reserved worker child id is visible in activeRuns before activation resolves', async () => {
  const { commands } = makeCommands();
  const { ctx } = makeCtx();
  const subagents = ctx.get('subagents');
  subagents.getProvider = () => ({ name: 'spawn', prepareContinuable() {} });
  let releaseActivation;
  const activationGate = new Promise((resolve) => { releaseActivation = resolve; });
  const starts = [];
  subagents.startActivation = async (request) => {
    starts.push(request);
    return activationGate;
  };
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const running = runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' } });
  for (let attempt = 0; attempt < 100 && starts.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(starts.length, 1);
  const reserved = starts[0].childId;
  assert.equal(typeof reserved, 'string');
  assert.ok(reserved.length > 0);
  const active = runner.activeRuns(REPO);
  assert.equal(active.length, 1);
  assert.equal(active[0].sessionId, reserved, 'the reserved worker id is already in activeRuns');

  releaseActivation({
    childId: reserved,
    name: 'agent-1',
    result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }),
    dispose: async () => {},
  });
  const result = await running;
  assert.equal(result.state, 'done');
});

test('onSettled fires once when a card reaches a terminal state', async () => {
  const settled = [];
  const { commands } = makeCommands();
  const { ctx } = makeCtx();
  const runner = makeRunner({
    ctx,
    config: baseConfig(),
    commands,
    onSettled: (event) => settled.push(event),
  });
  const result = await runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' } });
  assert.equal(result.state, 'done');
  assert.equal(settled.length, 1);
  assert.equal(settled[0].repo, REPO);
  assert.equal(settled[0].cardId, 'c1');
  assert.equal(settled[0].status, 'done');
});

test('parentProvider receives the repository so workers use that repo queen', async () => {
  const repo = tempRunRepo();
  try {
    const queen = { id: 'queen-session', session: { id: 'queen-session' } };
    const { commands } = makeCommands();
    const { ctx, starts } = makeCtx();
    const seen = [];
    const runner = makeRunner({
      ctx,
      config: baseConfig(),
      commands,
      parentProvider: async (_explicit, target) => {
        seen.push(target);
        return { agent: queen, source: 'queen', sessionId: 'queen-session' };
      },
    });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'caller' } });
    assert.equal(result.state, 'done');
    assert.deepEqual(seen, [repo]);
    assert.equal(starts[0].parent, queen);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('service worker prompt carries the detached start, metadata and health contract', () => {
  const prompt = renderPrompt({
    id: 'svc-web',
    title: 'Restart web',
    role: 'service',
    tags: ['service', 'service:web'],
    acceptance: 'curl -sf http://127.0.0.1:5173/health >/dev/null',
  }, [], null, {
    name: 'web',
    command: 'node server.js',
    port: 5173,
    health: 'http://127.0.0.1:5173/health',
    startCommand: 'setsid nohup node server.js >> .hive/services/web.log 2>&1 &',
  });
  assert.match(prompt, /Long-running service contract/);
  assert.match(prompt, /setsid nohup node server\.js/);
  assert.match(prompt, /\.hive\/services\/web\.json/);
  assert.match(prompt, /curl -sf http:\/\/127\.0\.0\.1:5173\/health/);
  assert.match(prompt, /outlive this worker session/);
});

test('service card dispatch loads the declaration into the worker prompt', async () => {
  const repo = tempRunRepo();
  try {
    fs.mkdirSync(path.join(repo, '.hive'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hive', 'services.yaml'), [
      'services:',
      '  - name: web',
      '    command: node server.js',
      '    port: 5173',
      '    health: http://127.0.0.1:5173/health',
    ].join('\n'));
    const shownCard = { id: 'svc-web', role: 'service', title: 'Restart web', tags: ['service', 'service:web'], acceptance: 'curl -sf http://127.0.0.1:5173/health >/dev/null' };
    const { commands } = makeCommands({ shown: shownCard });
    const { ctx, starts } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({
      repo,
      card: shownCard,
      parent: { id: 'caller' },
    });
    assert.equal(result.state, 'done');
    const text = starts[0].prompt[0].text;
    assert.match(text, /Long-running service contract/);
    assert.match(text, /setsid nohup node server\.js/);
    assert.match(text, /\.hive\/services\/web\.json/);
    assert.match(text, /curl -sf http:\/\/127\.0\.0\.1:5173\/health/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('worker completion CLI calls are attributed to worker:<role>', async () => {
  const { commands, calls } = makeCommands();
  const { ctx } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });
  const result = await runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'caller' } });
  assert.equal(result.state, 'done');
  const done = calls.find(([name]) => name === 'done');
  assert.ok(done !== undefined);
  assert.equal(done[2].agent, 'dsh');
  assert.equal(done[2].eventActor, 'worker:coder');
  // Claim identity stays the runner identity so restart recovery still matches.
  const claim = calls.find(([name]) => name === 'claim');
  assert.equal(claim[2].agent, 'dsh');
  assert.equal(claim[2].eventActor, 'worker:coder');
});

test('worker claim/guard/release events use worker:<role> while the owner stays the runner identity', async () => {
  const repo = tempRunRepo();
  try {
    const shown = { id: 'c1', role: 'coder', title: 'Scoped change', scope: ['src/a.ts'], acceptance: '' };
    const { commands, calls } = makeCommands({ shown });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo, card: shown, parent: { id: 'caller' } });
    assert.equal(result.state, 'done');
    const claim = calls.find(([name]) => name === 'claim');
    assert.equal(claim[2].agent, 'dsh');
    assert.equal(claim[2].eventActor, 'worker:coder');
    const guard = calls.find(([name]) => name === 'guard');
    assert.equal(guard[2].agent, 'dsh');
    assert.equal(guard[2].eventActor, 'worker:coder');
    const release = calls.find(([name]) => name === 'release');
    assert.equal(release[2].agent, 'dsh');
    assert.equal(release[2].eventActor, 'worker:coder');
    const done = calls.find(([name]) => name === 'done');
    assert.equal(done[2].agent, 'dsh');
    assert.equal(done[2].eventActor, 'worker:coder');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('pausing a repository aborts in-flight workers but keeps the claim', async () => {
  const { commands, calls } = makeCommands();
  const anomalies = [];
  const { ctx } = makeCtx({
    startResult: (request) => new Promise((resolve) => {
      request.signal?.addEventListener('abort', () => resolve({ stopReason: 'aborted' }), { once: true });
    }),
  });
  const runner = makeRunner({
    ctx,
    config: { ...baseConfig(), cardTimeoutMs: 60_000 },
    commands,
    onAnomaly: (event) => anomalies.push(event),
  });
  const running = runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' } });
  const active = await waitForActive(runner, REPO);
  assert.ok(active !== null);
  assert.deepEqual(runner.pauseWorkers(REPO, 'manual pause'), { aborted: ['c1'] });
  const result = await running;
  assert.equal(result.state, 'claimed');
  assert.equal(calls.filter(([name]) => name === 'claim').length, 1, 'pause does not re-claim');
  assert.equal(calls.some(([name]) => name === 'fail'), false, 'pause does not fail the card');
  assert.equal(calls.some(([name]) => name === 'reopen'), false, 'pause does not reopen the card');
  assert.ok(anomalies.some((event) => event.kind === 'worker-aborted'));
  assert.equal(runner.activeRuns(REPO).length, 0);
});

test('a resumed claimed card runs without claiming again and gets the continue prompt', async () => {
  const shown = { ...card('c1'), state: 'claimed', owner: 'dsh', scope: [], claimedAt: new Date(Date.now() - 1_000).toISOString() };
  const { commands, calls } = makeCommands({ shown });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });
  const result = await runner.runCard({ repo: REPO, card: shown, claimed: true, resumed: true, parent: { id: 'parent-1' } });
  assert.equal(result.state, 'done');
  assert.equal(calls.filter(([name]) => name === 'claim').length, 0, 'resume reuses the claim');
  assert.match(starts[0].prompt[0].text, /Resumed after a supervisor pause/);
  assert.match(starts[0].prompt[0].text, /continue from the point where it stopped/);
});


test('worker prompt bounds lessons to 3/2KiB and the task description to 4KiB', () => {
  const lessons = Array.from({ length: 8 }, (_, index) => ({
    status: 'confirmed',
    text: 'lesson-' + String(index) + ' ' + 'x'.repeat(200),
  }));
  assert.equal(limitLessons(lessons).length, PROMPT_LIMITS.lessons);
  const renderedLessons = limitLessons(lessons).reduce((bytes, lesson) => bytes + Buffer.byteLength('- [' + lesson.status + '] ' + lesson.text + '\n'), 0);
  assert.ok(renderedLessons <= PROMPT_LIMITS.lessonBytes, 'lesson bytes ' + renderedLessons);
  const prompt = renderPrompt({
    id: 'c1',
    title: 'Title',
    role: 'coder',
    goal: 'G'.repeat(10_000),
    scope: [],
    acceptance: '',
    tasks: [{ id: 'other', title: 'whole tree must not leak' }],
    events: [{ detail: 'event detail must not leak' }],
  }, lessons);
  assert.ok(Buffer.byteLength(prompt) <= PROMPT_LIMITS.promptBytes, 'prompt is bounded, got ' + Buffer.byteLength(prompt));
  assert.equal((prompt.match(/lesson-/g) ?? []).length <= PROMPT_LIMITS.lessons, true);
  assert.ok(prompt.includes('…'), 'the long goal is truncated with a marker');
  assert.equal(prompt.includes('whole tree must not leak'), false);
  assert.equal(prompt.includes('event detail must not leak'), false);
});

test('a failed acceptance is verified once and fails the card without another worker turn', async () => {
  const { commands, calls } = makeCommands({
    acceptanceResult: { exitCode: 1, stdout: '', stderr: 'tests failed once' },
    shown: { ...card('c1'), acceptance: 'npm test' },
  });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });
  const result = await runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' } });
  assert.equal(result.state, 'failed');
  assert.equal(starts.length, 1, 'one worker turn only');
  assert.equal(calls.filter(([name]) => name === 'acceptance').length, 1, 'acceptance runs once');
  assert.equal(calls.filter(([name]) => name === 'done').length, 0);
});


test('a committed task whose worker session is gone is finished by the supervisor', async () => {
  const repo = tempRunRepo();
  try {
    fs.mkdirSync(path.join(repo, '.hive', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hive', 'runs', 'c1.json'), JSON.stringify({
      cardId: 'c1',
      status: 'running',
      heartbeat: 'ok',
      commit: 'deadbeefcafe',
    }));
    const shown = { ...card('c1'), state: 'claimed', owner: 'dsh', scope: [], acceptance: '', claimedUntil: '2020-01-01T00:00:00.000Z' };
    const { commands, calls } = makeCommands({ claimedCards: [shown] });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.reconcileClaims(repo, { activeCardIds: new Set() });
    assert.deepEqual(result.done, ['c1']);
    assert.equal(result.reopened.length, 0);
    assert.ok(calls.some(([name, id, options]) => name === 'done' && id === 'c1' && options.sha === 'deadbeefcafe'));
    assert.equal(calls.some(([name]) => name === 'claim'), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a committed task with a failed acceptance is reopened instead of left running', async () => {
  const repo = tempRunRepo();
  try {
    fs.mkdirSync(path.join(repo, '.hive', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hive', 'runs', 'c1.json'), JSON.stringify({ cardId: 'c1', commit: 'deadbeefcafe', status: 'running' }));
    const shown = { ...card('c1'), state: 'claimed', owner: 'dsh', scope: [], acceptance: 'npm test', claimedUntil: '2020-01-01T00:00:00.000Z' };
    const { commands, calls } = makeCommands({
      claimedCards: [shown],
      acceptanceResult: { exitCode: 1, stdout: '', stderr: 'red' },
    });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.reconcileClaims(repo, { activeCardIds: new Set() });
    assert.deepEqual(result.reopened, ['c1']);
    assert.equal(result.done.length, 0);
    assert.ok(calls.some(([name, id, options]) => name === 'reopen' && id === 'c1' && /expired claim/.test(options.reason)));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('an expired claim is recovered even without a live worker', async () => {
  const repo = tempRunRepo();
  try {
    const shown = { ...card('c1'), state: 'claimed', owner: 'other', scope: [], claimedUntil: '2020-01-01T00:00:00.000Z' };
    const { commands, calls } = makeCommands({ claimedCards: [shown] });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.reconcileClaims(repo, { activeCardIds: new Set() });
    assert.deepEqual(result.foreignReleased, ['c1'], 'a non-runner expired claim is released, not dispatched');
    assert.deepEqual(result.reopened, []);
    assert.ok(calls.some(([name, id]) => name === 'reopen' && id === 'c1'));
    const events = fs.readFileSync(path.join(repo, '.hive', 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(events.at(-1).kind, 'foreign_claim_released');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('lead identity claims are released and recorded as an event', async () => {
  const repo = tempRunRepo();
  try {
    const shown = { ...card('c1'), state: 'claimed', owner: 'lead', scope: ['src/a.js'], claimedUntil: '2999-01-01T00:00:00.000Z' };
    const { commands, calls } = makeCommands({ claimedCards: [shown] });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.reconcileClaims(repo, { activeCardIds: new Set() });
    assert.deepEqual(result.leadReleased, ['c1']);
    assert.ok(calls.some(([name, id]) => name === 'reopen' && id === 'c1'));
    const events = fs.readFileSync(path.join(repo, '.hive', 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(events.at(-1).kind, 'lead_claim_released');
    assert.equal(events.at(-1).task, 'c1');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('paused claims survive unless expired or owned by lead', async () => {
  const repo = tempRunRepo();
  try {
    const live = { ...card('live'), state: 'claimed', owner: 'dsh', scope: [], claimedUntil: '2999-01-01T00:00:00.000Z' };
    const expired = { ...card('old'), state: 'claimed', owner: 'dsh', scope: [], claimedUntil: '2020-01-01T00:00:00.000Z' };
    const { commands, calls } = makeCommands({ claimedCards: [live, expired] });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.reconcileClaims(repo, { activeCardIds: new Set(), paused: true });
    assert.deepEqual(result.reopened, ['old']);
    assert.equal(result.reopened.includes('live'), false, 'the paused unexpired claim is kept for resume');
    assert.equal(calls.some(([name, id]) => name === 'reopen' && id === 'live'), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('expired own claims are recovered even while the repository is paused', async () => {
  const repo = tempRunRepo();
  try {
    const shown = { ...card('c1'), state: 'claimed', owner: 'dsh', scope: [], claimedUntil: '2020-01-01T00:00:00.000Z' };
    const { commands, calls } = makeCommands({ claimedCards: [shown] });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.reconcileClaims(repo, { activeCardIds: new Set(), paused: true });
    assert.deepEqual(result.reopened, ['c1']);
    assert.ok(calls.some(([name, id, options]) => name === 'reopen' && id === 'c1' && /expired claim/.test(options.reason)));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a superseded claimed task is never completed from a stale run commit', async () => {
  const repo = tempRunRepo();
  try {
    fs.mkdirSync(path.join(repo, '.hive', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hive', 'runs', 'c1.json'), JSON.stringify({ cardId: 'c1', commit: 'deadbeefcafe', status: 'running', heartbeat: 'ok' }));
    const shown = { ...card('c1'), state: 'claimed', owner: 'dsh', scope: [], acceptance: '', superseded: true, claimedUntil: '2999-01-01T00:00:00.000Z' };
    const { commands, calls } = makeCommands({ claimedCards: [shown] });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.reconcileClaims(repo, { activeCardIds: new Set() });
    assert.deepEqual(result.reopened, ['c1']);
    assert.deepEqual(result.done, []);
    assert.equal(calls.some(([name]) => name === 'done'), false);
    assert.equal(calls.some(([name]) => name === 'acceptance'), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('an active worker claim is never touched by reconciliation', async () => {
  const repo = tempRunRepo();
  try {
    const shown = { ...card('c1'), state: 'claimed', owner: 'dsh', scope: [], claimedUntil: '2999-01-01T00:00:00.000Z' };
    const { commands, calls } = makeCommands({ claimedCards: [shown] });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.reconcileClaims(repo, { activeCardIds: new Set(['c1']) });
    assert.deepEqual(result.checked, 1);
    assert.deepEqual(result.reopened, []);
    assert.deepEqual(result.done, []);
    assert.equal(calls.some(([name]) => name === 'reopen' || name === 'done'), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a done claim conflict is explicit, evidence-bearing and deferrable', async () => {
  const repo = tempRunRepo();
  try {
    const error = new Error('task pending, not claimed');
    error.code = 'hive/command-failed';
    const { commands } = makeCommands({ doneError: error });
    const anomalies = [];
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands, onAnomaly: (event) => anomalies.push(event) });
    await assert.rejects(
      () => runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } }),
      (failure) => {
        assert.equal(failure.code, 'hive/done-claim-conflict');
        assert.equal(failure.deferrable, true);
        assert.match(failure.message, /task pending, not claimed/);
        return true;
      },
    );
    assert.ok(anomalies.some((event) => event.kind === 'done-claim-conflict'));
    const stored = readRun(repo, 'c1');
    assert.equal(stored.status, 'failed');
    assert.equal(stored.conflict, true);
    assert.match(stored.reason, /not claimed/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a valid non-expired claim from a live worker is not stolen just because activeRuns is empty', async () => {
  const repo = tempRunRepo();
  try {
    const shown = { ...card('c1'), state: 'claimed', owner: 'dsh', scope: [], claimedUntil: '2999-01-01T00:00:00.000Z' };
    const { commands, calls } = makeCommands({ claimedCards: [shown] });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.reconcileClaims(repo, { activeCardIds: new Set() });
    assert.deepEqual(result.reopened, []);
    assert.deepEqual(result.done, []);
    assert.equal(calls.some(([name]) => name === 'reopen' || name === 'done'), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

function writePreviousRun(repo, id, overrides = {}) {
  const runDir = path.join(repo, '.hive', 'runs');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, id + '.json'), JSON.stringify({
    cardId: id,
    status: 'failed',
    endedAt: '2026-12-06T10:00:00.000Z',
    reason: 'acceptance failed: npm test returned 1',
    output: 'implemented the parser\nremaining: wire the CLI\n',
    commit: 'abcdef1234567890abcdef1234567890abcdef12',
    ...overrides,
  }, null, 2));
}

test('a retry prompt carries the previous attempt and continuation instructions', async () => {
  const repo = tempRunRepo();
  try {
    writePreviousRun(repo, 'c1');
    const shown = {
      ...card('c1'),
      attempt: 2,
      reason: 'continue the unfinished CLI wiring',
      scope: ['src/parser.ts'],
      acceptance: 'npm test',
    };
    const { commands } = makeCommands({ shown, heads: [BEFORE, AFTER] });
    const { ctx, starts } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo, card: shown, parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    const prompt = starts[0].prompt[0].text;
    assert.match(prompt, /## Previous attempt \(retry — continue, do not restart\)/);
    assert.match(prompt, /Task attempt: 2/);
    assert.match(prompt, /Last run status: failed/);
    assert.match(prompt, /acceptance failed: npm test returned 1/);
    assert.match(prompt, /implemented the parser/);
    assert.match(prompt, /remaining: wire the CLI/);
    assert.match(prompt, /abcdef123456/);
    assert.match(prompt, /## Continuation instructions \(mandatory\)/);
    assert.match(prompt, /First inspect the repository current state/);
    assert.match(prompt, /Do not redo work/);
    assert.match(prompt, /Continue from the first unfinished part/);
    assert.match(prompt, /Do not reset, widen or replace the scope or acceptance/);
    assert.match(prompt, /## Scope \(edit only these paths\)[\s\S]*- src\/parser\.ts/);
    assert.match(prompt, /## Acceptance \(the runner will run this\)[\s\S]*npm test/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a first dispatch prompt has no previous-attempt section', async () => {
  const repo = tempRunRepo();
  try {
    const { commands } = makeCommands({ shown: card('c1'), heads: [BEFORE, AFTER] });
    const { ctx, starts } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    assert.doesNotMatch(starts[0].prompt[0].text, /## Previous attempt/);
    assert.doesNotMatch(starts[0].prompt[0].text, /## Continuation instructions/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a Merge-Conflict trailer creates one coder follow-up task and an event', async () => {
  const repo = tempRunRepo();
  try {
    const trailer = 'feat: merge work\n\nMerge-Conflict: src/a.ts\nConflicted-Paths: src/a.ts src/b.ts\n';
    const { commands, calls } = makeCommands({
      shown: card('c1'),
      tasks: [],
      commitMessage: trailer,
      addResult: { id: 'fix-merge-1', title: 'created' },
    });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    const add = calls.find(([name]) => name === 'add');
    assert.ok(add, 'follow-up add was called');
    assert.equal(add[2].title, '解决合并冲突：src/a.ts');
    assert.equal(add[2].role, 'coder');
    assert.deepEqual(add[2].scope, ['src/a.ts', 'src/b.ts']);
    assert.match(add[2].acceptance, /! git grep -n '<<<<<<<' --/);
    assert.match(add[2].acceptance, /pnpm -s build/);
    assert.match(add[2].goal, /c1/);
    assert.match(add[2].goal, /mc-bbbbbbbbbbbb/);
    const events = fs.readFileSync(path.join(repo, '.hive', 'events.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    const event = events.find((entry) => entry.kind === 'merge_conflict_created');
    assert.ok(event);
    assert.equal(event.task, 'c1');
    assert.equal(event.commit, AFTER);
    assert.deepEqual(event.conflictPaths, ['src/a.ts', 'src/b.ts']);
    assert.equal(event.followUpTask, 'fix-merge-1');
    assert.equal(event.created, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a commit without a Merge-Conflict trailer creates no follow-up task', async () => {
  const repo = tempRunRepo();
  try {
    const { commands, calls } = makeCommands({ shown: card('c1'), commitMessage: 'feat: no conflict here\n' });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    assert.equal(calls.some(([name]) => name === 'add'), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a duplicate merge-conflict follow-up is skipped and recorded as deduped', async () => {
  const repo = tempRunRepo();
  try {
    const trailer = 'feat: merge work\n\nMerge-Conflict: src/a.ts\n';
    const { commands, calls } = makeCommands({
      shown: card('c1'),
      tasks: [{ id: 'fix-existing', title: '解决合并冲突：src/a.ts', tags: [] }],
      commitMessage: trailer,
    });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(calls.some(([name]) => name === 'add'), false);
    const events = fs.readFileSync(path.join(repo, '.hive', 'events.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    const event = events.find((entry) => entry.kind === 'merge_conflict_created');
    assert.equal(event.created, false);
    assert.equal(event.followUpTask, 'fix-existing');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('done records the injected lesson ids with outcome pass', async () => {
  const repo = tempRunRepo();
  try {
    const { commands, calls } = makeCommands({
      shown: card('c1'),
      lessons: [{ id: 'lesson-1', text: 'Use the helper.' }, { id: 'lesson-2', text: 'Run focused tests.' }],
    });
    const { ctx, starts } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    const record = readRun(repo, 'c1');
    assert.deepEqual(record.lessons.ids, ['lesson-1', 'lesson-2']);
    const prompt = starts[0].prompt[0].text;
    assert.match(prompt, /<!-- hive-lesson-ids: lesson-1,lesson-2 -->/);
    const call = calls.find(([name]) => name === 'lessonRecord');
    assert.ok(call);
    assert.deepEqual(call[2], ['lesson-1', 'lesson-2']);
    assert.equal(call[3], 'pass');
    assert.equal(call[4], 'c1');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('failed records injected lesson ids with outcome fail', async () => {
  const repo = tempRunRepo();
  try {
    const { commands, calls } = makeCommands({
      shown: { ...card('c1'), acceptance: 'npm test' },
      lessons: [{ id: 'lesson-1', text: 'Use the helper.' }],
      acceptanceResult: { exitCode: 1, stdout: '', stderr: 'tests failed' },
    });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'failed');
    const call = calls.find(([name]) => name === 'lessonRecord');
    assert.ok(call);
    assert.equal(call[3], 'fail');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('no injected lessons skips lesson outcome recording', async () => {
  const repo = tempRunRepo();
  try {
    const { commands, calls } = makeCommands({ shown: card('c1'), lessons: [] });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    assert.equal(calls.some(([name]) => name === 'lessonRecord'), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('lesson outcome command failure never changes a done result', async () => {
  const repo = tempRunRepo();
  try {
    const { commands } = makeCommands({
      shown: card('c1'),
      lessons: [{ id: 'lesson-1', text: 'Use the helper.' }],
      lessonRecordError: new Error('lesson record unavailable'),
    });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    assert.equal(readRun(repo, 'c1').status, 'done');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('scope-matched lessons are top-k by weight', () => {
  const lessons = [
    { id: 'a', text: 'matched-low', scope: 'src/a.ts', weight: 1 },
    { id: 'b', text: 'matched-high', scope: 'src/a.ts', weight: 9 },
    { id: 'c', text: 'matched-mid', scope: 'src/a.ts', weight: 5 },
    { id: 'd', text: 'other-scope', scope: 'src/z.ts', weight: 100 },
    { id: 'e', text: 'root', scope: '.', weight: 2 },
  ];
  const selected = selectPromptLessons(lessons, ['src/a.ts'], 3);
  assert.deepEqual(selected.map((lesson) => lesson.id), ['b', 'c', 'e']);
});

test('prompt announcements are only the delta since the previous run', async () => {
  const repo = tempRunRepo();
  try {
    fs.mkdirSync(path.join(repo, '.hive'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hive', 'events.jsonl'), JSON.stringify({ kind: 'old-announcement', task: 'c1' }) + '\n');
    const { commands } = makeCommands({ shown: card('c1') });
    const { ctx, starts } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(starts[0].prompt[0].text.includes('New announcements'), false, 'first run has no previous cursor');
    assert.equal(typeof readRun(repo, 'c1').eventCursor, 'string');

    fs.appendFileSync(path.join(repo, '.hive', 'events.jsonl'), JSON.stringify({ kind: 'new-announcement', task: 'c1' }) + '\n');
    await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    const second = starts[1].prompt[0].text;
    assert.match(second, /New announcements since the previous run/);
    assert.match(second, /new-announcement/);
    assert.equal(second.includes('old-announcement'), false, 'only the delta is injected');

    await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(starts[2].prompt[0].text.includes('New announcements'), false, 'no delta omits the section');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('worker effort defaults to low and is recorded without changing activation yet', async () => {
  const repo = tempRunRepo();
  try {
    const { commands } = makeCommands({ shown: card('c1') });
    const { ctx, starts } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    assert.deepEqual(readRun(repo, 'c1').effort, { requested: 'low', effective: 'low', downgraded: false });
    assert.equal(Object.hasOwn(starts[0], 'reasoningEffort'), false, 'activation wiring waits for exec-research');
    assert.equal(Object.hasOwn(starts[0], 'effort'), false, 'activation wiring waits for exec-research');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('capability enabled passes task model/effort to the new worker session', async () => {
  const repo = tempRunRepo();
  try {
    const shown = { ...card('c1'), model: 'model-x', effort: 'high' };
    const { commands } = makeCommands({ shown });
    const { ctx, starts } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands, modelCapability: () => ({ enabled: true, provider: 'p', model: 'model-x', modelAllowed: true, supportedEfforts: ['low', 'high'] }) });
    const result = await runner.runCard({ repo, card: shown, parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    assert.equal(Object.hasOwn(starts[0], 'model'), false, 'top-level model is ignored by DSH');
    assert.deepEqual(starts[0].agentOptions, { provider: 'p', model: 'model-x', reasoningEffort: 'high' });
    const record = readRun(repo, 'c1');
    assert.equal(record.capabilityStatus, 'enabled');
    assert.equal(record.model, 'model-x');
    assert.notEqual(record.capabilityGap, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('capability disabled inherits the parent model/effort and records one gap', async () => {
  const repo = tempRunRepo();
  try {
    const shown = { ...card('c1'), model: 'model-x', effort: 'high' };
    const { commands } = makeCommands({ shown });
    const { ctx, starts } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands, modelCapability: () => false });
    const result = await runner.runCard({ repo, card: shown, parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    assert.equal(starts[0].agentOptions, undefined);
    const record = readRun(repo, 'c1');
    assert.equal(record.capabilityStatus, 'disabled');
    assert.equal(record.capabilityGap, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a host rejection of task hints falls back once and never fails the task', async () => {
  const repo = tempRunRepo();
  try {
    const shown = { ...card('c1'), model: 'unauthorized-model', effort: 'high' };
    const { commands } = makeCommands({ shown });
    const { ctx, starts } = makeCtx({ rejectHintedActivation: true });
    const runner = makeRunner({ ctx, config: baseConfig(), commands, modelCapability: () => ({ enabled: true, provider: 'p', model: 'unauthorized-model', modelAllowed: true, supportedEfforts: ['low', 'high'] }) });
    const result = await runner.runCard({ repo, card: shown, parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    assert.equal(starts.length, 2, 'one hinted attempt then parent-inherited retry');
    assert.deepEqual(starts[0].agentOptions, { provider: 'p', model: 'unauthorized-model', reasoningEffort: 'high' });
    assert.equal(starts[1].agentOptions, undefined);
    const record = readRun(repo, 'c1');
    assert.equal(record.capabilityStatus, 'fallback');
    assert.equal(record.capabilityGap, true);
    assert.match(record.capabilityGapReason, /authorized/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('the dispatched child request header is checked against the requested route', async () => {
  const repo = tempRunRepo();
  try {
    const shown = { ...card('c1'), model: 'model-x', effort: 'high' };
    const { commands } = makeCommands({ shown });
    const { ctx } = makeCtx({ childHeaderConfig: { provider: 'p', model: 'model-x', reasoningEffort: 'high' } });
    const runner = makeRunner({
      ctx,
      config: baseConfig(),
      commands,
      modelCapability: () => ({ enabled: true, provider: 'p', model: 'model-x', modelAllowed: true, supportedEfforts: ['low', 'high'] }),
    });
    const result = await runner.runCard({ repo, card: shown, parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    assert.notEqual(readRun(repo, 'c1').capabilityGap, true);

    const repo2 = tempRunRepo();
    try {
      const { commands: commands2 } = makeCommands({ shown });
      const ctx2 = makeCtx({ childHeaderConfig: { provider: 'p', model: 'different-model', reasoningEffort: 'low' } }).ctx;
      const runner2 = makeRunner({
        ctx: ctx2,
        config: baseConfig(),
        commands: commands2,
        modelCapability: () => ({ enabled: true, provider: 'p', model: 'model-x', modelAllowed: true, supportedEfforts: ['low', 'high'] }),
      });
      await runner2.runCard({ repo: repo2, card: shown, parent: { id: 'parent-1' } });
      const record = readRun(repo2, 'c1');
      assert.equal(record.capabilityStatus, 'mismatch');
      assert.equal(record.capabilityGap, true);
      assert.match(record.capabilityGapReason, /dispatch header mismatch/);
    } finally {
      fs.rmSync(repo2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('the runner claims a round in one claim-many call with per-id results', async () => {
  const { commands, calls } = makeCommands({ claimManyResult: { claimed: [{ id: 'c1' }, { id: 'c3' }], failed: [{ id: 'c2' }] } });
  const { ctx } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });
  const claimed = await runner.claimCards(REPO, [card('c1'), card('c2'), card('c3')], { agent: 'dsh' });
  assert.deepEqual([...claimed], ['c1', 'c3']);
  const call = calls.filter(([name]) => name === 'claimMany');
  assert.equal(call.length, 1);
  assert.deepEqual(call[0][2], ['c1', 'c2', 'c3']);
});


test('a worker subagent label shows the task title instead of its id', () => {
  assert.equal(subagentLabel({ title: '记录短视频模块架构决策' }, 'task-22e5'), 'hive:记录短视频模块架构决策');
  assert.equal(subagentLabel({ title: '' }, 'task-22e5'), 'hive:task-22e5');
  assert.ok(subagentLabel({ title: 'x'.repeat(80) }, 'id').length <= 42);
});
