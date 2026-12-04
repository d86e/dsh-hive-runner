import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildCommand,
  createCommands,
  HiveCommandError,
  missingBinaryHint,
  npxFallbackCommand,
} from '../lib/commands.js';

/** Minimal ctx.shell that records commands and returns canned output. */
function fakeShell(options = {}) {
  const requests = [];
  const shell = {
    resolve(request) {
      requests.push(request);
      return { ...request, workdir: request.workdir ?? '/default', timeoutMs: request.timeoutMs ?? 1000, stdoutMaxBytes: request.stdoutMaxBytes ?? 1024, onExpiry: 'kill' };
    },
    async execute() {
      const result = {
        exitCode: options.exitCode ?? 0,
        signal: null,
        timedOut: false,
        aborted: false,
        timeoutMs: 1000,
        stdout: { text: typeof options.stdout === 'function' ? options.stdout() : (options.stdout ?? '') },
        stderr: { text: options.stderr ?? '' },
      };
      return { result: async () => result, kill: () => false };
    },
  };
  return { shell, requests };
}

function commandsWith(shellOptions) {
  const { shell, requests } = fakeShell(shellOptions);
  const ctx = { get: (name) => (name === 'shell' ? shell : undefined) };
  const commands = createCommands({
    ctx,
    config: {
      tasksBin: 'hive-tasks',
      hiveBin: 'hive',
      rolesBin: 'hive',
      gitBin: 'git',
      agent: 'dsh',
      ttl: '5m',
      cliTimeoutMs: 1000,
      headTimeoutMs: 1000,
      acceptanceTimeoutMs: 1000,
    },
  });
  return { commands, requests };
}

test('list builds an allowlisted state/role filter', () => {
  assert.equal(buildCommand('list'), 'hive-tasks list --json');
  assert.equal(
    buildCommand('list', { state: 'failed', role: 'coder' }),
    "hive-tasks list --json --state 'failed' --role 'coder'",
  );
  assert.throws(() => buildCommand('list', { state: 'blocked' }), (error) => error instanceof HiveCommandError);
  assert.throws(() => buildCommand('list', { role: 'Not A Role' }), (error) => error instanceof HiveCommandError);
});

test('add quotes every field and validates the card contract', () => {
  const command = buildCommand('add', {
    title: "POST /users handler; it's small",
    role: 'coder',
    scope: ['src/users.ts', 'resource:port:3000'],
    after: ['user-table-1'],
    priority: 7,
    goal: 'accept a user payload',
    acceptance: 'npm test -- users',
    tags: ['fix', 'api'],
    reviewOf: 'user-table-1',
  });
  assert.equal(
    command,
    "hive-tasks add --json --title 'POST /users handler; it'\\''s small' --role 'coder' "
    + "--scope 'src/users.ts' --scope 'resource:port:3000' --after 'user-table-1' --priority 7 "
    + "--goal 'accept a user payload' --acceptance 'npm test -- users' --tag 'fix' --tag 'api' "
    + "--review-of 'user-table-1'",
  );
  assert.throws(() => buildCommand('add', { title: '   ' }), /must not be empty/);
  assert.throws(() => buildCommand('add', { title: 'x', priority: 5000 }), /-1000\.\.1000/);
  assert.throws(() => buildCommand('add', { title: 'x', scope: 'src/a.ts' }), /array of strings/);
  assert.throws(() => buildCommand('add', { title: 'x', after: ['../escape'] }), /must match/);
  assert.throws(() => buildCommand('add', { title: 'x', acceptance: 'y'.repeat(4001) }), /at most 4000/);
  // A draft card is a note, not dispatchable work; the CLI no longer requires
  // acceptance for it, so the command forwards --draft.
  assert.match(buildCommand('add', { title: 'x', draft: true }), /--draft$/);
  assert.equal(buildCommand('add', { title: 'x', acceptance: 'true' }).includes('--draft'), false);
});

test('reopen/retry/rm are allowlisted and never force', () => {
  assert.equal(
    buildCommand('reopen', { id: 'a-1', reason: 'acceptance failed: boom' }),
    "hive-tasks reopen 'a-1' --json --reason 'acceptance failed: boom'",
  );
  assert.equal(buildCommand('reopen', { id: 'a-1' }), "hive-tasks reopen 'a-1' --json");
  assert.equal(buildCommand('retry', { id: 'a-1' }), "hive-tasks retry 'a-1' --json");
  assert.equal(buildCommand('remove', { id: 'a-1' }), "hive-tasks rm 'a-1'");
  // Even when a caller passes force, the queen's rm never forwards it.
  assert.equal(buildCommand('remove', { id: 'a-1', force: true }), "hive-tasks rm 'a-1'");
  assert.throws(() => buildCommand('remove', { id: '../x' }), /must match/);
});

test('edit builds the hive-tasks 1.9 partial update flags', () => {
  const command = buildCommand('edit', {
    id: 'a-1',
    title: 'corrected title',
    role: 'coder',
    priority: 3,
    acceptance: 'npm test -- a',
    scopeAdd: ['src/a.ts'],
    scopeRemove: ['old.ts'],
    afterSet: ['b-1'],
    tagMutations: ['+fix', '-obsolete'],
    superseded: true,
    reason: 'replaced by b-1',
  });
  assert.equal(
    command,
    "hive-tasks edit 'a-1' --json --title 'corrected title' --role 'coder' --scope-add 'src/a.ts' "
    + "--scope-remove 'old.ts' --after-set 'b-1' --priority 3 --acceptance 'npm test -- a' "
    + "--tag '+fix' --tag '-obsolete' --superseded --reason 'replaced by b-1'",
  );
  assert.equal(buildCommand('edit', { id: 'a-1', afterSet: [] }), "hive-tasks edit 'a-1' --json --after-set ''");
  assert.equal(buildCommand('edit', { id: 'a-1', superseded: false }), "hive-tasks edit 'a-1' --json --no-superseded");
  assert.throws(() => buildCommand('edit', { id: 'a-1' }), /at least one field/);
  assert.throws(() => buildCommand('edit', { id: 'a-1', priority: 1.5 }), /integer/);
  assert.throws(() => buildCommand('edit', { id: 'a-1', tagMutations: ['fix'] }), /\+tag or -tag/);
  assert.throws(() => buildCommand('edit', { id: 'a-1', afterSet: ['../x'] }), /must match/);
});

test('split sends at least two entries as one inline JSON argument', () => {
  const cards = [
    { title: 'one', acceptance: 'npm test -- one', scope: ['src/one.ts'] },
    { title: 'two', acceptance: 'npm test -- two', after: ['a-1'] },
  ];
  const command = buildCommand('split', { id: 'a-1', cards, reason: 'too coarse' });
  const prefix = "hive-tasks split 'a-1' --into '";
  const suffix = "' --json --reason 'too coarse'";
  assert.ok(command.startsWith(prefix));
  assert.ok(command.endsWith(suffix));
  // The task JSON has no single quotes, so quote() only wraps it: decode directly.
  assert.deepEqual(JSON.parse(command.slice(prefix.length, command.length - suffix.length)), cards);
  assert.throws(() => buildCommand('split', { id: 'a-1', cards: [{ title: 'only', acceptance: 'true' }] }), /at least two/);
  assert.throws(() => buildCommand('split', { id: 'a-1', cards: [null, null] }), /must be an object/);
  assert.throws(
    () => buildCommand('split', { id: 'a-1', cards: [{ title: 'a', priority: 1 }, { title: 'b' }] }),
    /not supported by hive-tasks 1.9/,
  );
});

test('supersede requires a reason and forwards replaced-by', () => {
  assert.equal(
    buildCommand('supersede', { id: 'a-1', reason: 'goal changed' }),
    "hive-tasks supersede 'a-1' --json --reason 'goal changed'",
  );
  assert.equal(
    buildCommand('supersede', { id: 'a-1', reason: 'goal changed', replacedBy: 'b-1' }),
    "hive-tasks supersede 'a-1' --json --reason 'goal changed' --replaced-by 'b-1'",
  );
  assert.throws(() => buildCommand('supersede', { id: 'a-1' }), /must be a string/);
});

test('the command layer runs edit/split/supersede and parses the results', async () => {
  const card = { id: 'a-1', title: 'x', state: 'pending' };
  const { commands, requests } = commandsWith({ stdout: JSON.stringify(card) });
  assert.deepEqual(await commands.edit('/repo', 'a-1', { title: 'x' }), card);
  assert.match(requests[0].command, /^hive-tasks edit 'a-1' --json --title 'x'$/);
  assert.deepEqual(
    await commands.split('/repo', 'a-1', [{ title: 'x', acceptance: 'true' }, { title: 'y', acceptance: 'true' }], { reason: 'r' }),
    card,
  );
  assert.match(requests[1].command, /^hive-tasks split 'a-1' --into '/);
  assert.deepEqual(await commands.supersede('/repo', 'a-1', { reason: 'r', replacedBy: 'b-1' }), card);
  assert.match(requests[2].command, /^hive-tasks supersede 'a-1' --json --reason 'r' --replaced-by 'b-1'$/);
  const splitResult = { task: { id: 'a-1', superseded: true }, cards: [{ id: 'b-1' }, { id: 'c-1' }] };
  const splitStub = commandsWith({ stdout: JSON.stringify(splitResult) });
  assert.deepEqual(
    await splitStub.commands.split('/repo', 'a-1', [{ title: 'x', acceptance: 'true' }, { title: 'y', acceptance: 'true' }], {}),
    splitResult,
  );
});
test('lesson add, roles list/add/rm build the umbrella commands', () => {
  assert.equal(
    buildCommand('lessonAdd', { text: 'keep the parser pure', scope: 'src/*.ts', evidence: 'sha-1', status: 'confirmed' }, { hive: 'hive' }),
    "hive lesson add --scope 'src/*.ts' --evidence 'sha-1' --status 'confirmed' 'keep the parser pure'",
  );
  assert.equal(buildCommand('rolesList', {}, { roles: 'hive' }), 'hive roles list --json');
  assert.equal(
    buildCommand('rolesAdd', { name: 'architect', adapter: 'claude', model: 'deepseek-pro', prompt: '.hive/roles/architect.md', description: 'owns ADRs', force: true }, { roles: 'hive' }),
    "hive roles add 'architect' --adapter 'claude' --model 'deepseek-pro' --prompt '.hive/roles/architect.md' --description 'owns ADRs' --force",
  );
  assert.equal(buildCommand('rolesRemove', { name: 'architect' }, { roles: 'hive' }), "hive roles rm 'architect'");
  assert.equal(npxFallbackCommand('rolesList', {}, { roles: 'hive' }), "'npx' '-y' '-p' '@d86e/hive' 'hive' roles list --json");
  assert.equal(npxFallbackCommand('rolesList', {}, { roles: '/abs/hive' }), null);
  assert.match(missingBinaryHint('rolesList', { roles: 'hive' }), /rolesBin/);
  assert.throws(() => buildCommand('rolesAdd', { name: 'Bad Name' }), /must match/);
  assert.throws(() => buildCommand('rolesAdd', { name: 'ok', adapter: 'vim' }), /must match/);
  assert.throws(() => buildCommand('lessonAdd', { text: '' }), /must not be empty/);
  assert.throws(() => buildCommand('lessonAdd', { text: 'x', status: 'maybe' }), /must match/);
});

test('the command layer parses the new card and lesson reads', async () => {
  const cards = [{ id: 'a-1', state: 'done' }];
  const { commands, requests } = commandsWith({ stdout: JSON.stringify(cards) });
  assert.deepEqual(await commands.list('/repo', { state: 'done' }), cards);
  assert.equal(requests[0].command, "hive-tasks list --json --state 'done'");
  assert.equal(requests[0].env.HIVE_AGENT, 'dsh');
  assert.deepEqual(await commands.rolesList('/repo'), cards);
  assert.match(requests[1].command, /^hive roles list --json$/);
  assert.match(requests[1].env.HIVE_AGENT, /dsh/);
});

test('add/reopen/retry parse the CLI JSON and require success', async () => {
  const { commands, requests } = commandsWith({ stdout: JSON.stringify({ id: 'new-1', title: 'x' }) });
  const card = await commands.add('/repo', { title: 'x', scope: ['a.ts'], acceptance: 'true' });
  assert.deepEqual(card, { id: 'new-1', title: 'x' });
  assert.match(requests[0].command, /hive-tasks add --json --title 'x' --scope 'a.ts' --acceptance 'true'/);
  assert.deepEqual(await commands.reopen('/repo', 'a-1', { reason: 'retry' }), { id: 'new-1', title: 'x' });
  assert.deepEqual(await commands.retry('/repo', 'a-1'), { id: 'new-1', title: 'x' });
  assert.equal(await commands.remove('/repo', 'a-1'), JSON.stringify({ id: 'new-1', title: 'x' }));

  const failing = commandsWith({ exitCode: 2, stderr: 'task a-1 is claimed by dsh' });
  await assert.rejects(failing.commands.remove('/repo', 'a-1'), /hive-tasks rm a-1 exited 2/);
  await assert.rejects(failing.commands.lessonAdd('/repo', { text: 'x' }), /hive lesson add/);
  await assert.rejects(failing.commands.rolesAdd('/repo', { name: 'architect' }), /hive roles add/);
});