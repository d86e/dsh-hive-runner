import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { probeBin, resolveBins } from '../lib/bins.js';
import { resolveConfig } from '../lib/config.js';
import { HiveSupervisor } from '../lib/supervisor.js';

test('probeBin resolves a configured absolute path and searches PATH once', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-bins-'));
  const bin = path.join(repo, 'hive-tasks');
  fs.writeFileSync(bin, '#!/bin/sh\n');
  fs.chmodSync(bin, 0o755);
  try {
    const absolute = probeBin(bin, { env: { PATH: '' } });
    assert.equal(absolute.path, bin);
    assert.equal(absolute.source, 'config');
    assert.equal(absolute.found, true);
    const probed = probeBin('hive-tasks', { env: { PATH: [repo, '/nonexistent'].join(path.delimiter) } });
    assert.equal(probed.path, bin);
    assert.equal(probed.source, 'probe');
    assert.equal(probed.found, true);
    const missing = probeBin('hive-tasks', { env: { PATH: '/nonexistent' } });
    assert.equal(missing.found, false);
    assert.equal(missing.source, 'fallback');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('resolveBins mutates only found paths and reports config/env/probe/fallback sources', () => {
  const config = resolveConfig({ tasksBin: '/opt/tasks', hiveBin: 'hive', defaultRoleConcurrency: 5 });
  const seen = [];
  const bins = resolveBins(config, {
    env: { PATH: '/opt' },
    probe: (command, options) => {
      seen.push(command);
      if (command === '/opt/tasks') return { configured: command, path: command, source: 'config', found: true };
      return { configured: command, path: '/opt/' + command, source: 'probe', found: true };
    },
  });
  assert.equal(config.tasksBin, '/opt/tasks');
  assert.equal(config.hiveBin, '/opt/hive');
  assert.equal(bins.tasks.source, 'config');
  assert.equal(bins.hive.source, 'config');
  assert.equal(bins.tasks.path, '/opt/tasks');
  assert.equal(bins.hive.path, '/opt/hive');
  assert.equal(seen.length, 4, 'each configured bin is probed once');
});

test('an unresolved bin keeps its configured name, marks fallback, and status exposes bins', () => {
  const config = resolveConfig({});
  const bins = resolveBins(config, { env: { PATH: '/nonexistent' }, probe: (command) => ({ configured: command, path: command, source: 'fallback', found: false }) });
  assert.equal(bins.tasks.found, false);
  assert.equal(bins.tasks.source, 'fallback');
  const supervisor = new HiveSupervisor({ repos: [], logger: false, bins: () => bins });
  assert.equal(supervisor.status().bins.tasks.path, 'hive-tasks');
  assert.equal(supervisor.status().bins.tasks.source, 'fallback');
});
