import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPlanner, plannerPrompt } from '../lib/planner.js';

test('the planner prompt carries the repo contract and the verbatim goal', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-planner-'));
  try {
    fs.mkdirSync(path.join(repo, '.hive', 'roles'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hive', 'roles', 'planner.md'), '# Planner\nRead the board first.\n');
    const prompt = plannerPrompt(repo, '把登录页做出来');
    assert.match(prompt, /Read the board first/);
    assert.match(prompt, /把登录页做出来/);
    assert.match(prompt, new RegExp(repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('one planner per repo: immediate start, busy while active, result delivered once', async () => {
  const delivered = [];
  const goals = [];
  let finish;
  const planner = createPlanner({
    startPlanner: async ({ goal }) => {
      goals.push(goal);
      return { childId: 'planner-1', result: new Promise((resolve) => { finish = resolve; }) };
    },
    deliver: (repo, body) => delivered.push({ repo, body }),
    outputOf: () => '拆成 3 个任务：建模、接口、页面。',
  });
  const first = await planner.plan({ repo: '/repo', goal: '做一个登录页', parent: {} });
  assert.deepEqual(first, { started: true });
  assert.equal(planner.isActive('/repo'), true);
  const second = await planner.plan({ repo: '/repo', goal: '再来一个', parent: {} });
  assert.deepEqual(second, { started: false, reason: 'planner-busy' });
  assert.deepEqual(goals, ['做一个登录页']);
  finish({ stopReason: 'completed' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].body, /拆成 3 个任务/);
  assert.match(delivered[0].body, /hive-planner/);
  assert.equal(planner.isActive('/repo'), false);
});

test('a planner that fails to start reports it without staying busy', async () => {
  const planner = createPlanner({ startPlanner: async () => { throw new Error('no provider'); }, deliver: () => {} });
  const result = await planner.plan({ repo: '/repo', goal: 'x', parent: {} });
  assert.equal(result.started, false);
  assert.equal(result.reason, 'planner-spawn-failed');
  assert.equal(planner.isActive('/repo'), false);
});
