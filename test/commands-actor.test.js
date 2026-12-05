import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildCommand, createCommands } from '../lib/commands.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';

function fakeCtx() {
  const requests = [];
  const shell = {
    resolve(request) {
      requests.push(request);
      return { ...request, workdir: request.workdir ?? '/repo', timeoutMs: 1000, stdoutMaxBytes: 1024 };
    },
    async execute(spec) {
      const result = { exitCode: 0, signal: null, timedOut: false, aborted: false, stdout: { text: '{}' }, stderr: { text: '' } };
      return { result: async () => result, kill: () => false };
    },
  };
  return { ctx: { get: (name) => (name === 'shell' ? shell : undefined) }, requests };
}

function commands() {
  const { ctx, requests } = fakeCtx();
  return {
    requests,
    commands: createCommands({ ctx, config: { tasksBin: 'hive-tasks', hiveBin: 'hive', gitBin: 'git', agent: 'dsh', ttl: '5m', cliTimeoutMs: 1000, headTimeoutMs: 1000, acceptanceTimeoutMs: 1000 } }),
  };
}

test('queen CLI actions use HIVE_AGENT=queen consistently', async () => {
  const { commands: cmd, requests } = commands();
  await cmd.add('/repo', { title: '实现背景音乐生成' }, { agent: 'queen' });
  assert.equal(requests.at(-1).env.HIVE_AGENT, 'queen');
  assert.match(requests.at(-1).command, /hive-tasks add/);
});

test('worker completion separates the claim identity from the event actor', async () => {
  const { commands: cmd, requests } = commands();
  await cmd.done('/repo', 'card-1', { agent: 'dsh', eventActor: 'worker:coder', sha: SHA, verdict: 'pass' });
  assert.equal(requests.at(-1).env.HIVE_AGENT, 'dsh');
  assert.equal(requests.at(-1).env.HIVE_EVENT_ACTOR, 'worker:coder');
  // The claim flag/owner keeps the runner identity; the event actor is separate.
  await cmd.claim('/repo', 'card-1', { agent: 'dsh', eventActor: 'worker:coder', instance: 'card-1', ttl: '5m' });
  assert.equal(requests.at(-1).env.HIVE_AGENT, 'dsh');
  assert.equal(requests.at(-1).env.HIVE_EVENT_ACTOR, 'worker:coder');
  assert.match(requests.at(-1).command, /--agent 'dsh'/);
  assert.equal(
    buildCommand('claim', { id: 'card-1', agent: 'dsh', ttl: '5m' }),
    "hive-tasks claim 'card-1' --agent 'dsh' --ttl '5m'",
  );
});

test('supervisor-owned CLI actions use HIVE_AGENT=supervisor', async () => {
  const { commands: cmd, requests } = commands();
  await cmd.add('/repo', { title: 'Restart service web', role: 'service' }, { agent: 'supervisor' });
  assert.equal(requests.at(-1).env.HIVE_AGENT, 'supervisor');
});
