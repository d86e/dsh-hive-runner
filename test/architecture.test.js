import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function read(relative) {
  return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

/** Drop comments so documentation about the banned APIs is not a false positive. */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

test('the plugin never spawns processes directly (no node:child_process / execFile)', () => {
  const files = ['index.js', ...fs.readdirSync(path.join(ROOT, 'lib')).map((name) => path.join('lib', name))];
  for (const file of files) {
    if (!file.endsWith('.js')) continue;
    const source = stripComments(read(file));
    assert.equal(/from\s+['"]node:child_process['"]|require\(\s*['"]node:child_process['"]/.test(source), false, file + ' imports node:child_process');
    const call = /(?<![.\\w])(?:exec|execSync|spawn|spawnSync|execFile|execFileSync)\s*\(/;
    assert.equal(call.test(source), false, file + ' spawns a process directly (' + (source.match(call)?.[0] ?? '') + ')');
  }
});

test('the supervisor, limits store and observability route are wired in the plugin entry', () => {
  const source = read('index.js');
  assert.match(source, /export const inject = \['tools', 'shell', 'subagents'\]/);
  assert.match(source, /new HiveSupervisor\(/);
  assert.match(source, /new RepoLimits\(/);
  assert.match(source, /ctx\.provide\('hiveSupervisor', supervisor\)/);
  assert.match(source, /ctx\.effect\(\(\) => \{\s*supervisor\.start\(\);/);
  assert.match(source, /ctx\.inject\(\['connection'\]/);
  assert.match(source, /hive_run_round/);
  assert.match(source, /hive_supervisor_status/);
  // Queen → subagent calls are vetoed by the plugin-scoped DSH tool guard.
  assert.match(source, /ctx\.tools\.guard\(/);
  assert.match(source, /createQueenBoundaryGuard/);
  const supervisorSource = read('lib/supervisor.js');
  assert.match(supervisorSource, /addRepo\(repo\)/);
  assert.match(supervisorSource, /isInitializedHiveRepo/);
  const boundarySource = read('lib/queen-boundary.js');
  assert.match(boundarySource, /QUEEN_MUTATING_TOOLS/);
  assert.match(source, /drainQueue\(\{/);
  assert.match(source, /limitFor: \(repo, role\) => limits\.limitFor/);
  const http = read('lib/http.js');
  assert.match(http, /\/api\/hive-runner/);
  assert.match(http, /methods: \['GET', 'POST'\]/);
  assert.match(http, /requestBody: 'buffered'/);
  assert.match(http, /op === 'limits'/);
  assert.match(http, /op === 'queen'/);
  assert.match(http, /op === 'pending'/);
  assert.match(http, /op === 'ack'/);
  assert.match(source, /queenSession/);
});

test('the queen coordination pipeline is wired in the plugin entry', () => {
  const source = read('index.js');
  // Anomaly feed -> digest -> message injection into the registered queen Session.
  assert.match(source, /createAnomalyFeed\(/);
  assert.match(source, /createQueenNotifier\(/);
  assert.match(source, /createPatrol\(/);
  assert.match(source, /onAnomaly: \(event\) => recordAnomaly\(event\)/);
  assert.match(source, /pendingAnomalies: \(\) => anomalies\.pendingCount\(\)/);
  assert.match(source, /onQueenSession:/);
  // The queen's action surface: no claim/done, but ordering, remediation and review.
  for (const tool of [
    'hive_tasks',
    'hive_arch_review',
    'hive_events',
    'hive_lesson_add',
    'hive_ops',
    'hive_recall',
    'hive_roles',
    'hive_supervisor_control',
    'hive_anomalies',
    'hive_intervene',
  ]) {
    assert.match(source, new RegExp("name: '" + tool + "'"), 'missing tool ' + tool);
  }
  // The patched timers are owned by the plugin fiber, never a bare global.
  assert.match(source, /ctx\.effect\(\(\) => \{\s*supervisor\.start\(\);\s*patrol\.start\(\);/);
});

test('the queen can evolve the task tree and abort a live worker', () => {
  const source = read('index.js');
  for (const action of ["'edit'", "'split'", "'supersede'"]) {
    assert.match(source, new RegExp('action === ' + action), 'hive_tasks missing ' + action);
  }
  assert.match(source, /runner\.abortCard\(repo, cardId, args\.reason\)/);
  const commands = read('lib/commands.js');
  for (const verb of ['edit', 'split', 'supersede']) {
    assert.match(commands, new RegExp("case '" + verb + "'"), 'missing command builder ' + verb);
  }
  const round = read('lib/round.js');
  assert.match(round, /function abortCard\(repo, cardId, reason/);
  assert.match(round, /aborted on request: ' \+ queenAbort\.reason/);
  assert.match(source, /'pause', 'abort', 'fail'/);
});

test('cordis.patch.yml documents the finite defaults for repos, interval, paused and role limits', () => {
  const patch = read('cordis.patch.yml');
  for (const key of ['repos:', 'intervalMs:', 'idleBackoffMs:', 'maxConcurrentRepos:', 'maxConsecutiveFailures:', 'paused:', 'roleConcurrency:', 'defaultRoleConcurrency:', 'capacityRetryMs:', 'patrolIntervalMs:', 'notifyQueen:', 'anomalyDebounceMs:', 'anomalyMax:', 'rolesBin:', 'archReviewGraceMs:', 'checkpointDrainMs:', 'checkpointIdleMs:']) {
    assert.ok(patch.includes(key), 'missing ' + key);
  }
  assert.match(patch, /repos: \[\]/);
  assert.match(patch, /intervalMs: 30000/);
  assert.match(patch, /idleBackoffMs: 120000/);
  assert.match(patch, /maxConcurrentRepos: 2/);
  assert.match(patch, /maxConsecutiveFailures: 3/);
  assert.match(patch, /paused: \[\]/);
  assert.match(patch, /roleConcurrency:\n\s+coder: 5\n\s+tester: 5/);
  assert.match(patch, /defaultRoleConcurrency: 5/);
  assert.match(patch, /capacityRetryMs: 2000/);
  assert.match(patch, /patrolIntervalMs: 5000/);
  assert.match(patch, /checkpointDrainMs: 600000/);
  assert.match(patch, /checkpointIdleMs: 600000/);
  assert.match(patch, /notifyQueen: true/);
  assert.match(patch, /anomalyMax: 50/);
  assert.match(patch, /- id: hive-runner/);
  assert.match(patch, /name: dsh-hive-runner/);
});

test('user READMEs stay user-facing: protocol details live in docs/DESIGN.md', () => {
  for (const file of ['README.md', 'README.zh-CN.md']) {
    const readme = read(file);
    // Internal wiring must not leak into user documentation.
    assert.equal(readme.includes('/api/hive-runner'), false, file + ' exposes the route');
    assert.equal(readme.includes('op='), false, file + ' exposes query ops');
    assert.equal(readme.includes('curl '), false, file + ' exposes raw HTTP calls');
    assert.equal(readme.includes('backlog'), false, file + ' exposes internal status shape');
    // The user-facing story must still be present.
    assert.match(readme, /5/);
    assert.match(readme, /\.hive\/limits\.json/);
    assert.match(readme, /默认 5|default 5|five/i);
  }
  const design = read('docs/DESIGN.md');
  for (const needle of ['/api/hive-runner', 'op=status', 'op=limits', 'op=queen', 'roleLimits', 'backlog', 'ctx.tools.guard', 'queen_boundary_violation', 'QUEEN_MUTATING_TOOLS', 'addRepo']) {
    assert.ok(design.includes(needle), 'DESIGN.md missing ' + needle);
  }
});
