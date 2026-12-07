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

const ENV_KEYS = ['HIVE_AGENT', 'HIVE_INSTANCE', 'HIVE_EVENT_ACTOR', 'HIVE_TASK_ID', 'HIVE_TASK_SCOPE'];

function snapshot() {
  const values = {};
  for (const key of ENV_KEYS) values[key] = process.env[key];
  return values;
}

function restore(values) {
  for (const key of ENV_KEYS) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
}

test('worker env injects task id and JSON scope; host/queen env is restored', () => {
  const previous = snapshot();
  for (const key of ENV_KEYS) delete process.env[key];
  try {
    const release = acquireHiveAgentEnv('dsh', 'c1', 'worker:coder', 'c1', ['src/a.ts', 'proto/**']);
    assert.equal(process.env.HIVE_TASK_ID, 'c1');
    assert.deepEqual(JSON.parse(process.env.HIVE_TASK_SCOPE), ['src/a.ts', 'proto/**']);
    release();
    for (const key of ENV_KEYS) assert.equal(process.env[key], undefined, key + ' leaked to the host/queen env');
  } finally {
    restore(previous);
  }
});

test('a worker without a scope injects [] and the task id defaults to the instance', () => {
  const previous = snapshot();
  for (const key of ENV_KEYS) delete process.env[key];
  try {
    const release = acquireHiveAgentEnv('dsh', 'c2', 'worker:coder');
    assert.equal(process.env.HIVE_TASK_ID, 'c2');
    assert.deepEqual(JSON.parse(process.env.HIVE_TASK_SCOPE), []);
    release();
    assert.equal(process.env.HIVE_TASK_ID, undefined);
    assert.equal(process.env.HIVE_TASK_SCOPE, undefined);
  } finally {
    restore(previous);
  }
});
