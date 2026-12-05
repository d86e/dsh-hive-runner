/**
 * Declared long-running services for a repository.
 *
 * `.hive/services.yaml` is the single allowlist: only declared name/command/port
 * pairs may be started, inspected or re-dispatched. Service workers start them as
 * detached processes and persist `.hive/services/<name>.json`; the patrol probes
 * the declared port and creates/reopens a `service` card when it is down.
 *
 * @module dsh-hive-runner/services
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { appendEvent } from './events.js';

export const SERVICES_FILE = path.join('.hive', 'services.yaml');
export const SERVICES_DIR = path.join('.hive', 'services');
export const SERVICE_ROLE = 'service';
export const SERVICE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHELL_META = /[;&|<>$`\n\r]/;
const SERVICE_DENIED_COMMANDS = new Set(['rm', 'rmdir', 'mv', 'cp', 'touch', 'mkdir', 'chmod', 'chown', 'tee', 'dd', 'truncate', 'shred']);

function bad(message) {
  const error = new Error(message);
  error.code = 'service-denied';
  return error;
}

function unquote(value) {
  const trimmed = String(value ?? '').trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Parse the small services.yaml subset: a list of name/command/port objects. */
export function parseServicesYaml(text) {
  if (typeof text !== 'string' || text.trim() === '') return [];
  const declarations = [];
  let current = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*#.*$/, '');
    if (line.trim() === '') continue;
    const item = line.match(/^\s*-\s*(.*)$/);
    if (item !== null) {
      if (current !== null) declarations.push(current);
      current = {};
      const pair = item[1].match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
      if (pair !== null) current[pair[1]] = unquote(pair[2]);
      continue;
    }
    const pair = line.match(/^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
    if (pair !== null && current !== null) current[pair[1]] = unquote(pair[2]);
  }
  if (current !== null) declarations.push(current);
  return declarations;
}

function normalizeDeclaration(raw) {
  const name = typeof raw?.name === 'string' ? raw.name.trim() : '';
  if (!SERVICE_NAME_RE.test(name)) throw bad('services.yaml: invalid service name ' + JSON.stringify(name));
  const command = typeof raw?.command === 'string' ? raw.command.trim() : '';
  if (command === '') throw bad('services.yaml: service ' + name + ' needs command');
  if (SHELL_META.test(command)) throw bad('services.yaml: service ' + name + ' command contains shell metacharacters');
  const executable = command.split(/\s+/)[0];
  if (SERVICE_DENIED_COMMANDS.has(executable)) throw bad('services.yaml: service ' + name + ' command would modify source files');
  if (executable === 'git' && command.split(/\s+/)[1] !== undefined && !['status', 'log', 'diff', 'show', 'branch'].includes(command.split(/\s+/)[1])) {
    throw bad('services.yaml: service ' + name + ' git command is not read-only');
  }
  const port = Number(raw?.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad('services.yaml: service ' + name + ' needs port 1..65535');
  const health = typeof raw?.health === 'string' && raw.health.trim() !== ''
    ? raw.health.trim()
    : 'http://127.0.0.1:' + String(port);
  if (!/^https?:\/\/127\.0\.0\.1(?::\d+)?(?:\/|$)/i.test(health)) {
    throw bad('services.yaml: service ' + name + ' health must target 127.0.0.1');
  }
  return { name, command, port, health };
}

/** Load and validate declared services; an empty/missing file allows none. */
export function loadServiceDeclarations(repo, options = {}) {
  const readFileSync = options.readFileSync ?? fs.readFileSync;
  const existsSync = options.existsSync ?? fs.existsSync;
  const file = path.join(repo, SERVICES_FILE);
  try {
    if (!existsSync(file)) return [];
    const raw = parseServicesYaml(String(readFileSync(file, 'utf8')));
    const declarations = raw.map(normalizeDeclaration);
    const names = new Set();
    for (const declaration of declarations) {
      if (names.has(declaration.name)) throw bad('services.yaml: duplicate service ' + declaration.name);
      names.add(declaration.name);
    }
    return declarations;
  } catch (error) {
    if (error?.code === 'service-denied') throw error;
    throw new Error('cannot read .hive/services.yaml: ' + (error instanceof Error ? error.message : String(error)));
  }
}

/** Find one declared service; anything else is outside the allowlist. */
export function findService(repo, name) {
  const declarations = loadServiceDeclarations(repo);
  const declaration = declarations.find((entry) => entry.name === name);
  if (declaration === undefined) throw bad('service not declared in .hive/services.yaml: ' + String(name));
  return declaration;
}

/** Detached start command required for service workers. */
export function serviceStartCommand(declaration) {
  const log = path.join(SERVICES_DIR, declaration.name + '.log');
  return 'setsid nohup ' + declaration.command + ' >> ' + log + ' 2>&1 & echo $!';
}

/** Acceptance command: health check through the declared local URL. */
export function serviceAcceptance(declaration) {
  return 'curl -sf ' + declaration.health + ' >/dev/null';
}

function recordPath(repo, name) {
  return path.join(repo, SERVICES_DIR, name + '.json');
}

/** Read all service runtime records, ignoring unreadable files. */
export function readServiceRecords(repo) {
  const dir = path.join(repo, SERVICES_DIR);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const records = [];
  for (const file of names) {
    if (!file.endsWith('.json')) continue;
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      if (record !== null && typeof record === 'object' && typeof record.name === 'string') records.push(record);
    } catch {
      // A half-written record is ignored; the next start rewrites it.
    }
  }
  return records;
}

/** Probe a local TCP port; injectable for tests. */
export function probePort(port, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 1_000;
  if (typeof options.connect === 'function') return options.connect(port, timeoutMs);
  return new Promise((resolve) => {
    const socket = net.connect({ host: options.host ?? '127.0.0.1', port });
    let settled = false;
    const finish = (up) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(up);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/**
 * Start one declared service as a detached process and persist its runtime record.
 * Used by a service-role worker/test; the plugin never invents a command outside
 * the declarations.
 */
export async function startService({ repo, name, run, actor = 'supervisor', now = () => Date.now(), append = appendEvent } = {}) {
  if (typeof run !== 'function') throw new TypeError('startService: run is required');
  const declaration = findService(repo, name);
  const command = serviceStartCommand(declaration);
  // The redirect target must exist before the detached shell opens it.
  fs.mkdirSync(path.join(repo, SERVICES_DIR), { recursive: true });
  const result = await run(command, { workdir: repo });
  if (result?.timedOut === true) throw new Error('service start timed out: ' + name);
  const pid = Number.parseInt(String(result?.stdout ?? '').trim(), 10);
  const dir = path.join(repo, SERVICES_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const record = {
    name: declaration.name,
    command: declaration.command,
    port: declaration.port,
    health: declaration.health,
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    log: path.join(SERVICES_DIR, declaration.name + '.log'),
    startedAt: new Date(now()).toISOString(),
  };
  fs.writeFileSync(recordPath(repo, name), JSON.stringify(record) + '\n');
  append(repo, { ts: record.startedAt, actor, kind: 'service_started', service: name, port: declaration.port, pid: record.pid });
  return record;
}

/** Status rows for hive_ops action=services. */
export async function serviceStatus(repo, { probe = probePort } = {}) {
  const declarations = loadServiceDeclarations(repo);
  const records = readServiceRecords(repo);
  const rows = [];
  for (const declaration of declarations) {
    const record = records.find((entry) => entry.name === declaration.name) ?? null;
    const running = await probe(declaration.port);
    rows.push({ name: declaration.name, command: declaration.command, port: declaration.port, health: declaration.health, declared: true, recorded: record !== null, pid: record?.pid ?? null, running });
  }
  return rows;
}

function serviceTag(name) { return 'service:' + name; }

/** Find the latest service card for one declaration. */
async function serviceTask(commands, repo, name, options = {}) {
  if (typeof commands?.list !== 'function') return null;
  const tasks = await commands.list(repo, {}, { agent: options.agent ?? 'supervisor' });
  if (!Array.isArray(tasks)) return null;
  const matches = tasks.filter((task) => Array.isArray(task?.tags) && task.tags.includes(serviceTag(name)));
  return matches.length === 0 ? null : matches[matches.length - 1];
}

/**
 * Probe declared services, create/reopen a service card for each down service,
 * and append service_down once per outage. Healthy services with a previous
 * outage append service_started once.
 */
export async function auditServices({ repo, commands, probe = probePort, append = appendEvent, state = new Set(), agent = 'supervisor', actor = 'supervisor', now = () => Date.now(), log = () => {} } = {}) {
  const declarations = loadServiceDeclarations(repo);
  if (declarations.length === 0) return { checked: 0, down: [], started: [] };
  const down = [];
  const started = [];
  for (const declaration of declarations) {
    const key = declaration.name;
    const up = await probe(declaration.port);
    if (up) {
      if (state.has(key)) {
        state.delete(key);
        started.push(key);
        append(repo, { ts: new Date(now()).toISOString(), actor, kind: 'service_started', service: key, port: declaration.port });
      }
      continue;
    }
    down.push(key);
    if (state.has(key)) {
      // The outage was already reported; still reopen a failed service card so a
      // later patrol retries the restart instead of staying silent forever.
      try {
        const existing = await serviceTask(commands, repo, key, { agent });
        if (existing !== null && existing.state === 'failed') {
          await commands.reopen(repo, existing.id, { agent, reason: 'service still down: port ' + String(declaration.port) + ' did not answer' });
        }
      } catch (error) {
        log('warn', 'service retry failed for ' + key, error);
      }
      continue;
    }
    state.add(key);
    append(repo, { ts: new Date(now()).toISOString(), actor, kind: 'service_down', service: key, port: declaration.port });
    try {
      const existing = await serviceTask(commands, repo, key, { agent });
      if (existing !== null && existing.state === 'failed') {
        await commands.reopen(repo, existing.id, { agent, reason: 'service down: port ' + String(declaration.port) + ' did not answer' });
      } else if (existing === null || existing.state === 'done') {
        await commands.add(repo, {
          title: 'Restart service ' + key,
          role: SERVICE_ROLE,
          tags: ['service', serviceTag(key)],
          acceptance: serviceAcceptance(declaration),
          goal: 'Restart ' + key + ' from .hive/services.yaml; health check ' + declaration.health,
        }, { agent });
      }
    } catch (error) {
      log('warn', 'service redispatch failed for ' + key, error);
    }
  }
  return { checked: declarations.length, down, started };
}

export default { loadServiceDeclarations, startService, serviceStatus, auditServices };