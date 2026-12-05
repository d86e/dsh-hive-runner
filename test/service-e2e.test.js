import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { HiveSupervisor } from '../lib/supervisor.js';
import { auditServices, probePort, startService } from '../lib/services.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(fn, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(50);
  }
  return false;
}

/** Real detached process runner used by the e2e worker simulation. */
function spawnRun(command, options) {
  // util-linux setsid is absent on macOS; nohup + detached shell is the
  // equivalent local fallback. The worker contract still names setsid.
  const actual = command.startsWith('setsid ') ? command.slice('setsid '.length) : command;
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', actual], {
      cwd: options.workdir,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('exit', (code) => resolve({ exitCode: code, stdout, stderr, timedOut: false }));
  });
}

function killPid(pid) {
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
}

test('service e2e: supervisor dispatches a service card, process outlives the worker, kill triggers redispatch and recovery', { timeout: 20_000 }, async () => {
  const port = await freePort();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-service-e2e-'));
  let pid = null;
  try {
    fs.mkdirSync(path.join(repo, '.hive'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'server.js'), [
      "const http = require('node:http');",
      "http.createServer((_req, res) => res.end('ok')).listen(" + String(port) + ", '127.0.0.1');",
    ].join('\n'));
    fs.writeFileSync(path.join(repo, '.hive', 'services.yaml'), [
      'services:',
      '  - name: web',
      '    command: ' + process.execPath + ' server.js',
      '    port: ' + String(port),
      '    health: http://127.0.0.1:' + String(port) + '/health',
    ].join('\n'));

    const dispatched = [];
    const supervisor = new HiveSupervisor({
      repos: [repo],
      roleConcurrency: { coder: 5, tester: 5, service: 5 },
      repoRoleConcurrency: {},
      defaultRoleConcurrency: 5,
      intervalMs: 10_000,
      idleBackoffMs: 60_000,
      now: () => Date.now(),
      logger: false,
      listReady: async () => [{ id: 'svc-web', role: 'service', title: 'Start web service', tags: ['service', 'service:web'], acceptance: 'curl -sf http://127.0.0.1:' + String(port) + '/health >/dev/null' }],
      runCard: async ({ repo: target }) => {
        await startService({ repo: target, name: 'web', run: spawnRun });
        dispatched.push('svc-web');
        return { id: 'svc-web', state: 'done' };
      },
    });
    supervisor.setQueenSession('queen-e2e', repo);
    await supervisor.tick();
    assert.deepEqual(dispatched, ['svc-web']);
    assert.equal(await waitFor(() => probePort(port)), true, 'service is listening after the worker returns');

    const record = JSON.parse(fs.readFileSync(path.join(repo, '.hive', 'services', 'web.json'), 'utf8'));
    pid = record.pid;
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.equal(record.port, port);
    assert.equal(await probePort(port), true, 'service outlives the worker session');

    killPid(pid);
    pid = null;
    assert.equal(await waitFor(async () => !(await probePort(port))), true, 'service is down after kill');

    const events = [];
    const added = [];
    const commands = {
      list: async () => [],
      add: async (_repo, options) => { added.push(options); return { id: 'svc-retry' }; },
      reopen: async () => {},
    };
    await auditServices({
      repo,
      commands,
      probe: probePort,
      state: new Set(),
      append: (_repo, event) => events.push(event),
    });
    assert.deepEqual(events.map((event) => event.kind), ['service_down']);
    assert.equal(added.length, 1);
    assert.equal(added[0].role, 'service');
    assert.match(added[0].acceptance, /^curl -sf /);

    const restarted = await startService({ repo, name: 'web', run: spawnRun });
    assert.ok(Number.isInteger(restarted.pid));
    pid = restarted.pid;
    assert.equal(await waitFor(() => probePort(port)), true, 'patrol-style redispatch recovers the service');
  } finally {
    if (pid !== null) killPid(pid);
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
