import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  auditServices,
  findService,
  loadServiceDeclarations,
  serviceAcceptance,
  serviceStartCommand,
  serviceStatus,
  startService,
} from '../lib/services.js';

function tempRepo(declarations = [
  'services:',
  '  - name: web',
  '    command: pnpm dev --host 127.0.0.1',
  '    port: 5173',
  '    health: http://127.0.0.1:5173/health',
].join('\n')) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-services-'));
  fs.mkdirSync(path.join(repo, '.hive'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hive', 'services.yaml'), declarations + '\n');
  return repo;
}

test('services.yaml is the allowlist; only declared name/command/port pairs load', () => {
  const repo = tempRepo();
  try {
    const declarations = loadServiceDeclarations(repo);
    assert.equal(declarations.length, 1);
    assert.equal(declarations[0].name, 'web');
    assert.equal(declarations[0].port, 5173);
    assert.throws(() => findService(repo, 'api'), /not declared/);
    assert.equal(findService(repo, 'web').health, 'http://127.0.0.1:5173/health');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }

  const badRepo = tempRepo([
    'services:',
    '  - name: bad',
    '    command: rm -rf src',
    '    port: 9999',
  ].join('\n'));
  try {
    assert.throws(() => loadServiceDeclarations(badRepo), /shell metacharacters|port|command/);
  } finally {
    fs.rmSync(badRepo, { recursive: true, force: true });
  }
});

test('start command uses setsid nohup log redirection and acceptance is the health check', () => {
  const declaration = { name: 'web', command: 'pnpm dev --host 127.0.0.1', port: 5173, health: 'http://127.0.0.1:5173/health' };
  const command = serviceStartCommand(declaration);
  assert.match(command, /^setsid nohup pnpm dev --host 127\.0\.0\.1/);
  assert.match(command, /\.hive\/services\/web\.log 2>&1 & echo \$!/);
  assert.equal(serviceAcceptance(declaration), 'curl -sf http://127.0.0.1:5173/health >/dev/null');
});

test('startService writes PID/port metadata and records service_started', async () => {
  const repo = tempRepo();
  try {
    const record = await startService({
      repo,
      name: 'web',
      run: async (command, options) => {
        assert.match(command, /setsid nohup/);
        assert.equal(options.workdir, repo);
        return { exitCode: 0, stdout: '4321\n', stderr: '', timedOut: false };
      },
    });
    assert.equal(record.pid, 4321);
    assert.equal(record.port, 5173);
    const stored = JSON.parse(fs.readFileSync(path.join(repo, '.hive', 'services', 'web.json'), 'utf8'));
    assert.equal(stored.pid, 4321);
    const events = fs.readFileSync(path.join(repo, '.hive', 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(events.at(-1).kind, 'service_started');
    assert.equal(events.at(-1).service, 'web');
    assert.equal(events.at(-1).actor, 'supervisor');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('auditServices creates a service card when the port is down and records service_down once', async () => {
  const repo = tempRepo();
  try {
    const events = [];
    const added = [];
    const commands = {
      list: async () => [],
      add: async (target, task, options) => { added.push({ ...task, agent: options?.agent }); return { id: 'svc-1' }; },
      reopen: async () => { throw new Error('should not reopen'); },
    };
    const state = new Set();
    let up = false;
    const first = await auditServices({
      repo,
      commands,
      probe: async () => up,
      state,
      append: (_repo, event) => events.push(event),
    });
    assert.deepEqual(first.down, ['web']);
    assert.equal(added.length, 1);
    assert.equal(added[0].role, 'service');
    assert.equal(added[0].agent, 'supervisor', 'patrol-created service cards are host actions');
    assert.ok(added[0].tags.includes('service:web'));
    assert.match(added[0].acceptance, /^curl -sf http:\/\/127\.0\.0\.1:5173/);
    assert.deepEqual(events.map((event) => event.kind), ['service_down']);
    assert.equal(events[0].actor, 'supervisor', 'service_down is a supervisor action');

    await auditServices({ repo, commands, probe: async () => false, state, append: (_repo, event) => events.push(event) });
    assert.equal(added.length, 1, 'no duplicate service card while the same outage persists');

    up = true;
    const recovered = await auditServices({ repo, commands, probe: async () => up, state, append: (_repo, event) => events.push(event) });
    assert.deepEqual(recovered.started, ['web']);
    assert.deepEqual(events.map((event) => event.kind), ['service_down', 'service_started']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('auditServices reopens an existing failed service card and reports status rows', async () => {
  const repo = tempRepo();
  try {
    const reopened = [];
    const commands = {
      list: async () => [{ id: 'svc-old', state: 'failed', tags: ['service', 'service:web'] }],
      add: async () => { throw new Error('should reopen instead of add'); },
      reopen: async (_repo, id, options) => { reopened.push({ id, options }); },
    };
    await auditServices({ repo, commands, probe: async () => false, state: new Set(), append: () => {} });
    assert.equal(reopened.length, 1);
    assert.equal(reopened[0].id, 'svc-old');
    assert.match(reopened[0].options.reason, /service down/);

    const rows = await serviceStatus(repo, { probe: async (port) => port === 5173 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, 'web');
    assert.equal(rows[0].running, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
