import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRoundRunner, renderPrompt, RoundError } from '../lib/round.js';

/** Most tests stub the merge-on-commit pre-commit check; dedicated tests use the real one. */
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
      async claim(repo, id, options) {
        calls.push(['claim', id, options]);
        return { exitCode: overrides.claimExit ?? 0, stdout: '', stderr: overrides.claimStderr ?? '' };
      },
      async show(repo, id) {
        calls.push(['show', id]);
        if (overrides.shownById !== undefined) return overrides.shownById[id] ?? null;
        return overrides.shown ?? { ...card(id, overrides.role ?? 'coder'), title: 'Shown ' + id };
      },
      async done(repo, id, options) {
        calls.push(['done', id, options]);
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
        return overrides.guardResult ?? { exitCode: 0, stdout: 'guarded', stderr: '' };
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
        return overrides.lessons ?? [];
      },
      async mode() {
        calls.push(['mode']);
        return { mode: 'free', reason: '' };
      },
    },
  };
}

function makeCtx({ agents = [], startResult = { stopReason: 'completed' }, startThrows } = {}) {
  const starts = [];
  const envs = [];
  let disposed = 0;
  const subagents = {
    getProvider(name) {
      return { name };
    },
    async startActivation(request) {
      starts.push(request);
      envs.push(process.env.HIVE_AGENT);
      if (startThrows !== undefined) throw startThrows;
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
  return { ctx, starts, envs, disposed: () => disposed };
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
  assert.deepEqual(calls.at(-1), ['ready', REPO, { signal: undefined, session: undefined }]);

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
  assert.ok(calls.some(([name, id]) => name === 'claim' && id === 'c1'));
  assert.ok(calls.some(([name, id, options]) => name === 'done' && id === 'c1' && options.sha === AFTER && options.verdict === 'pass'));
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
test('prompt carries the mandatory merge-on-commit and hive-consensus rules', () => {
  const prompt = renderPrompt(card('card-9'));
  for (const needle of [
    'hive guard',
    'resource:',
    'hive release',
    'hive recall',
    'hive lesson add',
    'hive learn',
    '--no-verify',
    '--amend',
    'update-ref',
    'git reset',
    'git checkout',
    'merge-on-commit',
    'conflict markers',
    'HIVE_AGENT',
    'HIVE_AGENT is not set',
    'lease enforcement skipped',
  ]) {
    assert.ok(prompt.includes(needle), 'prompt missing ' + needle);
  }
  const withAgent = renderPrompt(card('card-9'), [], 'dsh');
  assert.match(withAgent, /HIVE_AGENT=dsh/);
});

test('a guard denial fails the card with holder info and never starts a worker', async () => {
  const withScope = { ...card('c1'), scope: ['src/a.ts'] };
  const { commands, calls } = makeCommands({
    shown: withScope,
    guardResult: { exitCode: 2, stdout: '', stderr: 'hive: src/a.ts — other-agent holds it, 4m left (task-x)' },
  });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const result = await runner.runCard({ repo: REPO, card: withScope, parent: { id: 'parent-1' } });

  assert.equal(result.state, 'failed');
  assert.match(result.reason, /guard denied/);
  assert.match(result.reason, /other-agent holds it/);
  assert.equal(starts.length, 0, 'denied guard must not start a subagent');
  assert.ok(calls.some(([name, id, options]) => name === 'fail' && id === 'c1' && /other-agent holds it/.test(options.reason)));
  assert.equal(calls.some(([name]) => name === 'done'), false);
});

test('guard success runs the worker and releases the leases afterwards', async () => {
  const withScope = { ...card('c1'), scope: ['src/a.ts', 'resource:port:3000'] };
  const { commands, calls } = makeCommands({ shown: withScope });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const result = await runner.runCard({ repo: REPO, card: withScope, parent: { id: 'parent-1' } });

  assert.equal(result.state, 'done');
  assert.equal(starts.length, 1);
  const guardCall = calls.find(([name]) => name === 'guard');
  assert.deepEqual(guardCall[1], ['src/a.ts', 'resource:port:3000']);
  assert.equal(guardCall[2].agent, 'dsh', 'guard must use the same identity as claim');
  const releaseCall = calls.find(([name]) => name === 'release');
  assert.deepEqual(releaseCall[1], ['src/a.ts', 'resource:port:3000']);
  assert.equal(releaseCall[2].agent, 'dsh');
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
test('a guard denial by our own claim identity is allowed and renewed, not failed', async () => {
  const withScope = { ...card('c1'), scope: ['README.md'] };
  const { commands, calls } = makeCommands({
    shown: withScope,
    guardResult: {
      exitCode: 2,
      stdout: '',
      stderr: 'hive: README.md — dsh holds it, 5m00s left (readme-4a53)',
    },
  });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const result = await runner.runCard({ repo: REPO, card: withScope, parent: { id: 'parent-1' } });

  assert.equal(result.state, 'done');
  assert.equal(starts.length, 1, 'self-held leases must not block the worker');
  assert.ok(calls.some(([name, paths, options]) => name === 'renew'
    && paths.join(',') === 'README.md' && options.agent === 'dsh'));
  assert.equal(calls.some(([name]) => name === 'fail'), false);
  assert.deepEqual(calls.find(([name]) => name === 'guard')[2].agent, 'dsh');
});

test('a guard denial by another identity still fails the card', async () => {
  const withScope = { ...card('c1'), scope: ['README.md'] };
  const { commands, calls } = makeCommands({
    shown: withScope,
    guardResult: {
      exitCode: 2,
      stdout: '',
      stderr: 'hive: README.md — someone-else holds it, 5m00s left (readme-4a53)',
    },
  });
  const { ctx, starts } = makeCtx();
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  const result = await runner.runCard({ repo: REPO, card: withScope, parent: { id: 'parent-1' } });

  assert.equal(result.state, 'failed');
  assert.match(result.reason, /someone-else holds it/);
  assert.equal(starts.length, 0);
  assert.ok(calls.some(([name, id, options]) => name === 'fail' && id === 'c1' && /someone-else holds it/.test(options.reason)));
});

test('the prompt tells the worker to reuse the claim identity for guard', () => {
  const prompt = renderPrompt(card('card-10'), [], 'dsh');
  assert.match(prompt, /--agent dsh/);
  assert.match(prompt, /claim identity/);
});
test('workers run with HIVE_AGENT injected and the host value is restored', async () => {
  const previous = process.env.HIVE_AGENT;
  delete process.env.HIVE_AGENT;
  try {
    const { commands } = makeCommands();
    const { ctx, envs } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    const result = await runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' } });
    assert.equal(result.state, 'done');
    assert.deepEqual(envs, ['dsh'], 'the worker activation must see HIVE_AGENT=dsh');
    assert.equal(process.env.HIVE_AGENT, undefined, 'host env must be restored after the worker');
  } finally {
    if (previous === undefined) delete process.env.HIVE_AGENT;
    else process.env.HIVE_AGENT = previous;
  }
});

test('an HIVE_AGENT hook warning is a deferrable environment error, not a card failure', async () => {
  const { commands, calls } = makeCommands();
  const { ctx } = makeCtx({
    startResult: {
      stopReason: 'completed',
      output: [{ type: 'text', text: '[hive] HIVE_AGENT is not set: lease enforcement skipped for this commit' }],
    },
  });
  const runner = makeRunner({ ctx, config: baseConfig(), commands });

  await assert.rejects(
    runner.runCard({ repo: REPO, card: card('c1'), parent: { id: 'parent-1' } }),
    (error) => {
      assert.equal(error.code, 'hive/no-hive-agent-env');
      assert.equal(error.deferrable, true);
      assert.match(error.message, /HIVE_AGENT is not set/);
      return true;
    },
  );
  assert.equal(calls.some(([name]) => name === 'done' || name === 'fail'), false,
    'environment errors must not be recorded as card done/fail');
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
    assert.match(stored.output, /final answer/);
    assert.match(stored.output, /provider note/);
    assert.equal(Number.isNaN(Date.parse(stored.startedAt)), false);
    assert.equal(Number.isNaN(Date.parse(stored.endedAt)), false);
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

test('a guard denial writes a failed last-run record with the holder output', async () => {
  const repo = tempRunRepo();
  try {
    const withScope = { ...card('c1'), scope: ['src/a.ts'] };
    const { commands } = makeCommands({
      shown: withScope,
      guardResult: { exitCode: 2, stdout: '', stderr: 'hive: src/a.ts — other-agent holds it, 4m left (task-x)' },
    });
    const { ctx } = makeCtx();
    const runner = makeRunner({ ctx, config: baseConfig(), commands });
    await runner.runCard({ repo, card: withScope, parent: { id: 'parent-1' } });
    const stored = readRun(repo, 'c1');
    assert.equal(stored.status, 'failed');
    assert.equal(stored.exitCode, 2);
    assert.equal(Object.hasOwn(stored, 'sessionId'), false, 'a guard denial never activated a worker');
    assert.equal(Object.hasOwn(stored, 'agentName'), false);
    assert.match(stored.output, /other-agent holds it/);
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
// ── timeout, lease expiry and heartbeat ────────────────────────────────────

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
    assert.match(result.reason, /card timeout after 20ms/);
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

test('an expired claim lease aborts the in-flight worker and fails the card', async () => {
  const repo = tempRunRepo();
  const scoped = { ...card('c1'), scope: ['src/a.ts'] };
  try {
    let clock = Date.now();
    const { commands, calls } = makeCommands({ shown: scoped });
    const { ctx } = makeCtx({ startResult: () => new Promise(() => {}) });
    const runner = makeRunner({
      ctx,
      config: {
        ...baseConfig(),
        ttl: '1s',
        cardTimeoutMs: 60_000,
        leaseCheckMs: 5,
        heartbeatIntervalMs: 60_000,
      },
      now: () => clock,
      commands,
    });

    const running = runner.runCard({ repo, card: scoped, parent: { id: 'parent-1' } });
    const active = await waitForActive(runner, repo);
    assert.ok(active !== null, 'worker should be running');
    clock += 5_000;

    const result = await running;
    assert.equal(result.state, 'failed');
    assert.match(result.reason, /claim lease expired/);
    assert.ok(calls.some(([name, id]) => name === 'fail' && id === 'c1'));
    assert.ok(calls.some(([name]) => name === 'release'));
    assert.equal(runner.activeRuns(repo).length, 0);
    assert.equal(readRun(repo, 'c1').status, 'failed');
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
