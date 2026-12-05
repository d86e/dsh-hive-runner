import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createQueenBoundaryGuard } from '../lib/queen-boundary.js';
import { createRoundRunner } from '../lib/round.js';
import { HiveSupervisor } from '../lib/supervisor.js';

const REPO = '/repo';
const QUEEN = 'queen-session';
const WORKER = 'worker-session';
const BEFORE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const AFTER = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function makeCommands() {
  let head = 0;
  return {
    async ready() {
      return [{ id: 'c1', role: 'coder', title: 'Do it', scope: [], acceptance: '', goal: 'Do it' }];
    },
    async claim() { return { exitCode: 0, stdout: '', stderr: '' }; },
    async show() { return { id: 'c1', role: 'coder', title: 'Do it', scope: [], acceptance: '', goal: 'Do it' }; },
    async head() {
      head += 1;
      return head === 1 ? BEFORE : AFTER;
    },
    async guard() { return { exitCode: 0, stdout: '', stderr: '' }; },
    async recall() { return []; },
    async acceptance() { return { exitCode: 0, stdout: '', stderr: '' }; },
    async done() { return { exitCode: 0 }; },
    async fail() { return { exitCode: 0 }; },
    async release() { return { exitCode: 0 }; },
    async renew() { return { exitCode: 0 }; },
    async mode() { return { mode: 'free' }; },
  };
}

test('the queen tool guard does not block supervisor dispatch or worker delegation', async () => {
  const starts = [];
  const queen = { id: QUEEN, session: { id: QUEEN } };
  const worker = { id: WORKER, session: { id: WORKER } };
  const ctx = {
    get(name) {
      if (name === 'agents') {
        return {
          get(id) {
            if (id === QUEEN) return queen;
            if (id === WORKER) return worker;
            return undefined;
          },
          list() { return []; },
        };
      }
      if (name === 'subagents') {
        return {
          getProvider(provider) { return { provider }; },
          async startActivation(request) {
            starts.push(request);
            return {
              childId: 'child-' + starts.length,
              name: 'agent-' + starts.length,
              result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }),
              dispose: async () => {},
            };
          },
        };
      }
      return undefined;
    },
  };

  const queenSession = { sessionId: null };
  const state = { count: 0, last: null };
  let guardCalls = 0;
  const guard = createQueenBoundaryGuard({
    queenSession,
    onViolation: (violation) => {
      state.count += 1;
      state.last = violation;
    },
  });
  const callTool = (name, sessionId) => {
    guardCalls += 1;
    return guard({ name, arguments: {}, agent: { session: { id: sessionId, header: { cwd: REPO } } } });
  };


  // 2. The supervisor dispatching a worker from that same queen Session uses the
  //    subagents service, not a tool call: it must still succeed.
  const runner = createRoundRunner({
    ctx,
    config: {
      provider: 'spawn',
      agent: 'dsh',
      ttl: '5m',
      parentSession: null,
      roleConcurrency: { coder: 5 },
      repoRoleConcurrency: {},
      defaultRoleConcurrency: 5,
      cardTimeoutMs: 60_000,
      heartbeatWarnMs: 60_000,
      heartbeatIntervalMs: 30_000,
      leaseCheckMs: 1_000,
    },
    commands: makeCommands(),
    checkHook: () => {},
    parentProvider: async () => ({ agent: queen, source: 'queen', sessionId: QUEEN }),
    writeRun: () => true,
  });
  const supervisor = new HiveSupervisor({
    repos: [REPO],
    roleConcurrency: { coder: 5 },
    defaultRoleConcurrency: 5,
    listReady: runner.listReady,
    runCard: runner.runCard,
    activeRuns: () => [],
    queenSession,
    queenBoundary: state,
    logger: false,
  });
  supervisor.setQueenSession(QUEEN);

  // 1. The queen calling a subagent tool directly is vetoed.
  const denial = callTool('subagent', QUEEN);
  assert.ok(denial !== undefined);
  assert.match(denial.reason, /女王可以用 hive_\* 与只读工具，实现请交给 worker/);
  assert.equal(state.count, 1);

  await supervisor.tick();

  assert.equal(starts.length, 1, 'supervisor activation still runs');
  assert.equal(starts[0].parent, queen, 'supervisor activation is parented to the queen Session');
  assert.equal(guardCalls, 1, 'startActivation does not pass through the tool guard');
  assert.equal(state.count, 1, 'the dispatch itself is not a violation');

  // 3. A worker may delegate again: its Session is not the queen Session, so the
  //    guard allows the tool, and the activation path accepts it.
  assert.equal(callTool('subagent_fork', WORKER), undefined);
  const workerChild = await ctx.get('subagents').startActivation({
    provider: 'spawn',
    label: 'inner',
    parent: worker,
    cwd: REPO,
    delivery: 'caller',
  });
  assert.ok(workerChild !== undefined);
  assert.equal(starts.length, 2);
  assert.equal(starts[1].parent, worker);
  assert.equal(state.count, 1, 'worker delegation is not a queen violation');
});
