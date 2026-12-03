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

test('the supervisor and the observability route are wired in the plugin entry', () => {
  const source = read('index.js');
  assert.match(source, /export const inject = \['tools', 'shell', 'subagents'\]/);
  assert.match(source, /new HiveSupervisor\(/);
  assert.match(source, /ctx\.provide\('hiveSupervisor', supervisor\)/);
  assert.match(source, /ctx\.effect\(\(\) => \{\s*supervisor\.start\(\);/);
  assert.match(source, /ctx\.inject\(\['connection'\]/);
  assert.match(source, /hive_run_round/);
  assert.match(source, /hive_supervisor_status/);
  assert.match(source, /drainQueue\(\{/);
  assert.match(source, /listReady: runner.listReady/);
  assert.match(source, /runCard: runner.runCard/);
  const http = read('lib/http.js');
  assert.match(http, /\/api\/hive-runner/);
  assert.match(http, /methods: \['GET', 'POST'\]/);
  assert.match(http, /requestBody: 'buffered'/);
});

test('cordis.patch.yml documents the defaults for repos, interval, paused and role caps', () => {
  const patch = read('cordis.patch.yml');
  for (const key of ['repos:', 'intervalMs:', 'idleBackoffMs:', 'maxConcurrentRepos:', 'maxConsecutiveFailures:', 'paused:', 'roleConcurrency:', 'capacityRetryMs:']) {
    assert.ok(patch.includes(key), 'missing ' + key);
  }
  assert.match(patch, /repos: \[\]/);
  assert.match(patch, /intervalMs: 30000/);
  assert.match(patch, /idleBackoffMs: 120000/);
  assert.match(patch, /maxConcurrentRepos: 2/);
  assert.match(patch, /maxConsecutiveFailures: 3/);
  assert.match(patch, /paused: \[\]/);
  // Default concurrency is unlimited; no hard-coded per-role numbers.
  assert.match(patch, /roleConcurrency: null/);
  assert.match(patch, /capacityRetryMs: 2000/);
  assert.doesNotMatch(patch, /coder: 30/);
  assert.match(patch, /#/);
  assert.match(patch, /- id: hive-runner/);
  assert.match(patch, /name: dsh-hive-runner/);
});
