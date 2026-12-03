import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createRoundRunner } from '../lib/round.js';
import { SupervisorSession } from '../lib/supervisor-session.js';
import { HiveSupervisor } from '../lib/supervisor.js';

const REPO = '/repo';
const BEFORE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const AFTER = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function makeCommands(starts) {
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

test('zero user sessions: tick still dispatches a ready card under the dedicated session', async () => {
  const starts = [];
  const dedicated = { id: 'sup-session', session: { id: 'sup-session' } };
  const ctx = {
    get(name) {
      if (name === 'agents') {
        return {
          async create() { return { agent: dedicated, dispose: async () => {} }; },
          get(id) { return id === dedicated.session.id ? dedicated : undefined; },
          list() { return []; }, // no user session is live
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

  const supervisorSession = new SupervisorSession({ ctx, config: { cwd: REPO } });
  const parentProvider = async () => {
    const agent = await supervisorSession.ensure();
    if (agent === undefined) return undefined;
    return { agent, source: 'dedicated', sessionId: supervisorSession.sessionId };
  };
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
    commands: makeCommands(starts),
    checkHook: () => {},
    parentProvider,
    writeRun: () => true,
  });
  const supervisor = new HiveSupervisor({
    repos: [REPO],
    roleConcurrency: { coder: 5 },
    defaultRoleConcurrency: 5,
    listReady: runner.listReady,
    runCard: runner.runCard,
    supervisorInfo: () => supervisorSession.status(),
    activeRuns: (repo) => runner.activeRuns(repo),
    logger: false,
  });

  await supervisor.tick();

  assert.equal(starts.length, 1, 'a card is dispatched without any user session');
  assert.equal(starts[0].parent, dedicated, 'activation parent is the dedicated supervisor session');
  assert.equal(supervisor.status().supervisorSessionId, 'sup-session');
  assert.equal(supervisor.status().supervisorSessionSource, 'dedicated');
  assert.equal(supervisor.status().repos[0].parentSource, 'dedicated');
});
