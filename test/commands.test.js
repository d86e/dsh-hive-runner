import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildCommand,
  createCommands,
  HiveCommandError,
  quote,
  tail,
} from '../lib/commands.js';
import { createShellRunner } from '../lib/shell.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const HEAD = 'fedcba9876543210fedcba9876543210fedcba98';

/** Minimal ctx.shell implementation that records requests and returns canned output. */
function fakeShell(options = {}) {
  const requests = [];
  const specs = [];
  const shell = {
    resolve(request) {
      requests.push(request);
      return { ...request, workdir: request.workdir ?? '/default', timeoutMs: request.timeoutMs ?? 1000, stdoutMaxBytes: request.stdoutMaxBytes ?? 1024, onExpiry: 'kill' };
    },
    async execute(spec) {
      specs.push(spec);
      const result = {
        exitCode: options.exitCode ?? 0,
        signal: null,
        timedOut: options.timedOut ?? false,
        aborted: false,
        timeoutMs: spec.timeoutMs,
        stdout: { text: typeof options.stdout === 'function' ? options.stdout(spec) : (options.stdout ?? '') },
        stderr: { text: typeof options.stderr === 'function' ? options.stderr(spec) : (options.stderr ?? '') },
      };
      return { result: async () => result, kill: () => false };
    },
  };
  return { shell, requests, specs };
}

function fakeCtx(parts) {
  return {
    get(name) {
      return Object.hasOwn(parts, name) ? parts[name] : undefined;
    },
  };
}

test('ready builds an allowlisted command and parses cards', async () => {
  const { shell, requests } = fakeShell({ stdout: JSON.stringify([{ id: 'card-1' }]) });
  const ctx = fakeCtx({ shell });
  const commands = createCommands({ ctx, config: { tasksBin: 'hive-tasks', hiveBin: 'hive', gitBin: 'git', agent: 'dsh', ttl: '5m', cliTimeoutMs: 1000, headTimeoutMs: 1000, acceptanceTimeoutMs: 1000 } });
  const cards = await commands.ready('/repo', { limit: 2, role: 'coder' });
  assert.deepEqual(cards, [{ id: 'card-1' }]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].workdir, '/repo');
  assert.equal(requests[0].command, 'hive-tasks ready --json --limit 2 --role \'coder\'');

  // Default: no limit, no role filter — every ready card is fetched.
  const all = await commands.ready('/repo');
  assert.deepEqual(all, [{ id: 'card-1' }]);
  assert.equal(requests[1].command, 'hive-tasks ready --json');

  assert.equal(buildCommand('ready', { limit: 3 }), 'hive-tasks ready --json --limit 3');
  assert.throws(
    () => buildCommand('ready', { role: 'bad role' }),
    (error) => error instanceof HiveCommandError && error.code === 'hive/invalid-argument',
  );
});

test('claim/show/done/fail are the only card commands and validate their arguments', () => {
  assert.equal(
    buildCommand('claim', { id: 'card-1', agent: 'dsh', ttl: '5m' }),
    "hive-tasks claim 'card-1' --agent 'dsh' --ttl '5m'",
  );
  assert.equal(buildCommand('show', { id: 'card-1' }), "hive-tasks show 'card-1' --json");
  assert.equal(
    buildCommand('done', { id: 'card-1', sha: SHA, verdict: 'pass' }),
    "hive-tasks done 'card-1' --sha '" + SHA + "' --verdict 'pass'",
  );
  assert.equal(buildCommand('fail', { id: 'card-1', reason: 'boom' }), "hive-tasks fail 'card-1' --reason 'boom'");
  assert.equal(buildCommand('head'), 'git rev-parse HEAD');

  for (const [verb, args] of [
    ['claim', { id: 'card-1; rm -rf /', agent: 'dsh', ttl: '5m' }],
    ['claim', { id: 'card-1', agent: 'evil agent', ttl: '5m' }],
    ['claim', { id: 'card-1', agent: 'dsh', ttl: '5 minutes' }],
    ['show', { id: '../escape' }],
    ['done', { id: 'card-1', sha: 'not-a-sha' }],
    ['ready', { limit: '10' }],
    ['acceptance', { command: '' }],
  ]) {
    assert.throws(() => buildCommand(verb, args), (error) => error instanceof HiveCommandError && error.code === 'hive/invalid-argument', verb);
  }
  assert.throws(() => buildCommand('exec', {}), /unknown Hive command/);
});

test('quoted values cannot break out of the bash -c string', () => {
  const hostile = "x'; touch /tmp/pwned; echo '";
  assert.equal(quote(hostile), "'x'\\''; touch /tmp/pwned; echo '\\'''");
  const command = buildCommand('fail', { id: 'card-1', reason: hostile });
  assert.ok(command.includes("--reason 'x'\\''; touch /tmp/pwned; echo '\\'''"));
  assert.equal(tail('a\n b\t c'), 'a b c');
});

test('a non-zero exit becomes a coded HiveCommandError unless the caller wants the raw result', async () => {
  const config = { tasksBin: 'hive-tasks', hiveBin: 'hive', gitBin: 'git', agent: 'dsh', ttl: '5m', cliTimeoutMs: 1000, headTimeoutMs: 1000, acceptanceTimeoutMs: 1000 };
  const failing = fakeShell({ exitCode: 2, stderr: 'no such task: card-9' });
  const commands = createCommands({ ctx: fakeCtx({ shell: failing.shell }), config });
  await assert.rejects(commands.show('/repo', 'card-9'), (error) => {
    assert.equal(error.code, 'hive/exec-failed');
    assert.match(error.message, /no such task/);
    assert.equal(error.details.exitCode, 2);
    return true;
  });

  const claim = await commands.claim('/repo', 'card-9');
  assert.equal(claim.exitCode, 2);
  assert.equal(claim.stderr, 'no such task: card-9');

  const acceptance = await commands.acceptance('/repo', 'npm test');
  assert.equal(acceptance.exitCode, 2);
});

test('head parses the current commit sha', async () => {
  const { shell } = fakeShell({ stdout: HEAD + '\n' });
  const commands = createCommands({
    ctx: fakeCtx({ shell }),
    config: { tasksBin: 'hive-tasks', hiveBin: 'hive', gitBin: 'git', agent: 'dsh', ttl: '5m', cliTimeoutMs: 1000, headTimeoutMs: 1000, acceptanceTimeoutMs: 1000 },
  });
  assert.equal(await commands.head('/repo'), HEAD);
});

test('createShellRunner refuses to fall back when ctx.shell is missing', () => {
  assert.throws(
    () => createShellRunner({ ctx: fakeCtx({}), config: {} }),
    /ctx.shell is unavailable/,
  );
});

test('agentless supervisor calls pin the sandbox workspace root to the repository', async () => {
  const { shell, specs } = fakeShell({ stdout: '' });
  const policyCalls = [];
  const sandboxPolicy = {
    resolve(request) {
      policyCalls.push(request);
      return { mode: 'workspace-write', workspaceRoot: '/dsh-host-cwd' };
    },
  };
  const ctx = fakeCtx({ shell, sandboxPolicy });
  const commands = createCommands({
    ctx,
    config: { tasksBin: 'hive-tasks', hiveBin: 'hive', gitBin: 'git', agent: 'dsh', ttl: '5m', cliTimeoutMs: 1000, headTimeoutMs: 1000, acceptanceTimeoutMs: 1000 },
  });

  await commands.ready('/repo/a');
  assert.deepEqual(policyCalls[0], {});
  assert.equal(specs[0].sandboxPolicy.workspaceRoot, '/repo/a');

  const session = { id: 'session-1' };
  await commands.ready('/repo/a', { session });
  assert.deepEqual(policyCalls[1], { session });
  assert.equal(specs[1].sandboxPolicy.workspaceRoot, '/dsh-host-cwd');
});
