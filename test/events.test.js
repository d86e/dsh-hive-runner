import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  appendArchReview,
  appendEscalation,
  appendEvent,
  appendIntervention,
  ARCH_REVIEW_KIND,
  EVENTS_FILE,
  normalizeFindings,
  readEventPage,
  readEvents,
} from '../lib/events.js';

function tempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hive-events-'));
}

test('a pass review appends { card, verdict, findings } to .hive/events.jsonl', () => {
  const repo = tempRepo();
  const event = appendArchReview(repo, { card: 'auth-1', verdict: 'pass', findings: [], summary: 'clean' });
  assert.equal(event.kind, ARCH_REVIEW_KIND);
  assert.equal(event.task, 'auth-1');
  assert.equal(event.verdict, 'pass');
  assert.deepEqual(event.findings, []);
  assert.equal(event.summary, 'clean');
  const lines = fs.readFileSync(path.join(repo, EVENTS_FILE), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), event);
});

test('a reject review requires at least one actionable finding', () => {
  const repo = tempRepo();
  assert.throws(() => appendArchReview(repo, { card: 'auth-1', verdict: 'reject', findings: [] }), /actionable finding/);
  assert.throws(() => appendArchReview(repo, { card: 'auth-1', verdict: 'reject' }), /actionable finding/);
  assert.throws(() => appendArchReview(repo, { card: 'auth-1', verdict: 'reject', findings: 'fix it' }), /array of strings/);
  const event = appendArchReview(repo, {
    card: 'auth-1',
    verdict: 'reject',
    findings: ['src/auth/login.ts: extract the token parser instead of duplicating it'],
  });
  assert.equal(event.verdict, 'reject');
  assert.equal(event.findings.length, 1);
});

test('review arguments are validated', () => {
  const repo = tempRepo();
  assert.throws(() => appendArchReview(repo, { card: '../escape', verdict: 'pass' }), /task id/);
  assert.throws(() => appendArchReview(repo, { card: 'auth-1', verdict: 'maybe' }), /pass or reject/);
  assert.throws(
    () => appendArchReview(repo, { card: 'auth-1', verdict: 'pass', findings: ['x'.repeat(600)] }),
    /at most 500/,
  );
  assert.throws(
    () => normalizeFindings(new Array(21).fill('x'), 'pass'),
    /at most 20/,
  );
  assert.throws(() => normalizeFindings([42], 'pass'), /must be a string/);
});

test('readEvents returns the tail newest first and filters by kind/task', () => {
  const repo = tempRepo();
  appendEvent(repo, { ts: '2026-01-01T00:00:00.000Z', actor: 'dsh', kind: 'task_done', task: 'a-1' });
  appendArchReview(repo, { card: 'a-1', verdict: 'pass', findings: [] });
  appendArchReview(repo, { card: 'a-2', verdict: 'reject', findings: ['fix the name'] });
  appendEvent(repo, { ts: '2026-01-01T00:00:01.000Z', actor: 'dsh', kind: 'task_add', task: 'a-3' });
  const all = readEvents(repo);
  assert.equal(all.length, 4);
  assert.equal(all[0].kind, 'task_add', 'newest first');
  const reviews = readEvents(repo, { kind: ARCH_REVIEW_KIND });
  assert.equal(reviews.length, 2);
  assert.deepEqual(reviews.map((event) => event.task), ['a-2', 'a-1']);
  assert.deepEqual(readEvents(repo, { kind: ARCH_REVIEW_KIND, task: 'a-1' }).map((event) => event.verdict), ['pass']);
  assert.deepEqual(readEvents(repo, { limit: 1 }).length, 1);
});

test('an intervention records { card, action, reason } and the removed-card summary', () => {
  const repo = tempRepo();
  const event = appendIntervention(repo, {
    card: 'a-1',
    action: 'remove',
    reason: 'the card was a duplicate of a-2',
    removed: { title: 'add login', state: 'failed', scope: ['src/login.ts'], reason: 'no commit produced' },
    actor: 'queen',
  });
  assert.equal(event.kind, 'queen_intervention');
  assert.equal(event.task, 'a-1');
  assert.equal(event.action, 'remove');
  assert.match(event.reason, /duplicate/);
  assert.deepEqual(event.removed, { title: 'add login', state: 'failed', scope: ['src/login.ts'], reason: 'no commit produced' });
  assert.throws(() => appendIntervention(repo, { card: 'a-1', action: 'remove' }), /must record a reason/);
  assert.throws(() => appendIntervention(repo, { card: 'a-1', action: 'explode', reason: 'x' }), /one of/);
  assert.throws(() => appendIntervention(repo, { card: '../x', action: 'remove', reason: 'x' }), /task id/);
});

test('a rebuild intervention records the replacement cards and the old id in the reason', () => {
  const repo = tempRepo();
  const event = appendIntervention(repo, {
    card: 'a-1',
    action: 'rebuild',
    reason: 'scope was wrong | replacement cards: b-1, b-2',
    newCards: ['b-1', 'b-2'],
    removed: { title: 'vague card', state: 'pending', scope: ['src/'] },
  });
  assert.equal(event.action, 'rebuild');
  assert.deepEqual(event.newCards, ['b-1', 'b-2']);
  assert.equal(event.removed.title, 'vague card');
});

test('escalation events explain where the card is stuck and count interventions', () => {
  const repo = tempRepo();
  const event = appendEscalation(repo, { card: 'a-1', reason: '3 attempts failed at the same test', interventions: 4 });
  assert.equal(event.kind, 'queen_escalation');
  assert.equal(event.task, 'a-1');
  assert.equal(event.interventions, 4);
  assert.throws(() => appendEscalation(repo, { card: 'a-1', reason: '  ' }), /explain where/);
});

test('a missing or corrupt event log degrades to an empty list', () => {
  const repo = tempRepo();
  assert.deepEqual(readEvents(repo), []);
  fs.mkdirSync(path.join(repo, '.hive'), { recursive: true });
  fs.writeFileSync(path.join(repo, EVENTS_FILE), 'not json\n{"kind":"x"}\n');
  const events = readEvents(repo);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'x');
});

test('appendEvent rejects a non-object event', () => {
  const repo = tempRepo();
  assert.throws(() => appendEvent(repo, null), /event must be an object/);
  assert.throws(() => appendEvent(repo, []), /event must be an object/);
});

test('readEventPage returns an afterKey and only appended events', () => {
  const repo = tempRepo();
  try {
    appendEvent(repo, { ts: '2026-12-06T00:00:00.000Z', actor: 'a', kind: 'one' });
    appendEvent(repo, { ts: '2026-12-06T00:00:01.000Z', actor: 'a', kind: 'two' });
    const first = readEventPage(repo, { limit: 10 });
    assert.deepEqual(first.events.map((event) => event.kind), ['two', 'one']);
    assert.equal(first.reset, false);
    assert.equal(typeof first.afterKey, 'string');

    appendEvent(repo, { ts: '2026-12-06T00:00:02.000Z', actor: 'a', kind: 'three' });
    const second = readEventPage(repo, { after: first.afterKey, limit: 10 });
    assert.equal(second.reset, false);
    assert.deepEqual(second.events.map((event) => event.kind), ['three']);
    assert.notEqual(second.afterKey, first.afterKey);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('readEventPage resets its cursor after the event log is pruned/rewritten', () => {
  const repo = tempRepo();
  try {
    appendEvent(repo, { ts: '2026-12-06T00:00:00.000Z', actor: 'a', kind: 'old-one' });
    appendEvent(repo, { ts: '2026-12-06T00:00:01.000Z', actor: 'a', kind: 'old-two' });
    const first = readEventPage(repo, { limit: 10 });
    assert.equal(typeof first.afterKey, 'string');
    fs.writeFileSync(path.join(repo, EVENTS_FILE), JSON.stringify({ ts: '2026-12-06T00:00:02.000Z', actor: 'a', kind: 'new-after-prune' }) + '\n');
    const second = readEventPage(repo, { after: first.afterKey, limit: 10 });
    assert.equal(second.reset, true);
    assert.deepEqual(second.events.map((event) => event.kind), ['new-after-prune']);
    assert.equal(typeof second.afterKey, 'string');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('an after page with a limit does not skip the remaining appended events', () => {
  const repo = tempRepo();
  try {
    appendEvent(repo, { kind: 'seed' });
    const first = readEventPage(repo, { limit: 10 });
    appendEvent(repo, { kind: 'new-1' });
    appendEvent(repo, { kind: 'new-2' });
    appendEvent(repo, { kind: 'new-3' });
    const page1 = readEventPage(repo, { after: first.afterKey, limit: 2 });
    assert.deepEqual(page1.events.map((event) => event.kind), ['new-1', 'new-2']);
    const page2 = readEventPage(repo, { after: page1.afterKey, limit: 2 });
    assert.deepEqual(page2.events.map((event) => event.kind), ['new-3']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
