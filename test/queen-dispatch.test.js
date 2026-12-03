import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createRoundRunner } from '../lib/round.js';
import { HiveSupervisor } from '../lib/supervisor.js';

const REPO = '/repo';
const BEFORE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const AFTER = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const QUEEN = 'queen-session';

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

function makeHost() {
  const starts = [];
  const queen = { id: QUEEN, session: { id: QUEEN } };
  const ctx = {
    get(name) {
      if (name === 'agents') {
        return {
          get(id) { return id === QUEEN ? queen : undefined; },
          list() { return []; }, // no other user session is live
        };
      }
      if (name === 'subagents') {
        return {
          getProvider(provider) { return { provider }; },
          async startActivation(request) {
            starts.push(request);
            return {
              childId: 'child-1',
              name: 'agent-1',
              result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }),
              dispose: async () => {},
            };
          },
        };
      }
      return undefined;
    },
  };
  return { ctx, starts, queen };
}

test('nothing is dispatched before the queen session is registered', async () => {
  const { ctx, starts } = makeHost();
  const queenSession = { sessionId: null };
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
    parentProvider: async () => ({
      agent: ctx.get('agents').get(queenSession.sessionId),
      source: 'queen',
      sessionId: queenSession.sessionId,
    }),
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
    logger: false,
  });

  await supervisor.tick();
  assert.equal(starts.length, 0, 'no worker starts without a registered queen session');
  assert.equal(supervisor.status().waiting, 'no-queen-session');
  assert.equal(supervisor.status().repos[0].waiting, 'no-queen-session');
});

test('after registering the queen session, the tick dispatches with it as parent', async () => {
  const { ctx, starts, queen } = makeHost();
  const queenSession = { sessionId: null };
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
    parentProvider: async () => ({
      agent: ctx.get('agents').get(queenSession.sessionId),
      source: 'queen',
      sessionId: queenSession.sessionId,
    }),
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
    logger: false,
  });

  supervisor.setQueenSession(QUEEN);
  await supervisor.tick();
  assert.equal(starts.length, 1, 'the registered queen session unlocks dispatch');
  assert.equal(starts[0].parent, queen, 'activation parent is exactly the queen Session agent');
  assert.equal(supervisor.status().queenSessionId, QUEEN);
  assert.equal(supervisor.status().waiting, null);
});
