import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  RUN_OUTPUT_MAX_BYTES,
  RUN_OUTPUT_MAX_LINES,
  runRecordPath,
  truncateRunOutput,
  writeRunRecord,
} from '../lib/runs.js';

function tempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-runs-'));
}

function record(repo, id) {
  return JSON.parse(fs.readFileSync(path.join(repo, '.hive', 'runs', id + '.json'), 'utf8'));
}

test('a finished card record keeps the documented shape', () => {
  const repo = tempRepo();
  try {
    const wrote = writeRunRecord(repo, {
      cardId: 'card-1',
      agent: 'dsh',
      startedAt: '2026-12-04T00:00:00.000Z',
      endedAt: '2026-12-04T00:01:00.000Z',
      status: 'done',
      exitCode: 0,
      commit: 'abcdef1234567890',
      sessionId: 'child-1',
      agentName: 'lead/agent-1',
      output: 'worker output\n',
    });
    assert.equal(wrote, true);
    assert.deepEqual(record(repo, 'card-1'), {
      cardId: 'card-1',
      agent: 'dsh',
      startedAt: '2026-12-04T00:00:00.000Z',
      endedAt: '2026-12-04T00:01:00.000Z',
      status: 'done',
      exitCode: 0,
      commit: 'abcdef1234567890',
      sessionId: 'child-1',
      agentName: 'lead/agent-1',
      output: 'worker output\n',
    });
    assert.equal(path.dirname(runRecordPath(repo, 'card-1').file), path.join(repo, '.hive', 'runs'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a running record has no endedAt, exitCode or commit', () => {
  const repo = tempRepo();
  try {
    writeRunRecord(repo, {
      cardId: 'card-2',
      agent: 'dsh',
      startedAt: '2026-12-04T00:00:00.000Z',
      endedAt: null,
      status: 'running',
      output: '',
    });
    const stored = record(repo, 'card-2');
    assert.equal(stored.status, 'running');
    assert.equal(stored.endedAt, null);
    assert.equal(Object.hasOwn(stored, 'exitCode'), false);
    assert.equal(Object.hasOwn(stored, 'commit'), false);
    // No activation started yet, so there is no worker Session to open.
    assert.equal(Object.hasOwn(stored, 'sessionId'), false);
    assert.equal(Object.hasOwn(stored, 'agentName'), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('the output keeps the last 200 lines', () => {
  const lines = Array.from({ length: 300 }, (_, index) => 'line-' + String(index + 1));
  const truncated = truncateRunOutput(lines.join('\n'));
  const kept = truncated.split('\n');
  assert.equal(kept.length, RUN_OUTPUT_MAX_LINES);
  assert.equal(kept[0], 'line-101');
  assert.equal(kept.at(-1), 'line-300');
});

test('the output is capped at 32 KiB', () => {
  const huge = 'x'.repeat(100_000) + 'END';
  const truncated = truncateRunOutput(huge);
  assert.ok(Buffer.byteLength(truncated) <= RUN_OUTPUT_MAX_BYTES);
  assert.ok(truncated.endsWith('END'));
});

test('a multibyte tail is cut on a code point boundary', () => {
  const truncated = truncateRunOutput('中'.repeat(20_000));
  assert.ok(Buffer.byteLength(truncated) <= RUN_OUTPUT_MAX_BYTES);
  assert.equal(truncated.startsWith('\uFFFD'), false);
  assert.equal(truncated.endsWith('中'), true);
  assert.equal(Buffer.from(truncated, 'utf8').toString('utf8'), truncated);
});

test('the smaller of the line tail and the byte tail wins', () => {
  // 200 very long lines exceed 32 KiB, so the byte tail is smaller.
  const longLines = Array.from({ length: 200 }, () => 'y'.repeat(400));
  assert.equal(Buffer.byteLength(truncateRunOutput(longLines.join('\n'))), RUN_OUTPUT_MAX_BYTES);
  // Few short lines stay untouched; bytes never grow the payload.
  assert.equal(truncateRunOutput('short'), 'short');
});

test('only the most recent run is kept', () => {
  const repo = tempRepo();
  try {
    writeRunRecord(repo, {
      cardId: 'card-3',
      agent: 'dsh',
      startedAt: '2026-12-04T00:00:00.000Z',
      endedAt: '2026-12-04T00:01:00.000Z',
      status: 'done',
      exitCode: 0,
      output: 'first',
    });
    writeRunRecord(repo, {
      cardId: 'card-3',
      agent: 'dsh',
      startedAt: '2026-12-04T00:02:00.000Z',
      endedAt: '2026-12-04T00:03:00.000Z',
      status: 'failed',
      exitCode: 1,
      output: 'second',
    });
    const stored = record(repo, 'card-3');
    assert.equal(stored.status, 'failed');
    assert.equal(stored.output, 'second');
    assert.deepEqual(fs.readdirSync(path.join(repo, '.hive', 'runs')), ['card-3.json']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a blank or absent worker Session omits both identity keys', () => {
  const repo = tempRepo();
  try {
    writeRunRecord(repo, {
      cardId: 'card-5',
      agent: 'dsh',
      startedAt: '2026-12-04T00:00:00.000Z',
      endedAt: '2026-12-04T00:01:00.000Z',
      status: 'failed',
      sessionId: '',
      agentName: '',
      output: 'guard denied',
    });
    const stored = record(repo, 'card-5');
    assert.equal(Object.hasOwn(stored, 'sessionId'), false);
    assert.equal(Object.hasOwn(stored, 'agentName'), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('an unsafe card id is rejected before any path is built', () => {
  assert.throws(() => runRecordPath('/repo', '../escape'), /cardId must match/);
  assert.throws(() => runRecordPath('/repo', 'a/b'), /cardId must match/);
  assert.equal(writeRunRecord('/repo', { cardId: '../escape', status: 'done', output: '' }), false);
});

test('a failed write is swallowed instead of failing the card', () => {
  const repo = tempRepo();
  try {
    assert.equal(writeRunRecord(repo, { cardId: 'card-4', status: 'done', output: 'ok' }), true);
    assert.equal(writeRunRecord(repo, null), false);
    assert.equal(writeRunRecord(repo, { status: 'done' }), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
