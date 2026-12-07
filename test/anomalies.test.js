import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ANOMALY_KINDS,
  createAnomalyFeed,
  labelOf,
  renderDigest,
} from '../lib/anomalies.js';

test('anomalies coalesce per kind/repo/card inside the window', () => {
  let clock = 1_000;
  const feed = createAnomalyFeed({ now: () => clock, coalesceMs: 500 });
  feed.push({ kind: ANOMALY_KINDS.CARD_FAILED, repo: '/r', cardId: 'a-1', detail: 'acceptance failed' });
  clock += 100;
  feed.push({ kind: ANOMALY_KINDS.CARD_FAILED, repo: '/r', cardId: 'a-1', detail: 'acceptance failed again' });
  assert.equal(feed.size(), 1);
  assert.equal(feed.pending()[0].count, 2);
  assert.equal(feed.pending()[0].detail, 'acceptance failed again');
  clock += 1_000;
  feed.push({ kind: ANOMALY_KINDS.CARD_FAILED, repo: '/r', cardId: 'a-1' });
  assert.equal(feed.size(), 2, 'outside the window it is a new entry');
});

test('different cards or repos never coalesce and malformed events are ignored', () => {
  const feed = createAnomalyFeed({ now: () => 0 });
  feed.push({ kind: 'heartbeat-warn', repo: '/r', cardId: 'a-1' });
  feed.push({ kind: 'heartbeat-warn', repo: '/r', cardId: 'a-2' });
  feed.push({ kind: 'heartbeat-warn', repo: '/other', cardId: 'a-1' });
  feed.push(null);
  feed.push({ kind: '' });
  feed.push({ kind: 42 });
  assert.equal(feed.size(), 3);
});

test('markDelivered moves entries out of pending; list can include both', () => {
  const feed = createAnomalyFeed({ now: () => 0 });
  const first = feed.push({ kind: 'card-timeout', repo: '/r', cardId: 'a-1' });
  const second = feed.push({ kind: 'auto-paused', repo: '/r' });
  assert.equal(feed.pendingCount(), 2);
  assert.equal(feed.markDelivered([first.id, 'unknown']), 1);
  assert.equal(feed.pendingCount(), 1);
  assert.deepEqual(feed.pending().map((entry) => entry.id), [second.id]);
  assert.equal(feed.list({ pendingOnly: false }).length, 2);
  assert.equal(feed.list({ pendingOnly: true }).length, 1);
  // Delivering an already delivered entry is a no-op.
  assert.equal(feed.markDelivered([first.id]), 0);
});

test('the feed keeps at most max entries, dropping the oldest', () => {
  const feed = createAnomalyFeed({ now: () => 0, max: 3, coalesceMs: 0 });
  for (let index = 0; index < 5; index += 1) {
    feed.push({ kind: 'round-failed', repo: '/r' + index });
  }
  assert.equal(feed.size(), 3);
  const repos = feed.list().map((entry) => entry.repo);
  assert.deepEqual(repos, ['/r4', '/r3', '/r2']);
});

test('renderDigest is bounded, carries counts and ends with the queen boundary', () => {
  const feed = createAnomalyFeed({ now: () => 0 });
  feed.push({ kind: 'card-timeout', repo: '/repo', cardId: 'auth-1', role: 'coder', detail: 'task timeout after 1800000ms' });
  feed.push({ kind: 'heartbeat-warn', repo: '/repo', cardId: 'auth-2', role: 'tester', detail: 'no commit observed' });
  feed.push({ kind: 'heartbeat-warn', repo: '/repo', cardId: 'auth-2', role: 'tester', detail: 'no commit observed' });
  const digest = renderDigest(feed.pending());
  assert.match(digest, /^\[hive-runner\] supervision digest/);
  assert.match(digest, /2 pending item\(s\), 3 occurrence\(s\)/);
  assert.match(digest, /repo: \/repo/);
  assert.match(digest, /card-timeout card=auth-1 role=coder/);
  assert.match(digest, /heartbeat-warn card=auth-2 role=tester ×2/);
  assert.match(digest, /Do not edit code, do not commit, do not claim or done a card\./);
  assert.equal(renderDigest([]), '');
});

test('the digest caps the item list and points at hive_anomalies', () => {
  const feed = createAnomalyFeed({ now: () => 0, coalesceMs: 0, max: 100 });
  for (let index = 0; index < 15; index += 1) {
    feed.push({ kind: 'card-failed', repo: '/r', cardId: 'card-' + index, detail: 'x' });
  }
  const digest = renderDigest(feed.pending(), { max: 10 });
  assert.match(digest, /and 5 more \(hive_anomalies lists all\)/);
});

test('labelOf handles a minimal entry', () => {
  assert.equal(labelOf({ kind: 'round-failed' }), 'round-failed');
  assert.equal(labelOf(null), '');
});
test('anomaly feed can filter list/pending/ack by repository', () => {
  const feed = createAnomalyFeed({ now: () => 1000 });
  const panel = feed.push({ kind: 'worker-aborted', repo: '/repos/panel', cardId: 'p-1' });
  const zt = feed.push({ kind: 'worker-aborted', repo: '/repos/zt', cardId: 'z-1' });
  assert.deepEqual(feed.list({ repo: '/repos/zt' }).map((entry) => entry.id), [zt.id]);
  assert.deepEqual(feed.pending('/repos/zt').map((entry) => entry.id), [zt.id]);
  assert.equal(feed.pendingCount('/repos/zt'), 1);
  assert.equal(feed.markDelivered([panel.id], undefined, { repo: '/repos/zt' }), 0);
  assert.equal(feed.pendingCount('/repos/zt'), 1);
  assert.equal(feed.markDelivered([zt.id], undefined, { repo: '/repos/zt' }), 1);
  assert.equal(feed.pendingCount('/repos/zt'), 0);
});
