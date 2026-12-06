import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createQueenBoundaryGuard,
  enforceHumanOnlyLimits,
  HUMAN_ONLY_LIMITS_MESSAGE,
  QUEEN_BOUNDARY_ERROR,
  recordQueenBoundaryViolation,
  QUEEN_BOUNDARY_MESSAGE,
  QUEEN_FORBIDDEN_TOOLS,
  QUEEN_MUTATING_TOOLS,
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
    assert.match(denial.reason, /女王可以用 hive_\* 与只读工具，实现请交给 worker/);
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

  assert.equal(guard(execution('read')), undefined, 'read-only tools are allowed');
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
    assert.match(anomalies[0].summary, /女王可以用 hive_\* 与只读工具，实现请交给 worker/);
    assert.equal(anomalies[0].repo, repo);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
function queenRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-queen-repo-'));
  fs.mkdirSync(path.join(repo, '.hive', 'roles'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hive', 'roles', 'queen.md'), '# Queen\n');
  return repo;
}

function sessionExecution(name, { sessionId, cwd, events = [], origin, delegationDepth, parentSession } = {}) {
  const header = { cwd };
  if (origin !== undefined) header.origin = origin;
  if (delegationDepth !== undefined) header.delegationDepth = delegationDepth;
  if (parentSession !== undefined) header.parentSession = parentSession;
  return {
    name,
    arguments: {},
    agent: {
      session: {
        id: sessionId,
        header,
        snapshotEvents: () => events,
      },
    },
  };
}

test('an unregistered Session in an initialized repo is vetoed and auto-registered', () => {
  const repo = queenRepo();
  try {
    const queenSession = { sessionId: null };
    const detected = [];
    const violations = [];
    const guard = createQueenBoundaryGuard({
      queenSession,
      onQueenDetected: (sessionId, cwd) => {
        detected.push({ sessionId, cwd });
        queenSession.sessionId = sessionId;
      },
      onViolation: (violation) => violations.push(violation),
    });

    const denial = guard(sessionExecution('subagent', { sessionId: 'chat-session', cwd: repo }));
    assert.ok(denial !== undefined, 'unregistered initialized-repo Session is vetoed');
    assert.match(denial.reason, /女王可以用 hive_\* 与只读工具，实现请交给 worker/);
    assert.deepEqual(detected, [{ sessionId: 'chat-session', cwd: repo }]);
    assert.equal(violations.length, 1);
    assert.equal(violations[0].detectedBy, 'cwd-role');
    assert.equal(violations[0].repo, repo);

    // The production callback registers it; the next call takes the registered
    // path and registration stays idempotent.
    assert.equal(queenSession.sessionId, 'chat-session');
    assert.ok(guard(sessionExecution('subagent_fork', { sessionId: 'chat-session', cwd: repo })) !== undefined);
    assert.equal(detected.length, 1, 'registration is idempotent');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('registering a cwd-detected queen updates supervisor status for the panel', () => {
  const repo = queenRepo();
  try {
    const supervisor = new HiveSupervisor({ repos: [], logger: false });
    const guard = createQueenBoundaryGuard({
      queenSession: supervisor.queenSession,
      onQueenDetected: (sessionId, cwd) => supervisor.setQueenSession(sessionId, cwd),
    });
    assert.ok(guard(sessionExecution('subagent', { sessionId: 'detected-queen', cwd: repo })) !== undefined);
    assert.equal(supervisor.status().queenSessionId, 'detected-queen');
    assert.ok(guard(sessionExecution('subagent', { sessionId: 'detected-queen', cwd: repo })) !== undefined);
    assert.equal(supervisor.status().queenSessionId, 'detected-queen');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('/queen off suppresses both cwd detection and an existing registration', () => {
  const repo = queenRepo();
  try {
    const offEvents = [{ type: 'command/run', data: { name: 'queen', args: ' off' } }];
    const onThenOff = [
      { type: 'command/run', data: { name: 'queen', args: ' on' } },
      { type: 'command/run', data: { name: 'queen', args: ' off' } },
    ];
    const registered = createQueenBoundaryGuard({ queenSession: { sessionId: 'registered-queen' } });
    assert.ok(registered(sessionExecution('subagent', { sessionId: 'registered-queen', cwd: repo })) !== undefined);
    assert.equal(
      registered(sessionExecution('subagent', { sessionId: 'registered-queen', cwd: repo, events: offEvents })),
      undefined,
      'explicit /queen off wins over registration',
    );

    const cwdGuard = createQueenBoundaryGuard({ queenSession: { sessionId: null } });
    assert.ok(cwdGuard(sessionExecution('subagent', { sessionId: 'cwd-queen', cwd: repo, events: onThenOff })) === undefined);
    const afterOn = [
      { type: 'command/run', data: { name: 'queen', args: ' off' } },
      { type: 'command/run', data: { name: 'queen', args: ' on' } },
    ];
    assert.ok(cwdGuard(sessionExecution('subagent', { sessionId: 'cwd-queen', cwd: repo, events: afterOn })) !== undefined);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('an uninitialized repo and worker/other Sessions are allowed', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-queen-plain-'));
  try {
    const guard = createQueenBoundaryGuard({ queenSession: { sessionId: null } });
    assert.equal(guard(sessionExecution('subagent', { sessionId: 'plain-chat', cwd: repo })), undefined);
    assert.equal(guard(sessionExecution('subagent', { sessionId: 'no-cwd' })), undefined);
    assert.equal(
      guard(sessionExecution('subagent', { sessionId: 'worker', cwd: '/tmp/queen-repo', origin: 'subagent' })),
      undefined,
      'subagent-origin worker Sessions are allowed',
    );
    const workerRepo = queenRepo();
    try {
      assert.equal(
        guard(sessionExecution('subagent_fork', { sessionId: 'worker', cwd: workerRepo, origin: 'subagent' })),
        undefined,
      );
      assert.equal(
        guard(sessionExecution('subagent_fork', { sessionId: 'worker', cwd: workerRepo, delegationDepth: 1 })),
        undefined,
      );
    } finally {
      fs.rmSync(workerRepo, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
test('resolveCwd can supply the cwd when the Session header has none', () => {
  const repo = queenRepo();
  try {
    const guard = createQueenBoundaryGuard({
      queenSession: { sessionId: null },
      resolveCwd: () => repo,
    });
    assert.ok(
      guard(sessionExecution('subagent', { sessionId: 'chat-without-header-cwd' })) !== undefined,
      'working-directory fallback also recognizes the initialized repo',
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
test('the guard vetoes queen mutation tools but keeps read-only tools', () => {
  const repo = queenRepo();
  try {
    const guard = createQueenBoundaryGuard({ queenSession: { sessionId: 'queen-session' } });
    const session = (name) => sessionExecution(name, { sessionId: 'queen-session', cwd: repo });
    for (const tool of ['write', 'edit', 'bash', 'apply_patch', 'notebook_edit', 'office_render']) {
      const denial = guard(session(tool));
      assert.ok(denial !== undefined, tool + ' must be denied for the queen');
      assert.match(denial.reason, /女王可以用 hive_\* 与只读工具，实现请交给 worker/);
      assert.match(denial.reason, new RegExp(tool));
    }
    for (const tool of ['read', 'grep', 'glob', 'web_search', 'hive_tasks', 'hive_board', 'list_agents', 'run_code']) {
      assert.equal(guard(session(tool)), undefined, tool + ' must stay allowed for the queen');
    }
    assert.ok(QUEEN_MUTATING_TOOLS.includes('write'));
    assert.ok(QUEEN_MUTATING_TOOLS.includes('bash'));
    assert.equal(QUEEN_MUTATING_TOOLS.includes('run_code'), false, 'run_code is the PTC transport, not a mutation');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('worker and unrelated Sessions may use mutation tools', () => {
  const repo = queenRepo();
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-mutation-plain-'));
  try {
    const guard = createQueenBoundaryGuard({ queenSession: { sessionId: 'queen-session' } });
    for (const tool of ['write', 'edit', 'bash']) {
      assert.equal(
        guard(sessionExecution(tool, { sessionId: 'worker', cwd: repo, origin: 'subagent' })),
        undefined,
        'worker ' + tool + ' must be allowed',
      );
      assert.equal(
        guard(sessionExecution(tool, { sessionId: 'other-chat', cwd: plain })),
        undefined,
        'uninitialized other Session ' + tool + ' must be allowed',
      );
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(plain, { recursive: true, force: true });
  }
});
test('the guard exempts registered worker Sessions from every tool class', () => {
  const repo = queenRepo();
  try {
    const guard = createQueenBoundaryGuard({
      queenSession: { sessionId: 'queen-session' },
      isWorkerSession: (sessionId) => sessionId === 'worker-1',
    });
    for (const tool of ['write', 'edit', 'bash', 'apply_patch', 'subagent']) {
      assert.equal(
        guard(sessionExecution(tool, { sessionId: 'worker-1', cwd: repo })),
        undefined,
        'worker ' + tool + ' must be allowed',
      );
      assert.ok(
        guard(sessionExecution(tool, { sessionId: 'queen-session', cwd: repo })) !== undefined,
        'queen ' + tool + ' must still be denied',
      );
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a worker Session survives a restart via origin/parentSession heuristics', () => {
  const repo = queenRepo();
  try {
    const guard = createQueenBoundaryGuard({ queenSession: { sessionId: 'queen-session' } });
    for (const tool of ['write', 'bash']) {
      assert.equal(
        guard(sessionExecution(tool, { sessionId: 'old-worker-origin', cwd: repo, origin: 'subagent' })),
        undefined,
        'origin=subagent worker must be allowed after restart',
      );
      assert.equal(
        guard(sessionExecution(tool, { sessionId: 'old-worker-parent', cwd: repo, parentSession: 'queen-session' })),
        undefined,
        'parentSession=queen worker must be allowed after restart',
      );
      assert.ok(
        guard(sessionExecution(tool, { sessionId: 'ordinary-chat', cwd: repo })) !== undefined,
        'an ordinary Session is still the queen',
      );
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
test('run_code is allowed for the queen but its nested write/bash dispatches are still vetoed', () => {
  const repo = queenRepo();
  try {
    const guard = createQueenBoundaryGuard({ queenSession: { sessionId: 'queen-session' } });
    const session = (name) => sessionExecution(name, { sessionId: 'queen-session', cwd: repo });
    // The PTC transport itself is allowed, otherwise the queen has no tools.
    assert.equal(guard(session('run_code')), undefined, 'queen may call run_code');
    // A nested tools.write/tools.bash dispatch is a normal ToolExecution with the
    // same agent (ptc.ts passes exec.agent and calls the shared executor.prepare),
    // so the guard sees it and vetoes the body.
    for (const tool of ['write', 'edit', 'bash']) {
      const denial = guard(session(tool));
      assert.ok(denial !== undefined, 'nested queen ' + tool + ' must be denied');
      assert.match(denial.reason, /女王可以用 hive_\* 与只读工具，实现请交给 worker/);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('queen limits changes are mechanically denied with an audit event', () => {
  const recorded = [];
  assert.equal(HUMAN_ONLY_LIMITS_MESSAGE, '并发上限只能由人类设置');
  assert.throws(
    () => enforceHumanOnlyLimits({
      queen: true,
      repo: '/repo',
      tool: 'hive_supervisor_control',
      actor: 'queen',
      sessionId: 'sess-queen',
      roleLimits: { coder: 2 },
      record: (event) => recorded.push(event),
    }),
    (error) => {
      assert.equal(error.message, '并发上限只能由人类设置');
      assert.equal(error.code, 'HUMAN_ONLY_LIMITS');
      return true;
    },
  );
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].kind, 'limits_denied');
  assert.equal(recorded[0].tool, 'hive_supervisor_control');
  assert.equal(recorded[0].actor, 'queen');
  assert.equal(recorded[0].message, '并发上限只能由人类设置');
  assert.deepEqual(recorded[0].roleLimits, { coder: 2 });
});

test('panel limits changes are still allowed', () => {
  const recorded = [];
  const result = enforceHumanOnlyLimits({
    queen: false,
    repo: '/repo',
    tool: 'hive_supervisor_control',
    actor: 'panel',
    roleLimits: { coder: 20 },
    record: (event) => recorded.push(event),
  });
  assert.equal(result, false);
  assert.deepEqual(recorded, []);
});
