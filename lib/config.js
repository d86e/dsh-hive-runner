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
/** Hard per-card wall-clock limit: abort the worker and fail the card at the deadline. */
export const DEFAULT_CARD_TIMEOUT_MS = 30 * 60_000;
/** Warn when a running worker produced no new commit/output for this long. */
export const DEFAULT_HEARTBEAT_WARN_MS = 5 * 60_000;
/** How often heartbeat/liveness is checked while a worker runs. */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
/** Queen patrol period: near-real-time supervision (5s) by default. */
export const DEFAULT_PATROL_INTERVAL_MS = 5_000;
/** Backward-compatible alias for the old patrol period constant. */
export const DEFAULT_PATROL_MS = DEFAULT_PATROL_INTERVAL_MS;
/** How long anomaly events coalesce before one digest is delivered to the queen. */
export const DEFAULT_ANOMALY_DEBOUNCE_MS = 3_000;
/** Maximum number of undelivered anomaly entries kept for the queen's pending list. */
export const DEFAULT_ANOMALY_MAX = 50;
/** Grace before a done card without an arch_review event is flagged. */
export const DEFAULT_ARCH_REVIEW_GRACE_MS = 10 * 60_000;
/** Minimum gap between queue-drained progress checkpoints sent to the queen. */
export const DEFAULT_CHECKPOINT_DRAIN_MS = 10 * 60_000;
/** No-ready time before the idle progress checkpoint fires. */
export const DEFAULT_CHECKPOINT_IDLE_MS = 10 * 60_000;
/** Default role -> concurrent live-worker cap, per repository. */
export const DEFAULT_ROLE_CONCURRENCY = Object.freeze({ coder: 5, tester: 5, worker: 5 });
/** Fallback cap for roles not listed in `roleConcurrency` (also finite). */
export const DEFAULT_DEFAULT_ROLE_CONCURRENCY = 5;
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
  // Claim TTL: bounds how long a claim survives while a card waits for a worker
  // slot. It never aborts a running card (the hard cardTimeoutMs does that);
  // raise it for very large queues.
  ttl: '20m',
  // Finite, user-set default: five live workers per role per repository
  // (repo-level .hive/limits.json overrides this at runtime). Repository
  // overrides use absolute-path keys with a role-cap object, e.g.
  // { "/abs/repo": { coder: 5 } }.
  roleConcurrency: DEFAULT_ROLE_CONCURRENCY,
  // Fallback cap for roles not listed in roleConcurrency (also finite).
  defaultRoleConcurrency: DEFAULT_DEFAULT_ROLE_CONCURRENCY,
  capacityRetryMs: DEFAULT_CAPACITY_RETRY_MS,
  cardTimeoutMs: DEFAULT_CARD_TIMEOUT_MS,
  // Token budget: only this many scope-matched lessons enter a worker prompt.
  lessonPromptLimit: 3,
  // Worker reasoning effort when a task has no explicit hint.
  workerEffort: 'low',
  heartbeatWarnMs: DEFAULT_HEARTBEAT_WARN_MS,
  heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
  // Queen coordination: the supervisor patrols every patrolIntervalMs and
  // delivers ONE digest to the registered queen Session only when something
  // needs attention. Until a live queen Session exists the entries stay in the
  // pending list. `patrolMs` remains accepted as a legacy alias.
  patrolIntervalMs: DEFAULT_PATROL_INTERVAL_MS,
  notifyQueen: true,
  anomalyDebounceMs: DEFAULT_ANOMALY_DEBOUNCE_MS,
  anomalyMax: DEFAULT_ANOMALY_MAX,
  // A done card must carry an arch_review event; flag it after this grace (the
  // queen reviews finished cards at the next patrol).
  archReviewGraceMs: DEFAULT_ARCH_REVIEW_GRACE_MS,
  // Progress checkpoints (not anomalies): the queen is asked to evaluate the
  // goal when the queue drains, all cards are done, a gate advances, or no
  // ready work exists while goals remain.
  checkpointDrainMs: DEFAULT_CHECKPOINT_DRAIN_MS,
  checkpointIdleMs: DEFAULT_CHECKPOINT_IDLE_MS,
  provider: 'spawn',
  parentSession: null,
  cwd: null,
  // null = the PATH name; commands.js retries a missing PATH name through npx.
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

function roleLimit(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 999) {
    fail(label + ' must be an integer in 0..999 (0 pauses the role)');
  }
  return value;
}

function roleCapObject(value, label) {
  if (!isPlainObject(value)) fail(label + ' must be an object of role -> non-negative integer');
  const caps = {};
  for (const [role, limit] of Object.entries(value)) {
    if (!ROLE_RE.test(role)) fail(label + ' role ' + JSON.stringify(role) + ' must match ' + ROLE_RE);
    caps[role] = roleLimit(limit, label + '.' + role);
  }
  return caps;
}

/**
 * Parse `roleConcurrency`, which may mix two kinds of keys:
 *   - a role name -> global per-repository cap for that role, e.g. `coder: 2`;
 *   - an absolute repository path -> a role-cap object overriding the global
 *     caps for that repository, e.g. `"/abs/repo": { coder: 5 }`.
 * Package defaults (`{ coder: 2, tester: 2 }`) are merged with the global
 * entries; 0 pauses a role. Unlisted roles fall back to
 * `defaultRoleConcurrency`.
 * @param {unknown} value
 * @returns {{ roleConcurrency: Record<string, number>, repoRoleConcurrency: Record<string, Record<string, number>> }}
 */
function resolveRoleConfiguration(value) {
  const roleConcurrency = { ...DEFAULT_ROLE_CONCURRENCY };
  const repoRoleConcurrency = {};
  if (value === undefined || value === null) return { roleConcurrency, repoRoleConcurrency };
  if (!isPlainObject(value)) {
    fail('roleConcurrency must be an object of role -> cap and/or absolute repo path -> role caps');
  }
  for (const [key, entry] of Object.entries(value)) {
    if (path.isAbsolute(key)) {
      repoRoleConcurrency[path.normalize(key)] = roleCapObject(entry, 'roleConcurrency[' + JSON.stringify(key) + ']');
    } else if (ROLE_RE.test(key)) {
      roleConcurrency[key] = roleLimit(entry, 'roleConcurrency.' + key);
    } else {
      fail('roleConcurrency key ' + JSON.stringify(key) + ' must be a role name or an absolute repository path');
    }
  }
  return { roleConcurrency, repoRoleConcurrency };
}

/**
 * Effective per-role live-worker cap for one repository.
 * Repository override -> global role map -> `defaultRoleConcurrency`.
 * @param {object} config resolved config (or an object with the three fields)
 * @param {string} repo normalized absolute repository path
 * @param {string} role
 * @returns {number}
 */
export function roleLimitForRepo(config, repo, role) {
  const overrides = config.repoRoleConcurrency?.[repo];
  if (overrides !== undefined && Object.hasOwn(overrides, role)) return overrides[role];
  if (Object.hasOwn(config.roleConcurrency ?? {}, role)) return config.roleConcurrency[role];
  return config.defaultRoleConcurrency ?? DEFAULT_DEFAULT_ROLE_CONCURRENCY;
}

/**
 * Roles known for one repository: global role keys, repo-override keys and any
 * additional roles observed in the current ready queue.
 * @param {object} config
 * @param {string} repo
 * @param {string[]} [extra]
 * @returns {string[]}
 */
export function roleNamesForRepo(config, repo, extra = []) {
  const names = new Set([
    ...Object.keys(config.roleConcurrency ?? {}),
    ...Object.keys(config.repoRoleConcurrency?.[repo] ?? {}),
    ...extra.filter((role) => typeof role === 'string' && role !== ''),
  ]);
  return [...names];
}

/**
 * Per-role status seeded with the configured limits (`live`/`queued` at 0).
 * @param {object} config
 * @param {string} repo
 * @param {string[]} [extra]
 * @returns {Record<string, { limit: number, live: number, queued: number }>}
 */
export function initialRoleStatus(config, repo, extra = []) {
  const status = {};
  for (const role of roleNamesForRepo(config, repo, extra)) {
    status[role] = { limit: roleLimitForRepo(config, repo, role), live: 0, queued: 0 };
  }
  return status;
}

function bin(value, name, env, fallback) {
  if (value === undefined || value === null || value === '') {
    const fromEnv = process.env[env];
    return typeof fromEnv === 'string' && fromEnv.trim() !== '' ? fromEnv : fallback;
  }
  return nonEmptyString(value, name);
}

/**
 * Parse a claim TTL string ("30s", "5m", "2h", "1d") to milliseconds.
 * @param {string} ttl
 * @returns {number}
 */
export function parseTtlMs(ttl) {
  const match = /^(\d{1,4})([smhd])$/.exec(String(ttl ?? ''));
  if (match === null) return 5 * 60_000;
  return Number(match[1]) * ({ s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2]] ?? 60_000);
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
  const roleConfiguration = resolveRoleConfiguration(cfg.roleConcurrency);
  cfg.roleConcurrency = roleConfiguration.roleConcurrency;
  cfg.repoRoleConcurrency = roleConfiguration.repoRoleConcurrency;
  if (!Number.isInteger(cfg.defaultRoleConcurrency) || cfg.defaultRoleConcurrency < 0 || cfg.defaultRoleConcurrency > 999) {
    fail('defaultRoleConcurrency must be an integer in 0..999 (0 pauses unlisted roles)');
  }
  cfg.capacityRetryMs = positiveNumber(cfg.capacityRetryMs, 'capacityRetryMs');
  cfg.checkpointDrainMs = positiveNumber(cfg.checkpointDrainMs, 'checkpointDrainMs');
  cfg.checkpointIdleMs = positiveNumber(cfg.checkpointIdleMs, 'checkpointIdleMs');
  cfg.cardTimeoutMs = positiveNumber(cfg.cardTimeoutMs, 'cardTimeoutMs');
  cfg.lessonPromptLimit = positiveNumber(cfg.lessonPromptLimit, 'lessonPromptLimit');
  cfg.workerEffort = nonEmptyString(cfg.workerEffort, 'workerEffort');
  cfg.heartbeatWarnMs = positiveNumber(cfg.heartbeatWarnMs, 'heartbeatWarnMs');
  cfg.heartbeatIntervalMs = positiveNumber(cfg.heartbeatIntervalMs, 'heartbeatIntervalMs');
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
  // Accept the pre-1.0.14 `patrolMs` name as an alias for patrolIntervalMs.
  if (config.patrolIntervalMs === undefined && config.patrolMs !== undefined) cfg.patrolIntervalMs = config.patrolMs;
  cfg.patrolIntervalMs = positiveNumber(cfg.patrolIntervalMs, 'patrolIntervalMs');
  cfg.patrolMs = cfg.patrolIntervalMs;
  cfg.notifyQueen = boolean(cfg.notifyQueen, 'notifyQueen');
  cfg.anomalyDebounceMs = positiveNumber(cfg.anomalyDebounceMs, 'anomalyDebounceMs');
  cfg.anomalyMax = positiveInteger(cfg.anomalyMax, 'anomalyMax', 1000);
  cfg.archReviewGraceMs = positiveNumber(cfg.archReviewGraceMs, 'archReviewGraceMs');
  /** Where each bin value came from, before startup PATH probing. */
  const binSource = (value, envName) => (value !== undefined && value !== null && value !== ''
    ? 'config'
    : (typeof process.env[envName] === 'string' && process.env[envName].trim() !== '' ? 'env' : 'default'));
  cfg.binSources = {
    tasksBin: binSource(config.tasksBin, 'HIVE_TASKS_BIN'),
    hiveBin: binSource(config.hiveBin, 'HIVE_BIN'),
    rolesBin: binSource(config.rolesBin, 'HIVE_ROLES_BIN'),
    gitBin: binSource(config.gitBin, 'HIVE_GIT_BIN'),
  };
  cfg.tasksBin = bin(cfg.tasksBin, 'tasksBin', 'HIVE_TASKS_BIN', 'hive-tasks');
  cfg.hiveBin = bin(cfg.hiveBin, 'hiveBin', 'HIVE_BIN', 'hive');
  cfg.rolesBin = bin(cfg.rolesBin, 'rolesBin', 'HIVE_ROLES_BIN', cfg.hiveBin);
  cfg.gitBin = bin(cfg.gitBin, 'gitBin', 'HIVE_GIT_BIN', 'git');

  // Auto-discovery without explicit roots scans the parent of each configured
  // repository: the "configured root" in the common one-off deployment.
  if (cfg.autoDiscover && cfg.discoverRoots.length === 0) {
    cfg.discoverRoots = [...new Set(cfg.repos.map((repo) => path.dirname(repo)))];
  }
  return cfg;
}
