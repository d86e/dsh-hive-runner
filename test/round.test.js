import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createRoundRunner, renderPrompt } from '../lib/round.js';

const BEFORE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const AFTER = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const REPO = '/repo';

function makeCommands(overrides = {}) {
  const calls = [];
  let headIndex = 0;
  return {
    calls,
    commands: {
      async ready(repo, options) {
        calls.push(['ready', repo, options]);
        return overrides.cards ?? [];
      },
      async claim(repo, id, options) {
        calls.push(['claim', id, options]);
        return {
          exitCode: overrides.claimExit ?? 0,
          stdout: '',
          stderr: overrides.claimStderr ?? '',
        };
      },
      async show(repo, id) {
        calls.push(['show', id]);
        return overrides.shown ?? { id, title: 'Title ' + id, role: 'coder', scope: ['src/a.ts'], acceptance: '', goal: 'Do the thing' };
      },
      async done(repo, id, options) {
        calls.push(['done', id, options]);
        return { exitCode: 0 };
      },
      async fail(repo, id, options) {
        calls.push(['fail', id, options]);
        return { exitCode: 0 };
      },
      async head(repo) {
        calls.push(['head', repo]);
        const value = headIndex === 0 ? BEFORE : AFTER;
        headIndex += 1;
        return value;
      },
      async acceptance(repo, command, options) {
        calls.push(['acceptance', command, options]);
        return overrides.acceptanceResult ?? { exitCode: 0, stdout: '', stderr: '' };
      },
      async board() {
        calls.push(['board']);
        return [];
      },
    },
  };
}

function makeCtx({ agents = [], startResult = { stopReason: 'completed' }, startThrows } = {}) {
  const starts = [];
  let disposed = 0;
  const subagents = {
    getProvider(name) {
      return { name };
    },
    async startActivation(request) {
      starts.push(request);
      if (startThrows !== undefined) throw startThrows;
      return {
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
  return { ctx, starts, disposed: () => disposed };
}

const config = {
  provider: 'spawn',
  parentSession: null,
  concurrency: 3,
  agent: 'dsh',
  ttl: '5m',
};

test('a completed subagent with a new commit records done', async () => {
  const { commands, calls } = makeCommands();
  const { ctx, starts, disposed } = makeCtx();
  const runner = createRoundRunner({ ctx, config, commands });

  const results = await runner.runRound({
    repo: REPO,
    cards: [{ id: 'card-1' }],
    parent: { id: 'parent-1' },
    signal: new AbortController().signal,
  });

  assert.deepEqual(results, [{ id: 'card-1', state: 'done', sha: AFTER }]);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].provider, 'spawn');
  assert.equal(starts[0].cwd, REPO);
  assert.equal(starts[0].parent.id, 'parent-1');
  assert.equal(starts[0].delivery, 'caller');
  assert.match(starts[0].prompt[0].text, /Do the thing/);
  assert.match(starts[0].prompt[0].text, /Commit before you exit/);
  assert.equal(disposed(), 1);
  assert.ok(calls.some(([name, id, options]) => name === 'done' && id === 'card-1' && options.sha === AFTER && options.verdict === 'pass'));
});

test('no commit produced records fail instead of done', async () => {
  const { commands, calls } = makeCommands();
  // Only one head value: before and after are identical.
  commands.head = async () => BEFORE;
  const { ctx } = makeCtx();
  const runner = createRoundRunner({ ctx, config, commands });

  const results = await runner.runRound({
    repo: REPO,
    cards: [{ id: 'card-2' }],
    parent: { id: 'parent-1' },
  });

  assert.equal(results[0].state, 'failed');
  assert.equal(results[0].reason, 'no commit produced');
  assert.ok(calls.some(([name, id, options]) => name === 'fail' && id === 'card-2' && options.reason === 'no commit produced'));
  assert.equal(calls.some(([name]) => name === 'done'), false);
});

test('a failed acceptance command records fail', async () => {
  const { commands, calls } = makeCommands({
    acceptanceResult: { exitCode: 1, stdout: '', stderr: 'tests failed' },
    shown: { id: 'card-3', title: 'Needs tests', role: 'coder', scope: ['src/a.ts'], acceptance: 'npm test', goal: 'Do the thing' },
  });
  const { ctx } = makeCtx();
  const runner = createRoundRunner({ ctx, config, commands });

  const results = await runner.runRound({
    repo: REPO,
    cards: [{ id: 'card-3' }],
    parent: { id: 'parent-1' },
  });

  assert.equal(results[0].state, 'failed');
  assert.match(results[0].reason, /acceptance failed: tests failed/);
  assert.ok(calls.some(([name, id, options]) => name === 'fail' && id === 'card-3' && /tests failed/.test(options.reason)));
});

test('a non-completed subagent records fail', async () => {
  const { commands, calls } = makeCommands();
  const { ctx } = makeCtx({ startResult: { stopReason: 'error', diagnostic: 'model exploded' } });
  const runner = createRoundRunner({ ctx, config, commands });

  const results = await runner.runRound({
    repo: REPO,
    cards: [{ id: 'card-4' }],
    parent: { id: 'parent-1' },
  });

  assert.equal(results[0].state, 'failed');
  assert.match(results[0].reason, /subagent stopped: error: model exploded/);
  assert.ok(calls.some(([name, id]) => name === 'fail' && id === 'card-4'));
});

test('a rejected claim skips the card without starting a subagent', async () => {
  const { commands, calls } = makeCommands({ claimExit: 2, claimStderr: 'task is claimed' });
  const { ctx, starts } = makeCtx();
  const runner = createRoundRunner({ ctx, config, commands });

  const results = await runner.runRound({
    repo: REPO,
    cards: [{ id: 'card-5' }],
    parent: { id: 'parent-1' },
  });

  assert.deepEqual(results, [{ id: 'card-5', state: 'skipped', reason: 'task is claimed' }]);
  assert.equal(starts.length, 0);
  assert.equal(calls.some(([name]) => name === 'done' || name === 'fail'), false);
});

test('without a live parent agent the round defers instead of failing', async () => {
  const { commands } = makeCommands();
  const { ctx, starts } = makeCtx({ agents: [] });
  const runner = createRoundRunner({ ctx, config, commands });

  await assert.rejects(
    runner.runRound({ repo: REPO, cards: [{ id: 'card-6' }] }),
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
  const pinned = createRoundRunner({
    ctx: makeCtx({ agents: [{ id: 'session-live' }] }).ctx,
    config: { ...config, parentSession: 'session-missing' },
    commands,
  });
  await assert.rejects(
    pinned.runRound({ repo: REPO, cards: [{ id: 'card-7' }] }),
    (error) => error.code === 'hive/no-parent-agent',
  );

  const { ctx, starts } = makeCtx({ agents: [{ id: 'session-live' }] });
  const runner = createRoundRunner({ ctx, config: { ...config, parentSession: 'session-live' }, commands });
  await runner.runRound({ repo: REPO, cards: [{ id: 'card-8' }] });
  assert.equal(starts[0].parent.id, 'session-live');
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
  assert.match(prompt, /## Acceptance \(the runner will run this\)/);
  assert.match(prompt, /Make tests pass/);
  assert.match(prompt, /previous attempt broke/);
  assert.match(prompt, /Do not run hive-tasks done; the runner records it\./);
});
