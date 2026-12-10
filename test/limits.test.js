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
test('partial limits updates merge, never replace existing roles', () => {
  const repo = tmpRepo();
  try {
    const limits = store();
    limits.write(repo, { coder: 20, worker: 20 });
    limits.write(repo, { queen: 1 });
    const persisted = JSON.parse(fs.readFileSync(path.join(repo, LIMITS_FILE), 'utf8'));
    assert.deepEqual(persisted, { coder: 20, worker: 20, queen: 1 });
    assert.equal(limits.limitFor(repo, 'coder'), 20);
    assert.equal(limits.limitFor(repo, 'worker'), 20);
    assert.equal(limits.limitFor(repo, 'queen'), 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('limits are written to a temporary file and atomically renamed', () => {
  const repo = tmpRepo();
  const writes = [];
  const renames = [];
  const io = {
    ...fs,
    writeFileSync(file, content) {
      writes.push({ file, content });
      fs.writeFileSync(file, content);
    },
    renameSync(from, to) {
      renames.push({ from, to });
      fs.renameSync(from, to);
    },
  };
  try {
    const limits = new RepoLimits({ io, defaultRoleConcurrency: 5 });
    limits.write(repo, { coder: 7 });
    const finalFile = path.join(repo, LIMITS_FILE);
    assert.equal(writes.length, 1);
    assert.notEqual(writes[0].file, finalFile, 'writes the temporary file first');
    assert.deepEqual(renames, [{ from: writes[0].file, to: finalFile }]);
    assert.deepEqual(JSON.parse(fs.readFileSync(finalFile, 'utf8')), { coder: 7 });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('queen runtime can move within cap and is memory-only (restart returns cap)', () => {
  const repo = tmpRepo();
  try {
    const limits = store();
    limits.write(repo, { coder: 5 });
    limits.setRuntime(repo, { coder: 2 });
    assert.equal(limits.limitFor(repo, 'coder'), 2);
    assert.deepEqual(limits.statusFor(repo).runtime, { coder: 2, tester: 5 });
    assert.equal(limits.statusFor(repo).cap.coder, 5);
    limits.setRuntime(repo, { coder: 4 });
    assert.equal(limits.limitFor(repo, 'coder'), 4);

    const restarted = store();
    assert.equal(restarted.limitFor(repo, 'coder'), 5, 'runtime is memory-only');
    assert.deepEqual(restarted.statusFor(repo).runtime, { coder: 5, tester: 5 });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a smaller human cap clamps runtime', () => {
  const repo = tmpRepo();
  try {
    const limits = store();
    limits.write(repo, { coder: 5 });
    limits.setRuntime(repo, { coder: 4 });
    limits.write(repo, { coder: 2 });
    assert.equal(limits.limitFor(repo, 'coder'), 2);
    assert.equal(limits.statusFor(repo).runtime.coder, 2);
    limits.write(repo, { coder: 7 });
    assert.equal(limits.statusFor(repo).runtime.coder, 7, 'cap change resets runtime to cap');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('runtime above cap is rejected', () => {
  const repo = tmpRepo();
  try {
    const limits = store();
    limits.write(repo, { coder: 2 });
    assert.throws(() => limits.setRuntime(repo, { coder: 3 }), /must be <= cap 2/);
    assert.throws(() => limits.setRuntime(repo, { coder: 0 }), /at least 1/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('rolesFor discovers roles.yaml roles and ignores legacy queue counters', () => {
  const repo = tmpRepo();
  const hiveDir = path.join(repo, '.hive');
  fs.mkdirSync(hiveDir, { recursive: true });
  fs.writeFileSync(path.join(hiveDir, 'roles.yaml'), [
    'queen:',
    '  prompt: .hive/roles/queen.md',
    'coder:',
    '  prompt: .hive/roles/coder.md',
    'worker:',
    '  prompt: .hive/roles/worker.md',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(hiveDir, 'limits.json'), JSON.stringify({ completed: 5, inFlight: 5, queued: 5, coder: 2 }) + '\n');
  try {
    const limits = store();
    const roles = limits.rolesFor(repo);
    assert.ok(roles.includes('worker'), 'worker from roles.yaml must be listed without an explicit cap');
    assert.ok(roles.includes('coder'));
    assert.ok(!roles.includes('queen'), 'queen is not a dispatched worker role');
    assert.ok(!roles.includes('completed'), 'legacy queue counters are not roles');
    assert.ok(!roles.includes('inFlight'));
    assert.equal(limits.limitFor(repo, 'worker'), 5);
    assert.equal(limits.limitFor(repo, 'coder'), 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
