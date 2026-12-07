import { test } from 'node:test';
import assert from 'node:assert/strict';

import { selectQueenModel } from '../lib/queen-model.js';

function fakeAgent(initial = { provider: 'p', model: 'm-a', reasoningEffort: 'low' }) {
  let selected = { ...initial };
  const calls = [];
  return {
    session: { requestHeader: () => ({ config: selected }) },
    model: {
      current: () => ({ ...selected }),
      select: (selection) => { calls.push(selection); selected = { ...selection }; },
    },
    calls,
  };
}

function fakeLlm(efforts = ['low', 'high']) {
  return {
    async resolveModelInfo() {
      return { reasoning: { efforts: efforts.map((id) => ({ id })) } };
    },
  };
}

test('hive_set_model selects a supported model/effort for the current queen session', async () => {
  const agent = fakeAgent();
  const result = await selectQueenModel({
    agent,
    llm: fakeLlm(),
    provider: 'p',
    model: 'm-b',
    reasoningEffort: 'high',
  });
  assert.deepEqual(agent.calls, [{ provider: 'p', model: 'm-b', reasoningEffort: 'high' }]);
  assert.deepEqual(result.current, { provider: 'p', model: 'm-a', reasoningEffort: 'low' });
  assert.deepEqual(result.next, { provider: 'p', model: 'm-b', reasoningEffort: 'high' });
  assert.equal(result.applied, false);
});

test('an unsupported effort is rejected without changing the session', async () => {
  const agent = fakeAgent();
  await assert.rejects(
    () => selectQueenModel({ agent, llm: fakeLlm(['low']), reasoningEffort: 'high' }),
    /not supported/,
  );
  assert.deepEqual(agent.calls, []);
});

test('a non-queen caller is rejected', async () => {
  await assert.rejects(
    () => selectQueenModel({ agent: fakeAgent(), llm: fakeLlm(), isQueen: false }),
    /仅女王/,
  );
});

test('only the current session model is affected and changes are for the next step', async () => {
  const agent = fakeAgent();
  const result = await selectQueenModel({ agent, llm: fakeLlm(), reasoningEffort: 'high' });
  assert.deepEqual(result.next, { provider: 'p', model: 'm-a', reasoningEffort: 'high' });
  assert.equal(agent.session.requestHeader().config.reasoningEffort, 'high', 'durable selection read for next step');
});
