import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  assertMergeOnCommitHook,
  isMergeOnCommitHook,
  MergeOnCommitHookError,
  PRE_COMMIT_HOOK_ERROR_CODE,
  preCommitHookPath,
  readPreCommitHook,
} from '../lib/hooks.js';

function tmpRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-hooks-'));
}

function writeHook(repo, content) {
  fs.mkdirSync(path.join(repo, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), content);
}

test('a missing merge-on-commit hook is a deferrable environment error', () => {
  const repo = tmpRepo();
  try {
    assert.throws(
      () => assertMergeOnCommitHook(repo),
      (error) => {
        assert.ok(error instanceof MergeOnCommitHookError);
        assert.equal(error.code, PRE_COMMIT_HOOK_ERROR_CODE);
        assert.equal(error.deferrable, true);
        assert.match(error.message, /hive init/);
        return true;
      },
    );
    assert.equal(readPreCommitHook(repo), null);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a non-moc pre-commit hook is rejected with the same environment error', () => {
  const repo = tmpRepo();
  try {
    writeHook(repo, '#!/bin/sh\nnpm test\n');
    assert.throws(() => assertMergeOnCommitHook(repo), (error) => {
      assert.equal(error.code, PRE_COMMIT_HOOK_ERROR_CODE);
      assert.match(error.message, /does not reference merge-on-commit/);
      return true;
    });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('merge-on-commit and moc hooks are accepted', () => {
  const repo = tmpRepo();
  try {
    writeHook(repo, '#!/bin/sh\n# merge-on-commit hook from hive init\nexit 0\n');
    const first = assertMergeOnCommitHook(repo);
    assert.equal(first.path, preCommitHookPath(repo));
    assert.match(first.content, /merge-on-commit/);

    fs.writeFileSync(preCommitHookPath(repo), '#!/bin/sh\n# moc\nexit 0\n');
    assert.equal(isMergeOnCommitHook(readPreCommitHook(repo)), true);
    assert.doesNotThrow(() => assertMergeOnCommitHook(repo));

    assert.equal(isMergeOnCommitHook('#!/bin/sh\nexit 0\n'), false);
    assert.equal(isMergeOnCommitHook(''), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('worktree .git files resolve the hook in the git dir', () => {
  const root = tmpRepo();
  try {
    const gitDir = path.join(root, 'main', '.git', 'worktrees', 'wt');
    fs.mkdirSync(path.join(gitDir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'hooks', 'pre-commit'), '#!/bin/sh\n# merge-on-commit\nexit 0\n');
    const worktree = path.join(root, 'wt');
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: ' + gitDir + '\n');
    assert.equal(preCommitHookPath(worktree), path.join(gitDir, 'hooks', 'pre-commit'));
    assert.doesNotThrow(() => assertMergeOnCommitHook(worktree));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
