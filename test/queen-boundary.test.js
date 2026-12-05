import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createQueenBoundaryGuard,
  QUEEN_BOUNDARY_ERROR,
  recordQueenBoundaryViolation,
  QUEEN_BOUNDARY_MESSAGE,
  QUEEN_FORBIDDEN_TOOLS,
} from '../lib/queen-boundary.js';
import { appendQueenBoundaryViolation, QUEEN_BOUNDARY_KIND, readEvents } from '../lib/events.js';
import { HiveSupervisor } from '../lib/supervisor.js';

const QUEEN = 'queen-session';

function execution(name, sessionId = QUEEN, cwd = '/repo') {
  return {
    name,
    arguments: {},
    agent: { session: { id: sessionId, header: { cwd } } },
  };
}

test('the guard vetoes every direct subagent tool call from the queen Session', () => {
  const violations = [];
  const guard = createQueenBoundaryGuard({
    queenSession: { sessionId: QUEEN },
    onViolation: (violation) => violations.push(violation),
  });
  for (const tool of QUEEN_FORBIDDEN_TOOLS) {
    const denial = guard(execution(tool));
    assert.ok(denial !== undefined, tool + ' must be denied');
    assert.match(denial.reason, /女王不改代码，请用 hive_tasks 建任务/);
    assert.match(denial.reason, new RegExp(tool));
    assert.deepEqual(denial.info, QUEEN_BOUNDARY_ERROR);
  }
  assert.equal(violations.length, QUEEN_FORBIDDEN_TOOLS.length);
  assert.deepEqual(violations.map((violation) => violation.tool), [...QUEEN_FORBIDDEN_TOOLS]);
});

test('the guard only applies to the registered queen Session and the three tools', () => {
  let calls = 0;
  const guard = createQueenBoundaryGuard({
    queenSession: { sessionId: QUEEN },
    onViolation: () => { calls += 1; },
  });

  assert.equal(guard(execution('bash')), undefined, 'ordinary tools are allowed');
  assert.equal(guard(execution('subagent', 'worker-session')), undefined, 'workers keep subagent tools');
  assert.equal(guard(execution('subagent', 'other-session')), undefined, 'other sessions are not the queen');
  assert.equal(calls, 0);

  const unregistered = createQueenBoundaryGuard({ queenSession: { sessionId: null } });
  assert.equal(unregistered(execution('subagent')), undefined, 'nothing is vetoed before registration');
});

test('a blocked attempt appends a queen_boundary_violation event to .hive/events.jsonl', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-boundary-'));
  try {
    const event = appendQueenBoundaryViolation(repo, {
      tool: 'subagent_fork',
      sessionId: QUEEN,
      at: Date.parse('2026-12-05T00:00:00.000Z'),
    });
    assert.equal(event.kind, QUEEN_BOUNDARY_KIND);
    assert.equal(event.kind, 'queen_boundary_violation');
    assert.equal(event.tool, 'subagent_fork');
    assert.equal(event.sessionId, QUEEN);
    assert.equal(event.actor, 'hive-runner');
    assert.equal(event.message, QUEEN_BOUNDARY_MESSAGE);
    assert.equal(event.ts, '2026-12-05T00:00:00.000Z');

    const events = readEvents(repo, { kind: QUEEN_BOUNDARY_KIND });
    assert.equal(events.length, 1);
    assert.equal(events[0].tool, 'subagent_fork');
    assert.equal(events[0].sessionId, QUEEN);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('supervisor status exposes the boundary violation count and last attempt', () => {
  const queenBoundary = {
    count: 2,
    last: { tool: 'subagent', sessionId: QUEEN, at: '2026-12-05T00:00:00.000Z', repo: '/repo' },
  };
  const supervisor = new HiveSupervisor({
    repos: ['/repo'],
    queenSession: { sessionId: QUEEN },
    queenBoundary,
    roleConcurrency: { coder: 5 },
    defaultRoleConcurrency: 5,
    listReady: async () => [],
    runCard: async () => ({}),
    logger: false,
    now: () => Date.parse('2026-12-05T00:00:00.000Z'),
  });
  const status = supervisor.status();
  assert.equal(status.queenBoundaryViolations, 2);
  assert.deepEqual(status.lastQueenBoundaryViolation, queenBoundary.last);
});
test('recording a veto updates the counter, the event log and the anomaly digest', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-boundary-rec-'));
  try {
    const state = { count: 0, last: null };
    const anomalies = [];
    const at = Date.parse('2026-12-05T01:00:00.000Z');
    const last = recordQueenBoundaryViolation(
      { tool: 'subagent', sessionId: QUEEN, at },
      {
        repo,
        state,
        appendEvent: appendQueenBoundaryViolation,
        recordAnomaly: (event) => anomalies.push(event),
      },
    );
    assert.equal(state.count, 1);
    assert.deepEqual(last, { tool: 'subagent', sessionId: QUEEN, at: '2026-12-05T01:00:00.000Z', repo });
    assert.equal(readEvents(repo, { kind: QUEEN_BOUNDARY_KIND }).length, 1);
    assert.equal(anomalies.length, 1);
    assert.equal(anomalies[0].kind, 'queen-boundary-violation');
    assert.match(anomalies[0].summary, /女王不改代码，请用 hive_tasks 建任务/);
    assert.equal(anomalies[0].repo, repo);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
