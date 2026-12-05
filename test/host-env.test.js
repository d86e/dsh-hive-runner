import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acquireHiveAgentEnv } from '../lib/host-env.js';

test('worker env injects the event actor separately from the claim identity and restores it', () => {
  const previous = {
    HIVE_AGENT: process.env.HIVE_AGENT,
    HIVE_INSTANCE: process.env.HIVE_INSTANCE,
    HIVE_EVENT_ACTOR: process.env.HIVE_EVENT_ACTOR,
  };
  delete process.env.HIVE_AGENT;
  delete process.env.HIVE_INSTANCE;
  delete process.env.HIVE_EVENT_ACTOR;
  try {
    const release = acquireHiveAgentEnv('dsh', 'c1', 'worker:coder');
    assert.equal(process.env.HIVE_AGENT, 'dsh');
    assert.equal(process.env.HIVE_INSTANCE, 'c1');
    assert.equal(process.env.HIVE_EVENT_ACTOR, 'worker:coder');
    release();
    assert.equal(process.env.HIVE_AGENT, undefined);
    assert.equal(process.env.HIVE_INSTANCE, undefined);
    assert.equal(process.env.HIVE_EVENT_ACTOR, undefined);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
