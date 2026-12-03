/**
 * Configuration for the resident Hive supervisor and the shared Hive commands.
 *
 * The plugin accepts plain Cordis plugin config (cordis.patch.yml -> config).
 * Everything is defaulted and validated here so `apply()` never has to branch on
 * partially-shaped input, and so the state machine can be unit-tested without
 * the DSH runtime.
 */
import path from 'node:path';

/** Default tick period: how often the supervisor looks for due repositories. */
export const DEFAULT_INTERVAL_MS = 30_000;
/** Default idle backoff: when a repository has no ready cards it is skipped this long. */
export const DEFAULT_IDLE_BACKOFF_MS = 120_000;
/** How many repositories may run a round at the same time (one round per repo). */
export const DEFAULT_MAX_CONCURRENT_REPOS = 2;
/** Consecutive round exceptions before the repository is auto-paused. */
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
/** Default capacity retry delay when DSH's subagent capacity is exhausted. */
export const DEFAULT_CAPACITY_RETRY_MS = 2_000;
/** Safe role name accepted as a `roleConcurrency` key / `hive-tasks --role` value. */
export const ROLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const DEFAULTS = Object.freeze({
  repos: [],
  autoDiscover: false,
  discoverRoots: [],
  discoverDepth: 3,
  discoverIntervalMs: 10 * 60_000,
  intervalMs: DEFAULT_INTERVAL_MS,
  idleBackoffMs: DEFAULT_IDLE_BACKOFF_MS,
  maxConcurrentRepos: DEFAULT_MAX_CONCURRENT_REPOS,
  maxConsecutiveFailures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
  paused: [],
  agent: 'dsh',
  ttl: '5m',
  // null = no per-role cap: every ready card is dispatched, one subagent each.
  roleConcurrency: null,
  capacityRetryMs: DEFAULT_CAPACITY_RETRY_MS,
  provider: 'spawn',
  parentSession: null,
  cwd: null,
  tasksBin: null,
  hiveBin: null,
  gitBin: 'git',
  cliTimeoutMs: 120_000,
  headTimeoutMs: 30_000,
  acceptanceTimeoutMs: 15 * 60_000,
  debug: false,
});

function fail(message) {
  throw new TypeError('[hive-runner] config: ' + message);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function absolutePath(value, name) {
  if (typeof value !== 'string' || value.trim() === '') fail(name + ' must be a non-empty absolute path');
  if (!path.isAbsolute(value)) fail(name + ' must be absolute, got ' + JSON.stringify(value));
  return path.normalize(value);
}

function absolutePathList(value, name) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(name + ' must be an array of absolute paths');
  return [...new Set(value.map((entry, index) => absolutePath(entry, name + '[' + index + ']')))];
}

function positiveNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) fail(name + ' must be a positive number');
  return value;
}

function positiveInteger(value, name, max) {
  if (!Number.isInteger(value) || value <= 0) fail(name + ' must be a positive integer');
  if (max !== undefined && value > max) fail(name + ' must be <= ' + max);
  return value;
}

function nonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') fail(name + ' must be a non-empty string');
  return value.trim();
}

function boolean(value, name) {
  if (typeof value !== 'boolean') fail(name + ' must be a boolean');
  return value;
}

/**
 * Validate `roleConcurrency`: an optional object of role -> per-repository
 * concurrent worker cap. `null`/`undefined` means unlimited: the number of
 * workers is the number of ready cards. When an object is given, the listed
 * roles are capped, unlisted roles stay unlimited, and 0 disables a role.
 * @param {unknown} value
 * @returns {Record<string, number> | null}
 */
function resolveRoleConcurrency(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) fail('roleConcurrency must be null or an object of role -> non-negative integer');
  const caps = {};
  for (const [role, limit] of Object.entries(value)) {
    if (!ROLE_RE.test(role)) fail('roleConcurrency role ' + JSON.stringify(role) + ' must match ' + ROLE_RE);
    if (!Number.isInteger(limit) || limit < 0 || limit > 1000) {
      fail('roleConcurrency.' + role + ' must be an integer in 0..1000 (0 disables the role)');
    }
    caps[role] = limit;
  }
  return caps;
}

/**
 * Effective concurrency cap for one role in one repository.
 * `Infinity` (the default) means unlimited; 0 means the role is disabled.
 * @param {Record<string, number> | null} roleConcurrency
 * @param {string} role
 * @returns {number}
 */
export function roleCap(roleConcurrency, role) {
  if (roleConcurrency === null || roleConcurrency === undefined) return Infinity;
  return Object.hasOwn(roleConcurrency, role) ? roleConcurrency[role] : Infinity;
}

function bin(value, name, env, fallback) {
  if (value === undefined || value === null || value === '') {
    const fromEnv = process.env[env];
    return typeof fromEnv === 'string' && fromEnv.trim() !== '' ? fromEnv : fallback;
  }
  return nonEmptyString(value, name);
}

/**
 * Normalize one repository key. Configuration requires absolute paths; HTTP and
 * tool callers may send any string, resolved against the host working directory.
 * @param {string} repo
 * @returns {string}
 */
export function normalizeRepoKey(repo) {
  if (typeof repo !== 'string' || repo.trim() === '') throw new TypeError('repo must be a non-empty string');
  return path.normalize(path.resolve(repo));
}

/**
 * Apply defaults and validate the plugin config.
 * @param {Record<string, unknown>} [config]
 * @returns {object}
 */
export function resolveConfig(config = {}) {
  if (config === undefined || config === null) config = {};
  if (!isPlainObject(config)) fail('config must be an object');

  const cfg = { ...DEFAULTS, ...config };
  cfg.debug = boolean(cfg.debug, 'debug');
  cfg.repos = absolutePathList(cfg.repos, 'repos');
  cfg.paused = absolutePathList(cfg.paused, 'paused');
  cfg.autoDiscover = boolean(cfg.autoDiscover, 'autoDiscover');
  cfg.discoverRoots = absolutePathList(cfg.discoverRoots, 'discoverRoots');
  cfg.discoverDepth = positiveInteger(cfg.discoverDepth, 'discoverDepth', 8);
  cfg.discoverIntervalMs = positiveNumber(cfg.discoverIntervalMs, 'discoverIntervalMs');
  cfg.intervalMs = positiveNumber(cfg.intervalMs, 'intervalMs');
  cfg.idleBackoffMs = positiveNumber(cfg.idleBackoffMs, 'idleBackoffMs');
  cfg.maxConcurrentRepos = positiveInteger(cfg.maxConcurrentRepos, 'maxConcurrentRepos');
  cfg.maxConsecutiveFailures = positiveInteger(cfg.maxConsecutiveFailures, 'maxConsecutiveFailures');
  cfg.roleConcurrency = resolveRoleConcurrency(cfg.roleConcurrency);
  cfg.capacityRetryMs = positiveNumber(cfg.capacityRetryMs, 'capacityRetryMs');
  cfg.cliTimeoutMs = positiveNumber(cfg.cliTimeoutMs, 'cliTimeoutMs');
  cfg.headTimeoutMs = positiveNumber(cfg.headTimeoutMs, 'headTimeoutMs');
  cfg.acceptanceTimeoutMs = positiveNumber(cfg.acceptanceTimeoutMs, 'acceptanceTimeoutMs');
  cfg.agent = nonEmptyString(cfg.agent, 'agent');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(cfg.agent)) fail('agent must be a safe identity (letters, digits, . _ -)');
  cfg.ttl = nonEmptyString(cfg.ttl, 'ttl');
  if (!/^\d{1,4}[smhd]$/.test(cfg.ttl)) fail('ttl must look like 5m, 30s, 2h or 1d');
  cfg.provider = nonEmptyString(cfg.provider, 'provider');
  if (cfg.parentSession !== null && cfg.parentSession !== undefined) cfg.parentSession = nonEmptyString(cfg.parentSession, 'parentSession');
  else cfg.parentSession = null;
  cfg.cwd = cfg.cwd === null || cfg.cwd === undefined ? process.cwd() : absolutePath(cfg.cwd, 'cwd');
  cfg.tasksBin = bin(cfg.tasksBin, 'tasksBin', 'HIVE_TASKS_BIN', 'hive-tasks');
  cfg.hiveBin = bin(cfg.hiveBin, 'hiveBin', 'HIVE_BIN', 'hive');
  cfg.gitBin = bin(cfg.gitBin, 'gitBin', 'HIVE_GIT_BIN', 'git');

  // Auto-discovery without explicit roots scans the parent of each configured
  // repository: the "configured root" in the common one-off deployment.
  if (cfg.autoDiscover && cfg.discoverRoots.length === 0) {
    cfg.discoverRoots = [...new Set(cfg.repos.map((repo) => path.dirname(repo)))];
  }
  return cfg;
}
