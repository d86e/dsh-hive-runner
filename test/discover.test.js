import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { discoverRepos, hasHiveRef } from '../lib/discover.js';

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-discover-'));
}

function looseRefRepo(root, name) {
  const repo = path.join(root, name);
  fs.mkdirSync(path.join(repo, '.git', 'refs', 'hive', 'v1', 'tasks'), { recursive: true });
  return repo;
}

test('discovery finds refs/hive/v1 repositories and skips node_modules/.git', () => {
  const root = tmpRoot();
  try {
    const hive = looseRefRepo(root, 'repo-hive');
    const packed = path.join(root, 'repo-packed');
    fs.mkdirSync(path.join(packed, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(packed, '.git', 'packed-refs'),
      '# pack-refs with: peeled fully-peeled sorted\n'
      + '0123456789abcdef0123456789abcdef01234567 refs/hive/v1/tasks\n',
    );
    const plain = path.join(root, 'repo-plain');
    fs.mkdirSync(path.join(plain, '.git'), { recursive: true });
    looseRefRepo(path.join(root, 'node_modules'), 'ignored');
    fs.mkdirSync(path.join(root, 'nested', 'not-hive', '.git'), { recursive: true });

    assert.equal(hasHiveRef(hive), true);
    assert.equal(hasHiveRef(packed), true);
    assert.equal(hasHiveRef(plain), false);

    const found = discoverRepos({ roots: [root], depth: 2 });
    assert.deepEqual(found, [hive, packed].sort());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('discovery honours the depth bound', () => {
  const root = tmpRoot();
  try {
    const shallow = looseRefRepo(root, 'shallow');
    const deepParent = path.join(root, 'a', 'b', 'c');
    fs.mkdirSync(deepParent, { recursive: true });
    const deep = looseRefRepo(deepParent, 'deep');

    const found = discoverRepos({ roots: [root], depth: 2 });
    assert.deepEqual(found, [shallow]);

    const deeper = discoverRepos({ roots: [root], depth: 4 });
    assert.deepEqual(deeper, [shallow, deep].sort());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('discovery stops at a discovered repository (no nested descent)', () => {
  const root = tmpRoot();
  try {
    const hive = looseRefRepo(root, 'repo');
    looseRefRepo(path.join(hive, 'sub'), 'nested-repo');
    const found = discoverRepos({ roots: [root], depth: 5 });
    assert.deepEqual(found, [hive]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('worktree-style .git files resolve their refs', () => {
  const root = tmpRoot();
  try {
    const gitDir = path.join(root, 'main', '.git', 'worktrees', 'wt');
    fs.mkdirSync(path.join(gitDir, 'refs', 'hive', 'v1', 'tasks'), { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    const worktree = path.join(root, 'wt');
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: ' + gitDir + '\n');
    assert.equal(hasHiveRef(worktree), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
