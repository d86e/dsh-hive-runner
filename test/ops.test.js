import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  loadOpsPolicy,
  OPS_ACTIONS,
  OPS_LONG_RUNNING_MESSAGE,
  opsDeniedEvent,
  planOpsAction,
  runOpsCommand,
  validateOpsCommand,
} from '../lib/ops.js';
import { createQueenHiveScopeEnforcer } from '../lib/queen-scope.js';

function tempRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-ops-'));
  fs.mkdirSync(path.join(repo, '.hive'), { recursive: true });
  return repo;
}

const emptyPolicy = { entries: [] };

test('every action is in the enum and maps to a host or explicit shell plan', () => {
  for (const action of ['status', 'pause', 'resume', 'limits', 'run-round', 'health', 'services']) {
    const plan = planOpsAction(action, undefined, { repo: '/repo', policy: emptyPolicy });
    assert.equal(plan.kind, 'host', action);
  }
  assert.deepEqual(planOpsAction('diagnose', ['git', 'status'], { repo: '/repo', policy: emptyPolicy }), { kind: 'shell', action: 'diagnose', argv: ['git', 'status'] });
  for (const action of ['test', 'typecheck', 'build']) {
    assert.deepEqual(planOpsAction(action, undefined, { repo: '/repo', policy: emptyPolicy }).argv, ['pnpm', action]);
  }
  assert.deepEqual(OPS_ACTIONS.includes('services'), true);
  assert.throws(() => planOpsAction('shell', undefined, { repo: '/repo', policy: emptyPolicy }), /unknown hive_ops action/);
});

test('diagnose accepts only the read-only whitelist', () => {
  const repo = tempRepo();
  try {
    for (const argv of [
      ['git', 'status'],
      ['git', 'log', '--oneline', '-5'],
      ['git', 'diff', '--stat'],
      ['git', 'show', 'HEAD'],
      ['ls', '-la'],
      ['curl', '-s', 'http://127.0.0.1:3000/health'],
      ['lsof', '-i', ':3000'],
    ]) {
      assert.doesNotThrow(() => validateOpsCommand(argv, { repo, policy: emptyPolicy }), argv.join(' '));
    }
    for (const argv of [
      ['git', 'branch', '--list'],
      ['git', 'push'],
      ['cat', 'README.md'],
      ['pnpm', 'test'],
      ['grep', 'x', 'README.md'],
      ['curl', 'http://example.com'],
      ['curl', '-o', 'out', 'http://127.0.0.1:3000/'],
      ['git', 'diff', '--output=out.patch'],
    ]) {
      assert.throws(() => validateOpsCommand(argv, { repo, policy: emptyPolicy }), Error, argv.join(' '));
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('diagnose can be extended by .hive/ops.yaml without allowing mutations', () => {
  const repo = tempRepo();
  try {
    fs.writeFileSync(path.join(repo, '.hive', 'ops.yaml'), [
      'allow:',
      '  - git remote -v',
      '  - kubectl get pods',
      '  - rm -rf src',
    ].join('\n'));
    const policy = loadOpsPolicy(repo);
    assert.doesNotThrow(() => validateOpsCommand(['git', 'remote', '-v'], { repo, policy }));
    assert.doesNotThrow(() => validateOpsCommand(['kubectl', 'get', 'pods'], { repo, policy }));
    assert.throws(() => validateOpsCommand(['rm', '-rf', 'src'], { repo, policy }), /禁止/);
    assert.throws(() => validateOpsCommand(['git', 'push'], { repo, policy }));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('long-running dev/serve/watch is rejected with the agent-task guidance', () => {
  for (const args of [['pnpm', 'dev'], ['pnpm', 'run', 'serve'], ['vite', 'watch']]) {
    assert.throws(
      () => planOpsAction('diagnose', args, { repo: '/repo', policy: emptyPolicy }),
      (error) => error.message === OPS_LONG_RUNNING_MESSAGE,
      args.join(' '),
    );
  }
});

test('shell action records hive_ops with timeout and 64 KiB truncation', async () => {
  const repo = tempRepo();
  try {
    const result = await runOpsCommand({
      repo,
      argv: ['git', 'status'],
      action: 'diagnose',
      validate: true,
      run: async (command, options) => {
        assert.equal(options.workdir, repo);
        assert.equal(options.timeoutMs, 120_000);
        return { exitCode: 0, stdout: 'clean\n', stderr: '', timedOut: false };
      },
    });
    assert.equal(result.stdout, 'clean\n');
    const timeout = await runOpsCommand({
      repo,
      argv: ['pnpm', 'test'],
      action: 'test',
      validate: false,
      run: async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: true }),
    });
    assert.equal(timeout.timedOut, true);
    const huge = await runOpsCommand({
      repo,
      argv: ['git', 'log'],
      action: 'diagnose',
      validate: true,
      run: async () => ({ exitCode: 0, stdout: 'x'.repeat(80 * 1024), stderr: '', timedOut: false }),
    });
    assert.equal(huge.truncated, true);
    assert.match(huge.stdout, /truncated at 65536 bytes/);
    const events = fs.readFileSync(path.join(repo, '.hive', 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(events.at(-1).kind, 'hive_ops');
    assert.equal(events.at(-1).action, 'diagnose');
    assert.equal(events.at(-1).timedOut, false);
    assert.equal(events.at(-1).truncated, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('cross-repo hive_ops is rejected before execution', () => {
  const enforcer = createQueenHiveScopeEnforcer({
    isQueenSession: (id) => id === 'queen',
    resolveCwd: () => '/repos/alpha',
    hasQueenRole: () => false,
  });
  assert.throws(
    () => enforcer('hive_ops', { repo: { type: 'string' }, action: { type: 'string' } }, { repo: '/repos/beta', action: 'status' }, { agent: { session: { id: 'queen' } } }),
    /女王只能操作自己所在的仓库/,
  );
});

test('denied audit events carry action and args', () => {
  const event = opsDeniedEvent('/repo', 'diagnose', ['git', 'push'], new Error('denied'), 'queen');
  assert.equal(event.kind, 'hive_ops');
  assert.equal(event.action, 'diagnose');
  assert.deepEqual(event.args, ['git', 'push']);
  assert.equal(event.allowed, false);
});
