import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createArchReviewAudit, findMissingArchReviews } from '../lib/audit.js';
import { createAnomalyFeed } from '../lib/anomalies.js';
import { appendArchReview, appendIntervention } from '../lib/events.js';

const NOW = Date.parse('2026-12-04T00:00:00.000Z');
const OLD = new Date(NOW - 60 * 60_000).toISOString();

function done(id, updatedAt = OLD) {
  return { id, state: 'done', role: 'coder', updatedAt };
}

function tempRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-audit-'));
  return repo;
}

test('findMissingArchReviews flags only done cards without a review past the grace', () => {
  const tasks = [done('a-1'), done('a-2'), { id: 'a-3', state: 'failed', updatedAt: OLD }, done('a-4', new Date(NOW).toISOString())];
  const events = [{ kind: 'arch_review', task: 'a-2' }];
  const missing = findMissingArchReviews({ tasks, events, now: NOW, graceMs: 10 * 60_000 });
  assert.deepEqual(missing.map((card) => card.id), ['a-1']);
});

test('the audit pushes one anomaly per unreviewed done card and logs a warning', async () => {
  const repo = tempRepo();
  const feed = createAnomalyFeed({ now: () => NOW });
  const warnings = [];
  const tasks = [done('a-1'), done('a-2')];
  const audit = createArchReviewAudit({
    commands: { list: async () => tasks },
    feed,
    now: () => NOW,
    log: (level, ...args) => warnings.push([level, ...args]),
  });
  const missing = await audit.audit(repo);
  assert.equal(missing.length, 2);
  const pending = feed.pending();
  assert.equal(pending.length, 2);
  assert.equal(pending[0].kind, 'arch-review-missing');
  assert.equal(pending[0].repo, repo);
  assert.equal(pending[0].cardId, 'a-1');
  assert.equal(warnings[0][0], 'warn');
});

test('a reviewed card is not flagged', async () => {
  const repo = tempRepo();
  appendArchReview(repo, { card: 'a-1', verdict: 'pass', findings: [] });
  const feed = createAnomalyFeed({ now: () => NOW });
  const audit = createArchReviewAudit({ commands: { list: async () => [done('a-1')] }, feed, now: () => NOW });
  assert.deepEqual(await audit.audit(repo), []);
  assert.equal(feed.pendingCount(), 0);
});

test('more than three queen interventions escalate a stuck card once', async () => {
  const repo = tempRepo();
  const feed = createAnomalyFeed({ now: () => NOW, coalesceMs: 0 });
  const warnings = [];
  const audit = createArchReviewAudit({
    commands: { list: async () => [{ id: 'a-1', state: 'pending', role: 'coder', updatedAt: OLD }] },
    feed,
    now: () => NOW,
    log: (level, ...args) => warnings.push([level, ...args]),
  });
  for (let index = 0; index < 3; index += 1) {
    appendIntervention(repo, { card: 'a-1', action: 'reopen', reason: 'attempt ' + index });
  }
  await audit.audit(repo);
  assert.equal(feed.pendingCount(), 0, 'three interventions is not yet over the limit');
  appendIntervention(repo, { card: 'a-1', action: 'reopen', reason: 'attempt 4' });
  await audit.audit(repo);
  const pending = feed.pending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].kind, 'queen-escalation');
  assert.equal(pending[0].cardId, 'a-1');
  // A second audit does not duplicate the escalation.
  await audit.audit(repo);
  assert.equal(feed.pendingCount(), 1);
});

test('a corrupt or missing event log is not fatal for the audit', async () => {
  const repo = tempRepo();
  fs.mkdirSync(path.join(repo, '.hive'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hive', 'events.jsonl'), 'not json\n');
  const feed = createAnomalyFeed({ now: () => NOW });
  const audit = createArchReviewAudit({ commands: { list: async () => [done('a-1')] }, feed, now: () => NOW });
  assert.equal((await audit.audit(repo)).length, 1);
});

test('the audit requires a command layer and a feed', () => {
  assert.throws(() => createArchReviewAudit({ feed: { push() {} } }), /commands\.list/);
  assert.throws(() => createArchReviewAudit({ commands: { list: async () => [] } }), /anomaly feed/);
});

test('an unreadable board rejects the audit so the patrol can log it', async () => {
  const repo = tempRepo();
  const feed = createAnomalyFeed({ now: () => NOW });
  const audit = createArchReviewAudit({
    commands: { list: async () => { throw new Error('board down'); } },
    feed,
    now: () => NOW,
  });
  await assert.rejects(audit.audit(repo), /board down/);
});

