import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LIMITS_FILE, RepoLimits, validateRoleLimits } from '../lib/limits.js';

function tmpRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-limits-'));
}

function store(overrides = {}) {
  return new RepoLimits({
    roleConcurrency: { coder: 5, tester: 5 },
    repoRoleConcurrency: { '/repo/override': { coder: 1 } },
    defaultRoleConcurrency: 5,
    ...overrides,
  });
}

test('default limit is 5 for every role and config overrides it', () => {
  const repo = tmpRepo();
  try {
    const limits = store();
    assert.equal(limits.limitFor(repo, 'coder'), 5);
    assert.equal(limits.limitFor(repo, 'tester'), 5);
    assert.equal(limits.limitFor(repo, 'reviewer'), 5);
    assert.equal(limits.limitFor('/repo/override', 'coder'), 1);
    assert.equal(limits.limitFor('/repo/override', 'tester'), 5);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('write persists <repo>/.hive/limits.json and a new store restores it', () => {
  const repo = tmpRepo();
  try {
    const limits = store();
    limits.write(repo, { coder: 2, tester: 0 });
    const file = path.join(repo, LIMITS_FILE);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { coder: 2, tester: 0 });

    // Simulate a plugin/DSH restart: a fresh store reads the file.
    const restarted = store();
    assert.equal(restarted.limitFor(repo, 'coder'), 2);
    assert.equal(restarted.limitFor(repo, 'tester'), 0);
    assert.equal(restarted.limitFor(repo, 'reviewer'), 5);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('writes merge with previously persisted roles (partial updates)', () => {
  const repo = tmpRepo();
  try {
    const limits = store();
    limits.write(repo, { coder: 3 });
    limits.write(repo, { tester: 1 });
    const persisted = JSON.parse(fs.readFileSync(path.join(repo, LIMITS_FILE), 'utf8'));
    assert.deepEqual(persisted, { coder: 3, tester: 1 });
    assert.equal(limits.limitFor(repo, 'coder'), 3);
    assert.equal(limits.limitFor(repo, 'tester'), 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('mtime changes hot-reload the persisted limits', () => {
  const repo = tmpRepo();
  try {
    const limits = store();
    limits.write(repo, { coder: 2 });
    assert.equal(limits.limitFor(repo, 'coder'), 2);

    const file = path.join(repo, LIMITS_FILE);
    fs.writeFileSync(file, JSON.stringify({ coder: 4 }, null, 2));
    // Force a distinct mtime even on coarse filesystems.
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(file, future, future);

    limits.refresh(repo);
    assert.equal(limits.limitFor(repo, 'coder'), 4);
    assert.equal(limits.errorFor(repo), null);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('an invalid limits file is ignored with an error instead of crashing', () => {
  const repo = tmpRepo();
  try {
    fs.mkdirSync(path.join(repo, '.hive'), { recursive: true });
    fs.writeFileSync(path.join(repo, LIMITS_FILE), '{ not json');
    const limits = store();
    limits.refresh(repo);
    assert.equal(limits.limitFor(repo, 'coder'), 5); // fallback
    assert.match(limits.errorFor(repo), /invalid limits file/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('validateRoleLimits enforces role names and 0..999 integers', () => {
  assert.deepEqual(validateRoleLimits({ coder: 0, tester: 9 }), { coder: 0, tester: 9 });
  for (const value of [{ coder: -1 }, { coder: 1000 }, { coder: 1.5 }, { 'bad role': 1 }, null, [1]]) {
    assert.throws(() => validateRoleLimits(value), /roleLimits|integer in 0\.\.999|must be an object/);
  }
});
