import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createQueenMessage, createQueenNotifier, QUEEN_NOTICE_SOURCE, resolveQueenAgent } from '../lib/notify.js';

function fakeCtx(agents) {
  return {
    get(name) {
      return name === 'agents' ? { get: (id) => agents.get(id) } : undefined;
    },
  };
}

test('a live queen receives an ordinary identified user message through followup', () => {
  const delivered = [];
  const agents = new Map([['session-1', { followup: (message) => delivered.push(message) }]]);
  const notifier = createQueenNotifier({ ctx: fakeCtx(agents), queenSession: { sessionId: 'session-1' } });
  const result = notifier.deliver('[hive-runner] digest');
  assert.deepEqual(result, { delivered: true, via: 'followup' });
  assert.equal(delivered.length, 1);
  const message = delivered[0];
  assert.equal(message.role, 'user');
  assert.equal(typeof message.id, 'string');
  assert.match(message.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(message.source, { kind: QUEEN_NOTICE_SOURCE });
  assert.deepEqual(message.content, [{ type: 'text', text: '[hive-runner] digest' }]);
});

test('steer and inject are fallbacks when followup is absent', () => {
  const calls = [];
  const agents = new Map([
    ['s1', { steer: (message) => calls.push(['steer', message]) }],
    ['s2', { inject: (message) => calls.push(['inject', message]) }],
  ]);
  const ctx = fakeCtx(agents);
  assert.deepEqual(
    createQueenNotifier({ ctx, queenSession: { sessionId: 's1' } }).deliver('x'),
    { delivered: true, via: 'steer' },
  );
  assert.deepEqual(
    createQueenNotifier({ ctx, queenSession: { sessionId: 's2' } }).deliver('x'),
    { delivered: true, via: 'inject' },
  );
  assert.equal(calls.length, 2);
});

test('no registered or live session keeps the digest undelivered', () => {
  const agents = new Map();
  const notifier = createQueenNotifier({ ctx: fakeCtx(agents), queenSession: { sessionId: null } });
  assert.deepEqual(notifier.deliver('x'), { delivered: false, reason: 'no-live-queen-session' });
  notifier.hasLiveQueen();
  assert.equal(notifier.hasLiveQueen(), false);
  const unregistered = createQueenNotifier({ ctx: fakeCtx(agents), queenSession: { sessionId: 'gone' } });
  assert.equal(unregistered.deliver('x').delivered, false);
  assert.equal(unregistered.deliver('').reason, 'empty-digest');
});

test('a throwing inbox API is reported, never propagated', () => {
  const agents = new Map([['s1', { followup: () => { throw new Error('inbox closed'); } }]]);
  const notifier = createQueenNotifier({ ctx: fakeCtx(agents), queenSession: { sessionId: 's1' } });
  const result = notifier.deliver('x');
  assert.equal(result.delivered, false);
  assert.equal(result.reason, 'delivery-failed');
  assert.match(result.error, /inbox closed/);
});

test('an agent without any inbox method is reported', () => {
  const agents = new Map([['s1', {}]]);
  const notifier = createQueenNotifier({ ctx: fakeCtx(agents), queenSession: { sessionId: 's1' } });
  assert.deepEqual(notifier.deliver('x'), { delivered: false, reason: 'no-inbox-api' });
});

test('resolveQueenAgent tolerates a ctx without the agents service', () => {
  assert.equal(resolveQueenAgent({}, { sessionId: 's1' }), undefined);
  assert.equal(resolveQueenAgent(undefined, { sessionId: 's1' }), undefined);
  const agent = { followup() {} };
  assert.equal(resolveQueenAgent(fakeCtx(new Map([['s1', agent]])), { sessionId: 's1' }), agent);
});

test('createQueenMessage honors a custom source kind but never a blank one', () => {
  assert.deepEqual(createQueenMessage('x', 'my-plugin').source, { kind: 'my-plugin' });
  assert.deepEqual(createQueenMessage('x', '').source, { kind: QUEEN_NOTICE_SOURCE });
});
