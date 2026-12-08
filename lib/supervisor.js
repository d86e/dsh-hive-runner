/**
 * HiveSupervisor — the resident, repository-scoped scheduler.
 *
 * It is a plain state machine with injected effects (`now`, `listReady`,
 * `runCard`, `limits`, `discover`) so it can be unit-tested without DSH, while
 * the plugin wires it to `ctx.shell` (command layer), `ctx.subagents` (card
 * workers) and a timer owned by Cordis' effect scope.
 *
 * Concurrency policy (user setting, finite by default):
 *   - per role, at most `roleConcurrency[role]` card workers are **live** in one
 *     repository at the same time; the package default is
 *     `{ coder: 5, tester: 5 }` and `defaultRoleConcurrency` (default 5) caps
 *     roles not listed;
 *   - each repository can persist its own limits in `<repo>/.hive/limits.json`
 *     (`{ role: n }`), read at startup and hot-reloaded on mtime change; the
 *     config map is the initial/fallback value;
 *   - queued cards do **not** occupy a slot: a worker that finishes a card
 *     immediately picks the next queued card of the same role;
 *   - 0 pauses that role in that repository;
 *   - `maxConcurrentRepos` still caps how many repositories may drain at once;
 *   - real subagent capacity is DSH's `subagent.maxActiveSubagents`; when it is
 *     exhausted the work item stays queued and is retried, never dropped.
 *
 * One repository is always serial: at most one drain in flight.
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_DEFAULT_ROLE_CONCURRENCY,
  DEFAULT_ROLE_CONCURRENCY,
  normalizeRepoKey,
} from './config.js';
import { hasHiveRef } from './discover.js';
import { appendConcurrencyChanged, appendEvent, appendLimitsChanged } from './events.js';
import { filterDispatchable, gatePhase } from './gates.js';
import { RepoLimits, validateRoleLimits } from './limits.js';
import { peersFromClaims, readSyncConfig } from './sync.js';
import { drainQueue, isCapacityError } from './queue.js';

/**
 * Whether a path looks like an initialized Hive repository: the authoritative
 * `refs/hive/v1` git namespace, or a repository-local marker written by
 * `hive init` (`.hive/roles/queen.md` / `.hive/config.json`). This mirrors
 * what the panel and the discovery scanner treat as initialized.
 * @param {string} repo absolute path
 * @returns {boolean}
 */
export function isInitializedHiveRepo(repo) {
  if (typeof repo !== 'string' || repo === '') return false;
  if (hasHiveRef(repo)) return true;
  for (const relative of [path.join('.hive', 'roles', 'queen.md'), path.join('.hive', 'config.json')]) {
    try {
      if (fs.existsSync(path.join(repo, relative))) return true;
    } catch {
      // Try the next marker.
    }
  }
  return false;
}

/** Repository-relative pause marker written by an explicit supervisor pause. */
export const PAUSED_FILE = path.join('.hive', 'paused.json');

/** Read the persistent pause marker; malformed/missing markers mean not paused. */
function readPauseMarker(repo) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(repo, PAUSED_FILE), 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return {
      reason: typeof parsed.reason === 'string' && parsed.reason !== '' ? parsed.reason : 'paused',
      at: typeof parsed.at === 'string' ? parsed.at : null,
      by: typeof parsed.by === 'string' && parsed.by !== '' ? parsed.by : 'supervisor',
      kind: parsed.kind === 'auto' ? 'auto' : 'manual',
    };
  } catch {
    return null;
  }
}

/** Atomic pause-marker write; best effort (the in-memory pause still applies). */
function writePauseMarker(repo, marker) {
  try {
    const file = path.join(repo, PAUSED_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = file + '.' + String(process.pid) + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(marker, null, 2) + '\n');
    fs.renameSync(temporary, file);
    return true;
  } catch {
    return false;
  }
}

/** Remove the pause marker on resume; missing is fine. */
function clearPauseMarker(repo) {
  try {
    fs.rmSync(path.join(repo, PAUSED_FILE), { force: true });
    return true;
  } catch {
    return false;
  }
}
/** Per-repository lifecycle states exposed by `op=status`. */
export const STATES = Object.freeze({
  /** Waiting for the next scheduled attempt. */
  IDLE: 'idle',
  /** A drain is currently running. */
  RUNNING: 'running',
  /** Waiting longer: no ready cards, or the last drain threw. */
  BACKOFF: 'backoff',
  /** Skipped by every tick until an operator resumes it. */
  PAUSED: 'paused',
});

/** Raised when pause/resume/limits names a repository the supervisor does not track. */
export class UnknownRepoError extends Error {
  constructor(repo) {
    super('unknown repository ' + JSON.stringify(repo));
    this.name = 'UnknownRepoError';
    this.code = 'hive/unknown-repo';
  }
}

/**
 * Deferrable errors are environmental (no live parent Agent, no subagent
 * provider): they set `lastError` and back off, but do not count towards the
 * auto-pause failure budget.
 */
export function isDeferrableError(error) {
  if (error === null || typeof error !== 'object') return false;
  if (error.deferrable === true) return true;
  return typeof error.code === 'string' && error.code.startsWith('hive/no-');
}

function messageOf(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function iso(timestamp) {
  return typeof timestamp === 'number' && Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function emptyBacklog() {
  return { queued: 0, inFlight: 0, completed: 0 };
}

function copyRoles(roles) {
  const copy = {};
  for (const [role, value] of Object.entries(roles ?? {})) {
    copy[role] = { limit: value.limit, live: value.live, queued: value.queued };
  }
  return copy;
}

export class HiveSupervisor {
  /**
   * @param {object} [options]
   * @param {string[]} [options.repos] absolute repository paths
   * @param {string[]} [options.paused] repository paths paused at startup
   * @param {number} [options.intervalMs] tick period (default 30s)
   * @param {number} [options.idleBackoffMs] no-work backoff (default 120s)
   * @param {number} [options.maxConcurrentRepos] cross-repository concurrency (default 2)
   * @param {number} [options.maxConsecutiveFailures] auto-pause threshold (default 3)
   * @param {Record<string, number>} [options.roleConcurrency] global role -> live-worker cap
   * @param {Record<string, Record<string, number>>} [options.repoRoleConcurrency] config per-repo overrides
   * @param {number} [options.defaultRoleConcurrency] fallback cap for unlisted roles
   * @param {RepoLimits} [options.limits] persistent limits store (defaults to one built from the config)
   * @param {number} [options.capacityRetryMs] capacity-queue retry delay (default 2s)
   * @param {boolean} [options.autoDiscover]
   * @param {number} [options.discoverIntervalMs]
   * @param {() => number} [options.now]
   * @param {(repo: string, options: object) => Promise<object[]>} [options.listReady]
   * @param {(repo: string, options: object) => Promise<object[]>} [options.listAll] every card, for gate ordering
   * @param {(request: object) => Promise<object>} [options.runCard]
   * @param {(repo: string) => void} [options.preflight] round-start environment check (merge-on-commit hook)
   * @param {(repo: string) => object[]} [options.activeRuns] live worker descriptors for status
   * @param {{ sessionId: string | null }} [options.queenSession] legacy single/wildcard queen registration (tests/back-compat)
   * @param {(sessionId: string) => string | null} [options.resolveQueenRepo] infer a queen's repository from its Session cwd
   * @param {(repo: string, options: object) => Promise<object>} [options.recoverOrphans] first-tick orphan claim recovery
   * @param {(repo: string, options: object) => Promise<object>} [options.reconcileClaims] per-tick live-session claim reconciliation
   * @param {{ count: number, last: object | null }} [options.queenBoundary] queen boundary violation counters
   * @param {(repo: string) => Promise<string|{mode: string}>} [options.readMode] Hive mode reader (free/freeze)
   * @param {() => Promise<string[]>} [options.discover]
   * @param {(event: object) => void} [options.onAnomaly] supervision event sink (queen digest)
   * @param {(event: object) => void} [options.onGateChange] gate phase/release-readiness change sink
   * @param {(sessionId: string) => void} [options.onQueenSession] called after a queen Session registers
   * @param {() => { names?: string[], sessionId?: string | null, listedAt?: string | null, error?: string | null }} [options.queenTools] diagnostic: tools visible to the queen agent
   * @param {(repo: string, review: object) => Promise<object>} [options.archReview] host-side arch_review fallback
   * @param {(repo: string, reason: string) => object} [options.pauseWorkers] abort live workers when paused
   * @param {(repo: string, cardId: string, reason: string) => object} [options.abortWorker] abort one live worker
   * @param {(repo: string, options: object) => Promise<object[]>} [options.listClaimed] claimed cards used to resume after pause
   * @param {string} [options.claimAgent] runner claim identity used to filter claimed cards
   * @param {() => { count?: number, last?: object | null }} [options.crossRepoBlocked] queen cross-repo rejection counter
   * @param {() => object} [options.bins] resolved hive-tasks/hive/git/roles command paths and sources
   * @param {() => object|null} [options.digestStats] last supervision digest size/count telemetry
   * @param {() => number} [options.pendingAnomalies] undelivered queen anomalies reported in status
   * @param {() => number} [options.pendingCheckpoints] undelivered progress checkpoints reported in status
   * @param {Console} [options.logger]
   * @param {boolean} [options.debug]
   */
  constructor(options = {}) {
    this.intervalMs = options.intervalMs ?? 30_000;
    this.idleBackoffMs = options.idleBackoffMs ?? 120_000;
    this.maxConcurrentRepos = options.maxConcurrentRepos ?? 2;
    this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? 3;
    this.roleConfig = {
      roleConcurrency: options.roleConcurrency ?? { ...DEFAULT_ROLE_CONCURRENCY },
      repoRoleConcurrency: options.repoRoleConcurrency ?? {},
      defaultRoleConcurrency: options.defaultRoleConcurrency ?? DEFAULT_DEFAULT_ROLE_CONCURRENCY,
    };
    this.limits = options.limits ?? new RepoLimits({
      roleConcurrency: this.roleConfig.roleConcurrency,
      repoRoleConcurrency: this.roleConfig.repoRoleConcurrency,
      defaultRoleConcurrency: this.roleConfig.defaultRoleConcurrency,
    });
    this.capacityRetryMs = options.capacityRetryMs ?? 2_000;
    this.autoDiscover = options.autoDiscover === true;
    this.discoverIntervalMs = options.discoverIntervalMs ?? 10 * 60_000;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.listReady = options.listReady;
    // Every card (any state) is the input to gate ordering; without it the
    // supervisor dispatches everything (legacy behaviour, unit tests).
    this.listAll = typeof options.listAll === 'function' ? options.listAll : undefined;
    this.runCard = options.runCard;
    // One-shot batch claim for a round's ready ids; absent keeps per-card claim.
    this.claimBatch = typeof options.claimBatch === 'function' ? options.claimBatch : undefined;
    // Injected `hive sync once` effect for distributed workers; absent means a
    // HEADLESS worker cannot sync and must not claim new tasks.
    this.syncOnce = typeof options.syncOnce === 'function' ? options.syncOnce : undefined;
    this.preflight = typeof options.preflight === 'function' ? options.preflight : undefined;
    // Cross-repo watch snapshots are injected by the plugin/patrol controller.
    this.watches = typeof options.watches === 'function' ? options.watches : undefined;
    this.activeRuns = typeof options.activeRuns === 'function' ? options.activeRuns : undefined;
    // Per-repository queen registry (repo -> latest Session id). The legacy
    // single `queenSession` remains a test/back-compat wildcard only when it was
    // explicitly supplied; production registration must name the repository.
    this.queenSessions = new Map();
    this.resolveQueenRepo = typeof options.resolveQueenRepo === 'function' ? options.resolveQueenRepo : undefined;
    this.legacyQueen = options.queenSession !== undefined;
    this.allowLegacyWildcard = options.queenSession !== undefined;
    this.queenSession = options.queenSession ?? { sessionId: null };
    this.recoverOrphans = typeof options.recoverOrphans === 'function' ? options.recoverOrphans : undefined;
    this.reconcileClaims = typeof options.reconcileClaims === 'function' ? options.reconcileClaims : undefined;
    this.queenBoundary = options.queenBoundary ?? { count: 0, last: null };
    this.readMode = typeof options.readMode === 'function' ? options.readMode : undefined;
    this.onAnomaly = typeof options.onAnomaly === 'function' ? options.onAnomaly : undefined;
    this.onGateChange = typeof options.onGateChange === 'function' ? options.onGateChange : undefined;
    this.onQueenSession = typeof options.onQueenSession === 'function' ? options.onQueenSession : undefined;
    this.queenTools = typeof options.queenTools === 'function' ? options.queenTools : undefined;
    this.archReview = typeof options.archReview === 'function' ? options.archReview : undefined;
    this.pauseWorkers = typeof options.pauseWorkers === 'function' ? options.pauseWorkers : undefined;
    this.abortWorker = typeof options.abortWorker === 'function' ? options.abortWorker : undefined;
    this.listClaimed = typeof options.listClaimed === 'function' ? options.listClaimed : undefined;
    this.claimAgent = typeof options.claimAgent === 'string' && options.claimAgent !== '' ? options.claimAgent : 'dsh';
    this.crossRepoBlocked = typeof options.crossRepoBlocked === 'function' ? options.crossRepoBlocked : undefined;
    this.bins = typeof options.bins === 'function' ? options.bins : undefined;
    this.digestStats = typeof options.digestStats === 'function' ? options.digestStats : undefined;
    this.pendingAnomalies = typeof options.pendingAnomalies === 'function' ? options.pendingAnomalies : undefined;
    this.pendingCheckpoints = typeof options.pendingCheckpoints === 'function' ? options.pendingCheckpoints : undefined;
    this.discover = options.discover;
    this.logger = options.logger === undefined ? console : options.logger;
    this.debug = options.debug === true;

    /** @type {Map<string, object>} */
    this.repos = new Map();
    /** Repository paths paused by config; applied when they are first registered. */
    this.configPaused = new Set((options.paused ?? []).map((repo) => normalizeRepoKey(repo)));
    // Config/discovery repositories were validated when configured; the
    // public addRepo() adds the stricter runtime validation for panel-driven
    // registrations without changing the historical constructor contract.
    for (const repo of options.repos ?? []) this.#registerRepo(repo);

    this.started = false;
    this.timer = null;
    this.abortController = null;
    this.lastTickAt = null;
    this.nextDiscoverAt = 0;
    this.lastDiscoverError = null;
  }

  /** Whether the periodic timer is currently armed. */
  isRunning() {
    return this.started;
  }

  #seedRoles(repo) {
    const roles = {};
    for (const role of this.limits.rolesFor(repo)) {
      roles[role] = { limit: this.limits.limitFor(repo, role), live: 0, queued: 0 };
    }
    return roles;
  }

  #resetLiveCounts(entry) {
    entry.roles = this.#seedRoles(entry.repo);
    entry.backlog = emptyBacklog();
  }

  /** Remember roles present in board/ready snapshots for status discovery. */
  #rememberTaskRoles(entry, tasks) {
    if (!(entry.taskRoles instanceof Set)) entry.taskRoles = new Set();
    for (const task of Array.isArray(tasks) ? tasks : []) {
      const role = typeof task?.role === 'string' ? task.role.trim() : '';
      if (role !== '') entry.taskRoles.add(role);
    }
  }

  /**
   * Register a runtime repository (idempotent, absolute, initialized only).
   * The panel queen activation calls this when a Session opens an initialized
   * Hive repository, so a repo outside config.repos starts being supervised.
   * @param {string} repo absolute path to an initialized Hive repository
   * @returns {object} the repository status snapshot
   * @throws {TypeError} when the path is not absolute or not initialized
   */
  addRepo(repo) {
    if (typeof repo !== 'string' || repo.trim() === '') {
      throw new TypeError('addRepo: repo must be a non-empty absolute path');
    }
    if (!path.isAbsolute(repo)) {
      throw new TypeError('addRepo: repo must be an absolute path, got ' + JSON.stringify(repo));
    }
    const key = normalizeRepoKey(repo);
    const existing = this.repos.get(key);
    if (existing !== undefined) return this.#snapshot(existing);
    if (!isInitializedHiveRepo(key)) {
      throw new TypeError('addRepo: repo is not an initialized Hive repository '
        + '(missing refs/hive/v1 or .hive/roles/queen.md): ' + key);
    }
    return this.#registerRepo(key);
  }

  /**
   * Internal registration for config, discovery and validated addRepo() calls.
   * @param {string} repo normalized absolute path
   * @returns {object}
   */
  #registerRepo(repo) {
    const key = normalizeRepoKey(repo);
    const existing = this.repos.get(key);
    if (existing !== undefined) return this.#snapshot(existing);
    const entry = {
      repo: key,
      state: STATES.IDLE,
      paused: false,
      pausedBy: null,
      pausedReason: null,
      inFlight: false,
      lastRoundAt: null,
      lastError: null,
      lastCheckAt: null,
      nextAttemptAt: 0,
      consecutiveFailures: 0,
      lastCards: 0,
      lastResults: 0,
      queue: [],
      backlog: emptyBacklog(),
      roles: this.#seedRoles(key),
      // Roles actually present on the board, even if roles.yaml/config omit them.
      taskRoles: new Set(),
      wakeRequested: false,
      resumeClaimed: false,
      topUpInFlight: false,
      topUps: new Set(),
      launching: new Set(),
      dispatched: new Set(),
      running: new Map(),
      runtimeSince: {},
      abortRequested: new Set(),
      limitsError: this.limits.errorFor(key),
      environmentError: null,
      mode: null,
      frozenSkipped: 0,
      lastSkipReason: null,
      claimedButOrphaned: 0,
      readyCount: null,
      reconcileInFlight: false,
      // Distributed-node state read once at registration (null = local single node).
      sync: readSyncConfig(key),
      peers: [],
      peersAt: null,
      lastSyncAt: null,
      lastSyncError: null,
      syncBlocked: false,
      orphanRecovered: 0,
      orphanRecoveryAt: null,
    };
    if (this.configPaused.has(key)) {
      entry.paused = true;
      entry.pausedBy = 'config';
      entry.pausedReason = 'paused by config (remove it from config.paused and restart, or POST ?op=resume)';
      entry.state = STATES.PAUSED;
    }
    const pauseMarker = readPauseMarker(key);
    if (pauseMarker !== null) {
      entry.paused = true;
      entry.pausedBy = pauseMarker.kind;
      entry.pausedReason = pauseMarker.reason;
      entry.pausedAt = pauseMarker.at;
      entry.pausedActor = pauseMarker.by;
      entry.state = STATES.PAUSED;
    }
    this.repos.set(key, entry);
    if (this.debug) this.#log('info', 'registered repository', key);
    return this.#snapshot(entry);
  }

  /** @param {string} repo */
  hasRepo(repo) {
    try {
      return this.repos.has(normalizeRepoKey(repo));
    } catch {
      return false;
    }
  }

  /**
   * Persist new role limits for one repository and apply them immediately.
   * The limits file merges with the current persisted entries; the config map
   * remains the fallback for roles not written.
   * @param {string} repo
   * @param {Record<string, number>} roleLimits explicitly named roles only; defaults are never filled in
   * @param {{ actor?: string, caller?: string, source?: string, args?: object }} [meta] audit attribution
   * @returns {object} the repository status snapshot
   */
  /** Cap/runtime/effective view, with a fallback for lightweight injected stores. */
  #limitStatus(repo) {
    if (typeof this.limits?.statusFor === 'function') return this.limits.statusFor(repo);
    const base = typeof this.limits?.fileLimits === 'function' ? { ...this.limits.fileLimits(repo) } : {};
    const roles = typeof this.limits?.rolesFor === 'function' ? this.limits.rolesFor(repo) : Object.keys(base);
    const cap = {};
    const runtime = {};
    const effective = {};
    for (const role of roles) {
      cap[role] = typeof this.limits?.capFor === 'function' ? this.limits.capFor(repo, role) : (base[role] ?? 0);
      runtime[role] = typeof this.limits?.runtimeFor === 'function' ? this.limits.runtimeFor(repo, role) : cap[role];
      effective[role] = typeof this.limits?.limitFor === 'function' ? this.limits.limitFor(repo, role) : (base[role] ?? 0);
    }
    return { base, cap, runtime, effective };
  }

  setRoleLimits(repo, roleLimits, meta = {}) {
    const entry = this.#entry(repo);
    const validated = validateRoleLimits(roleLimits);
    if (Object.keys(validated).length === 0) {
      throw new TypeError('roleLimits must name at least one role explicitly; defaults are never filled in');
    }
    const at = this.now();
    const attribution = {
      actor: typeof meta.actor === 'string' && meta.actor !== '' ? meta.actor : 'supervisor',
      caller: typeof meta.caller === 'string' && meta.caller !== '' ? meta.caller : null,
      source: typeof meta.source === 'string' && meta.source !== '' ? meta.source : null,
      args: meta.args ?? null,
    };
    const beforeStatus = this.#limitStatus(entry.repo);
    const after = { ...this.limits.write(entry.repo, validated) };
    const afterStatus = this.#limitStatus(entry.repo);
    try {
      appendLimitsChanged(entry.repo, {
        before: beforeStatus.base ?? beforeStatus.cap,
        after,
        actor: attribution.actor,
        requested: validated,
        caller: attribution.caller ?? undefined,
        source: attribution.source ?? undefined,
        args: attribution.args ?? undefined,
        at,
      });
    } catch (error) {
      this.#log('warn', 'recording limits_changed failed for ' + entry.repo, messageOf(error));
    }
    entry.lastLimitsChange = {
      at: new Date(at).toISOString(),
      actor: attribution.actor,
      caller: attribution.caller,
      source: attribution.source,
      args: attribution.args,
      requested: { ...validated },
      before: beforeStatus.base ?? beforeStatus.cap,
      after,
      cap: afterStatus.cap,
      runtime: afterStatus.runtime,
      effective: afterStatus.effective,
    };
    this.limits.refresh(entry.repo);
    entry.limitsError = this.limits.errorFor(entry.repo);
    this.#refreshRoleLimits(entry);
    this.#syncRuntimeSince(entry);
    this.#log('info', 'role caps updated for ' + entry.repo);
    return this.#snapshot(entry);
  }

  /**
   * Queen runtime concurrency: memory-only values in 1..cap. The persistent cap
   * file is never modified; a smaller later cap clamps these values.
   * @param {string} repo
   * @param {Record<string, number>} roleLimits explicitly named roles only
   * @param {{ actor?: string, caller?: string, reason?: string, args?: object }} [meta]
   * @returns {object} the repository status snapshot
   */
  setRuntimeLimits(repo, roleLimits, meta = {}) {
    const entry = this.#entry(repo);
    const validated = validateRoleLimits(roleLimits);
    if (Object.keys(validated).length === 0) {
      throw new TypeError('runtime concurrency must name at least one role explicitly');
    }
    const beforeStatus = this.#limitStatus(entry.repo);
    const at = this.now();
    const attribution = {
      actor: typeof meta.actor === 'string' && meta.actor !== '' ? meta.actor : 'queen',
      caller: typeof meta.caller === 'string' && meta.caller !== '' ? meta.caller : null,
    };
    let written;
    try {
      written = this.limits.setRuntime(entry.repo, validated);
    } catch (error) {
      try {
        appendConcurrencyChanged(entry.repo, {
          before: beforeStatus,
          after: beforeStatus,
          cap: beforeStatus.cap,
          runtime: beforeStatus.runtime,
          effective: beforeStatus.effective,
          actor: attribution.actor,
          caller: attribution.caller ?? undefined,
          reason: typeof meta.reason === 'string' ? meta.reason : '',
          args: meta.args ?? null,
          ok: false,
          error: messageOf(error),
          rejected: { ...validated },
          at,
        });
      } catch (recordError) {
        this.#log('warn', 'recording rejected concurrency_changed failed for ' + entry.repo, messageOf(recordError));
      }
      throw error;
    }
    const afterStatus = this.#limitStatus(entry.repo);
    try {
      appendConcurrencyChanged(entry.repo, {
        before: beforeStatus,
        after: afterStatus,
        cap: written.cap,
        runtime: written.runtime,
        effective: written.effective,
        actor: attribution.actor,
        caller: attribution.caller ?? undefined,
        reason: typeof meta.reason === 'string' ? meta.reason : '',
        args: meta.args ?? null,
        at,
      });
    } catch (error) {
      this.#log('warn', 'recording concurrency_changed failed for ' + entry.repo, messageOf(error));
    }
    entry.lastConcurrencyChange = {
      at: new Date(at).toISOString(),
      actor: attribution.actor,
      caller: attribution.caller,
      requested: { ...validated },
      cap: written.cap,
      runtime: written.runtime,
      effective: written.effective,
    };
    this.#refreshRoleLimits(entry);
    this.#syncRuntimeSince(entry);
    this.#log('info', 'runtime concurrency updated for ' + entry.repo);
    return this.#snapshot(entry);
  }

  /** Reset runtime to caps (memory only), e.g. after a queen release. */
  resetRuntimeLimits(repo, meta = {}) {
    const entry = this.#entry(repo);
    const beforeStatus = this.#limitStatus(entry.repo);
    if (typeof this.limits.clearRuntime === 'function') this.limits.clearRuntime(entry.repo);
    const afterStatus = this.#limitStatus(entry.repo);
    const at = this.now();
    try {
      appendConcurrencyChanged(entry.repo, {
        before: beforeStatus,
        after: afterStatus,
        cap: afterStatus.cap,
        runtime: afterStatus.runtime,
        effective: afterStatus.effective,
        actor: typeof meta.actor === 'string' ? meta.actor : 'supervisor',
        caller: typeof meta.caller === 'string' ? meta.caller : undefined,
        reason: typeof meta.reason === 'string' ? meta.reason : 'runtime reset',
        args: meta.args ?? null,
        at,
      });
    } catch (error) {
      this.#log('warn', 'recording concurrency_changed failed for ' + entry.repo, messageOf(error));
    }
    this.#refreshRoleLimits(entry);
    this.#syncRuntimeSince(entry);
    return this.#snapshot(entry);
  }

  /** Rebuild the per-role status map from current cap/runtime/effective values. */
  #refreshRoleLimits(entry) {
    const names = new Set([...this.limits.rolesFor(entry.repo), ...Object.keys(entry.roles)]);
    const next = {};
    for (const role of names) {
      next[role] = {
        limit: this.limits.limitFor(entry.repo, role),
        live: entry.roles[role]?.live ?? 0,
        queued: entry.roles[role]?.queued ?? 0,
      };
    }
    entry.roles = next;
  }

  /** Read the current effective role limits for one repository. */
  roleLimits(repo) {
    const entry = this.#entry(repo);
    this.limits.refresh(entry.repo);
    return copyRoles(this.#seedRoles(entry.repo));
  }

  /**
   * Pause one repository. Auto-paused and config-paused repositories are both
   * resumed through {@link resume} (the failure budget resets).
   */
  pause(repo, reason = 'paused manually', meta = {}) {
    const entry = this.#entry(repo);
    entry.paused = true;
    entry.pausedBy = 'manual';
    entry.pausedReason = reason;
    entry.pausedAt = new Date(this.now()).toISOString();
    entry.pausedActor = typeof meta.by === 'string' && meta.by !== '' ? meta.by : 'supervisor';
    entry.state = STATES.PAUSED;
    entry.wakeRequested = false;
    writePauseMarker(entry.repo, {
      reason: entry.pausedReason,
      at: entry.pausedAt,
      by: entry.pausedActor,
      kind: 'manual',
    });
    // Pause is a stop, not just a dispatch gate: terminate the workers that are
    // already running. The runner aborts their sessions and leaves the cards
    // pending so resume does not silently rerun them as a fresh attempt.
    if (typeof this.pauseWorkers === 'function') {
      try {
        this.pauseWorkers(entry.repo, reason);
      } catch (error) {
        this.#log('warn', 'pausing live workers failed for ' + entry.repo, messageOf(error));
      }
    }
    this.#log('info', 'paused repository', entry.repo);
    return this.#snapshot(entry);
  }

  /** Resume one repository and clear its failure budget / error. */
  resume(repo) {
    const entry = this.#entry(repo);
    entry.paused = false;
    entry.pausedBy = null;
    entry.pausedReason = null;
    entry.pausedAt = null;
    entry.pausedActor = null;
    clearPauseMarker(entry.repo);
    entry.consecutiveFailures = 0;
    entry.lastError = null;
    entry.state = STATES.IDLE;
    entry.resumeClaimed = true;
    entry.nextAttemptAt = this.now();
    this.#log('info', 'resumed repository', entry.repo);
    // Resume immediately reconciles claims (dead/expired/foreign and paused
    // in-flight claims); the next tick relaunches the preserved claims.
    if (typeof this.reconcileClaims === 'function') {
      const activeCardIds = new Set(this.#workers(entry.repo).map((worker) => worker.cardId).filter(Boolean));
      void this.reconcileClaims(entry.repo, {
        activeCardIds,
        paused: false,
        resume: true,
        signal: this.abortController?.signal,
      }).catch((error) => this.#log('warn', 'claim reconciliation after resume failed: ' + messageOf(error)));
    }
    return this.#snapshot(entry);
  }

  /**
   * Register the queen Session that owns one repository. The panel passes the
   * repository (session cwd); a one-argument call is legacy/back-compat and
   * either infers the repository from the live Session or becomes a wildcard
   * only when explicitly configured by tests.
   * @param {string} sessionId live DSH Session id of the queen conversation
   * @param {string} [repo] repository this queen controls
   * @returns {object} supervisor status
   */
  setQueenSession(sessionId, repo) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new TypeError('setQueenSession: sessionId must be a non-empty string');
    }
    const id = sessionId.trim();
    let key = null;
    if (typeof repo === 'string' && repo.trim() !== '') {
      key = normalizeRepoKey(repo);
    } else if (typeof this.resolveQueenRepo === 'function') {
      try {
        const inferred = this.resolveQueenRepo(id);
        if (typeof inferred === 'string' && inferred.trim() !== '') key = normalizeRepoKey(inferred);
      } catch (error) {
        this.#log('warn', 'resolving queen repository failed', messageOf(error));
      }
    }
    if (key === null && !this.allowLegacyWildcard) {
      // A production registration must name a repo or have a live Session cwd;
      // only an explicitly configured legacy queen (tests/back-compat) may be a
      // wildcard. Never let an unresolved production queen touch every repo.
      throw new TypeError('setQueenSession: repo is required (the queen agent must be live to infer cwd)');
    }
    this.queenSession.sessionId = id;
    if (key === null) {
      this.legacyQueen = true;
      for (const entry of this.repos.values()) {
        entry.waiting = null;
        entry.nextAttemptAt = this.now();
      }
    } else {
      this.queenSessions.set(key, id);
      this.queenSession.repo = key;
      const entry = this.repos.get(key);
      if (entry !== undefined) {
        entry.waiting = null;
        entry.nextAttemptAt = this.now();
      }
    }
    this.#log('info', 'registered queen session', id, key === null ? '(legacy wildcard)' : 'for ' + key);
    // Let the plugin flush anomalies/checkpoints accumulated for this repository.
    if (this.onQueenSession !== undefined) {
      try {
        this.onQueenSession(id, key);
      } catch (error) {
        this.#log('warn', 'queen-session hook failed', messageOf(error));
      }
    }
    return this.status();
  }

  /**
   * Idempotently unregister a repository's queen (the host `/queen off` path).
   * After this the repo is unmanaged until a new registration arrives; pending
   * checkpoints/anomalies for it wait instead of going to the old Session.
   * @param {string} repo
   * @param {string} [sessionId] only clear when this is the current queen
   * @returns {object} supervisor status
   */
  clearQueenSession(repo, sessionId) {
    let key;
    try {
      key = normalizeRepoKey(repo);
    } catch {
      return this.status();
    }
    const current = this.queenSessions.get(key);
    const matches = typeof sessionId !== 'string' || sessionId === '' || current === sessionId;
    if (current !== undefined && matches) {
      this.queenSessions.delete(key);
      if (this.queenSession?.repo === key) this.queenSession.sessionId = null;
      const entry = this.repos.get(key);
      if (entry !== undefined) {
        entry.waiting = 'no-queen-session';
        entry.nextAttemptAt = this.now();
      }
      this.#log('info', 'cleared queen session for ' + key);
    } else if (this.legacyQueen && (sessionId === undefined || sessionId === this.queenSession?.sessionId)) {
      this.legacyQueen = false;
      this.queenSession.sessionId = null;
      for (const entry of this.repos.values()) entry.waiting = 'no-queen-session';
      this.#log('info', 'cleared legacy queen session');
    }
    return this.status();
  }

  /** Alias used by native transport/panel for `/queen off`. */
  queenOff(repo, sessionId) {
    return this.clearQueenSession(repo, sessionId);
  }
  /** Latest queen Session for one repository (explicit map, then legacy wildcard). */
  queenFor(repo) {
    let key;
    try {
      key = normalizeRepoKey(repo);
    } catch {
      return null;
    }
    const mapped = this.queenSessions.get(key);
    if (typeof mapped === 'string' && mapped !== '') return mapped;
    if (this.legacyQueen) {
      const legacy = this.queenSession?.sessionId;
      if (typeof legacy === 'string' && legacy !== '') return legacy;
    }
    return null;
  }

  /** Repository owned by one queen Session, or null when it cannot be inferred. */
  queenRepoForSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    for (const [repo, id] of this.queenSessions.entries()) {
      if (id === sessionId) return repo;
    }
    if (this.legacyQueen && this.queenSession?.sessionId === sessionId) {
      try {
        return typeof this.queenSession.repo === 'string' && this.queenSession.repo !== ''
          ? normalizeRepoKey(this.queenSession.repo)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  /** All mapped queens, one latest Session per repository. */
  queens() {
    return [...this.queenSessions.entries()]
      .map(([repo, sessionId]) => ({ repo, sessionId }))
      .sort((a, b) => a.repo.localeCompare(b.repo));
  }

  /**
   * Worker descriptor for a Session id, across repositories (status/agent attribution).
   * @param {string} sessionId
   * @returns {{ repo: string, cardId?: string, role?: string, sessionId?: string } | null}
   */
  workerForSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    for (const entry of this.repos.values()) {
      const workers = this.#workers(entry.repo);
      const found = workers.find((worker) => worker?.sessionId === sessionId);
      if (found !== undefined) return { repo: entry.repo, ...found };
    }
    return null;
  }
  /** Whether this Session is registered for any repository. */
  isQueenSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return false;
    if (this.legacyQueen && this.queenSession?.sessionId === sessionId) return true;
    for (const id of this.queenSessions.values()) if (id === sessionId) return true;
    return false;
  }

  /** Every registered queen Session id (map + legacy wildcard). */
  queenSessionIds() {
    const ids = new Set(this.queenSessions.values());
    if (this.legacyQueen && typeof this.queenSession?.sessionId === 'string' && this.queenSession.sessionId !== '') {
      ids.add(this.queenSession.sessionId);
    }
    return [...ids];
  }

  /**
   * Host-side fallback for the queen's arch-review tool. The normal path is the
   * registered hive_arch_review tool (inside run_code under PTC); this method
   * lets a host/panel/CLI caller record the same event when the agent tool is
   * unavailable.
   * @param {string} repo
   * @param {{ card: string, verdict: string, findings?: string[], summary?: string }} review
   * @returns {Promise<object>}
   */
  async recordArchReview(repo, review) {
    if (typeof this.archReview !== 'function') {
      throw new Error('host arch-review fallback is not configured');
    }
    return this.archReview(repo, review);
  }

  /**
   * Live worker Session ids across every registered repository. The panel uses
   * this to exempt worker conversations from the queen role/prompt and guard.
   * @returns {string[]}
   */
  workerSessionIds() {
    const ids = new Set();
    for (const entry of this.repos.values()) {
      for (const worker of this.#workers(entry.repo)) {
        if (typeof worker?.sessionId === 'string' && worker.sessionId !== '') ids.add(worker.sessionId);
      }
    }
    return [...ids];
  }

  /**
   * Whether a Session is one of the supervisor's card workers. This is the
   * authoritative registry check used by the queen tool guard and the panel;
   * guard fallbacks based on Session header lineage cover the short window
   * before a provider-reported child id reaches activeRuns.
   * @param {string} sessionId
   * @returns {boolean}
   */
  isWorkerSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return false;
    for (const entry of this.repos.values()) {
      for (const worker of this.#workers(entry.repo)) {
        if (worker?.sessionId === sessionId) return true;
      }
    }
    return false;
  }
  /**
   * Read every card of one repository and compute the gate phase that governs
   * dispatch. Falls back to an explicit phase when the board read fails; a
   * legacy configuration without `listAll` is `ungated` (no gate tags).
   * @param {string} repo
   * @param {AbortSignal} [signal]
   * @returns {Promise<object>}
   */
  async #gateFor(repo, signal) {
    const entry = this.#entry(repo);
    const previous = entry.gate ?? null;
    if (this.listAll === undefined) {
      entry.gate = { phase: 'ungated', releaseReady: false, reason: 'gate ordering is not configured' };
      return entry.gate;
    }
    try {
      const tasks = await this.listAll(repo, { signal });
      this.#rememberTaskRoles(entry, tasks);
      const gate = gatePhase(tasks);
      entry.gate = gate;
      this.#emitGateChange(repo, previous, gate);
      return gate;
    } catch (error) {
      entry.gate = {
        phase: 'unknown',
        releaseReady: false,
        reason: 'cannot read the full board: ' + messageOf(error),
      };
      this.#log('warn', 'gate phase for ' + repo + ' unavailable: ' + messageOf(error));
      return entry.gate;
    }
  }

  /** Report a gate phase / release-readiness change for the immediate checkpoint path. */
  #emitGateChange(repo, previous, gate) {
    if (typeof this.onGateChange !== 'function' || previous === null) return;
    const phaseChanged = previous.phase !== gate.phase;
    const releaseChanged = previous.releaseReady !== gate.releaseReady;
    if (!phaseChanged && !releaseChanged) return;
    try {
      this.onGateChange({ repo, previous, gate });
    } catch (error) {
      this.#log('warn', 'gate-change sink failed', messageOf(error));
    }
  }
  /**
   * Filter a ready list through the current gate phase. Manual rounds use this
   * so the queen's on-demand run obeys the same gate order as the resident one.
   * @param {string} repo
   * @param {object[]} cards ready cards from `listReady`
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<{ cards: object[], gate: object }>}
   */
  async filterDispatchable(repo, cards, options = {}) {
    const gate = await this.#gateFor(repo, options.signal);
    return { cards: filterDispatchable(cards, gate.phase), gate };
  }

  /** Arm the timer; the first tick runs immediately (asynchronously). */
  start() {
    if (this.started) return;
    this.started = true;
    this.abortController = new AbortController();
    void this.tick().catch((error) => this.#log('warn', 'tick failed', messageOf(error)));
    this.timer = setInterval(() => {
      void this.tick().catch((error) => this.#log('warn', 'tick failed', messageOf(error)));
    }, this.intervalMs);
    this.timer.unref?.();
    if (this.debug) this.#log('info', 'supervisor started', this.intervalMs + 'ms');
  }

  /** Disarm the timer and abort in-flight drains. */
  stop() {
    this.started = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.abortController?.abort();
    this.abortController = null;
    if (this.debug) this.#log('info', 'supervisor stopped');
  }

  /**
   * One scheduling pass: discover if due, then start up to
   * `maxConcurrentRepos` due repositories and await their drains.
   * Never rejects; per-repository failures become status fields.
   * @param {number} [at] epoch ms (tests may pin the clock)
   * @returns {Promise<Array<{ repo: string, state: string }>>}
   */
  /**
   * Reconcile live workers against the board every tick: a worker whose card was
   * deleted or superseded must be aborted immediately, never left as an ownerless
   * session. Emits one worker-aborted anomaly with the reason.
   * @param {object} entry
   */
  async #reconcileWorkers(entry) {
    if (typeof this.abortWorker !== 'function' || typeof this.listAll !== 'function') return;
    const active = this.#workers(entry.repo);
    const activeIds = new Set(active.map((worker) => worker.cardId).filter(Boolean));
    if (!(entry.abortRequested instanceof Set)) entry.abortRequested = new Set();
    for (const cardId of [...entry.abortRequested]) {
      if (!activeIds.has(cardId)) entry.abortRequested.delete(cardId);
    }
    const pending = active.filter((worker) => worker.cardId && !entry.abortRequested.has(worker.cardId));
    if (pending.length === 0) return;
    let tasks;
    try {
      tasks = await this.listAll(entry.repo, { signal: this.abortController?.signal });
    } catch (error) {
      this.#log('warn', 'worker reconciliation could not read the board for ' + entry.repo + ': ' + messageOf(error));
      return;
    }
    const byId = new Map();
    for (const task of Array.isArray(tasks) ? tasks : []) {
      if (task !== null && typeof task === 'object' && typeof task.id === 'string') byId.set(task.id, task);
    }
    for (const worker of pending) {
      const task = byId.get(worker.cardId);
      let reason = null;
      if (task === undefined) reason = 'task missing';
      else if (task.superseded === true) reason = 'task superseded';
      if (reason === null) continue;
      entry.abortRequested.add(worker.cardId);
      try {
        this.abortWorker(entry.repo, worker.cardId, reason);
        this.#anomaly({
          kind: 'worker-aborted',
          repo: entry.repo,
          cardId: worker.cardId,
          role: worker.role ?? null,
          detail: reason,
        });
        this.#log('warn', 'aborted worker for ' + reason + ': ' + worker.cardId + ' in ' + entry.repo);
      } catch (error) {
        entry.abortRequested.delete(worker.cardId);
        this.#log('warn', 'aborting worker for missing/superseded card failed: ' + worker.cardId, messageOf(error));
      }
    }
  }
  async tick(at = this.now()) {
    this.lastTickAt = at;
    if (this.autoDiscover && typeof this.discover === 'function' && at >= this.nextDiscoverAt) {
      await this.#refreshDiscovery(at);
    }
    for (const entry of this.repos.values()) {
      if (typeof this.reconcileClaims === 'function' && typeof this.listAll === 'function' && entry.reconcileInFlight !== true) {
        entry.reconcileInFlight = true;
        const activeCardIds = new Set([
          ...this.#workers(entry.repo).map((worker) => worker.cardId),
          ...(Array.isArray(entry.queue) ? entry.queue.map((item) => item?.card?.id) : []),
          ...(entry.launching instanceof Set ? entry.launching : []),
        ].filter(Boolean));
        // Claim reconciliation is deliberately independent of pause/unmanaged
        // state: a dead worker's claim (or an expired/lead claim) must never be
        // skipped just because the repository is paused.
        void this.reconcileClaims(entry.repo, { activeCardIds, paused: entry.paused === true, resume: entry.resumeClaimed === true, signal: this.abortController?.signal }).then((result) => {
          if (result === null || typeof result !== 'object') return;
          const recovered = Array.isArray(result.done) ? result.done.length : 0;
          const reopened = Array.isArray(result.reopened) ? result.reopened.length : 0;
          const lead = Array.isArray(result.leadReleased) ? result.leadReleased.length : 0;
          const foreign = Array.isArray(result.foreignReleased) ? result.foreignReleased.length : 0;
          if (recovered + reopened + lead + foreign > 0) {
            entry.orphanRecovered = (Number.isInteger(entry.orphanRecovered) ? entry.orphanRecovered : 0) + recovered + reopened + lead + foreign;
            entry.orphanRecoveryAt = this.now();
          }
          if (lead > 0) {
            this.#anomaly({ kind: 'lead-claim-released', repo: entry.repo, detail: String(lead) + ' lead claim(s) released' });
          }
        }).catch((error) => this.#log('warn', 'claim reconciliation failed for ' + entry.repo + ': ' + messageOf(error)))
          .finally(() => { entry.reconcileInFlight = false; });
      }
      // Distributed node mode runs before any dispatch decision. A failed worker
      // sync blocks new claims for this round but never the local heartbeat.
      const syncOk = entry.sync === null || entry.sync === undefined ? true : await this.#syncNode(entry);
      if (!syncOk) {
        entry.syncBlocked = true;
        continue;
      }
      // Run worker reconciliation without an extra await: an idle repo must not shift
      // the dispatch microtask timing (the tests and the tick contract rely on
      // the first drain starting in the same turn).
      void this.#reconcileWorkers(entry).catch((error) => {
        this.#log('warn', 'worker reconciliation failed for ' + entry.repo + ': ' + messageOf(error));
      });
      // While a drain is in flight, a periodic tick must still fill free slots
      // from the current ready list; do not wait for a separate wake event.
      if (entry.inFlight === true && entry.paused !== true) {
        void this.#topUp(entry).catch((error) => this.#log('warn', 'scheduled top-up failed for ' + entry.repo + ': ' + messageOf(error)));
      }
    }
    const due = [...this.repos.values()]
      .filter((entry) => !entry.paused && !entry.inFlight && entry.syncBlocked !== true && entry.nextAttemptAt <= at)
      .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt);

    const running = [];
    for (const entry of due) {
      if (running.length >= this.maxConcurrentRepos) break;
      running.push(this.#runEntry(entry));
    }
    const settled = await Promise.allSettled(running);
    const outcomes = [];
    for (const item of settled) {
      if (item.status === 'fulfilled') outcomes.push(item.value);
      else this.#log('warn', 'round bookkeeping failed', messageOf(item.reason));
    }
    return outcomes;
  }

  /**
   * A tool just changed the board: make this repository due immediately and
   * start a tick when it is not already draining.
   * @param {string} repo
   * @returns {boolean} whether the repository is supervised
   */
  wake(repo) {
    let key;
    try {
      key = normalizeRepoKey(repo);
    } catch {
      return false;
    }
    const entry = this.repos.get(key);
    if (entry === undefined) return false;
    entry.nextAttemptAt = this.now();
    entry.wakeRequested = true;
    if (entry.inFlight) {
      // A drain is running for another role/card batch. Do not wait for it:
      // dispatch newly-ready cards into the free per-role slots now.
      void this.#topUp(entry).catch((error) => this.#log('warn', 'wake top-up failed', messageOf(error)));
    } else {
      void this.tick().catch((error) => this.#log('warn', 'tick after wake failed', messageOf(error)));
    }
    return true;
  }
  /** Serializable supervisor + per-repository status. */
  status() {
    const queens = this.queens();
    // Single-queen compatibility view; with several queens the per-repo
    // `queens` list is authoritative and the global field is intentionally null.
    const singleQueenId = queens.length === 1
      ? queens[0].sessionId
      : (queens.length === 0 && this.legacyQueen ? (this.queenSession?.sessionId ?? null) : null);
    const anyQueen = queens.length > 0
      || (this.legacyQueen && typeof this.queenSession?.sessionId === 'string' && this.queenSession.sessionId !== '');
    const waiting = anyQueen ? null : 'no-queen-session';
    const repoSnapshots = [...this.repos.values()]
      .map((entry) => this.#snapshot(entry))
      .sort((a, b) => a.repo.localeCompare(b.repo));
    return {
      started: this.started,
      // Per-repository queens: workers are parented only to the queen registered
      // for their repository. `queenSessionId`/`waiting` remain top-level
      // back-compat hints (the last registration / no queen at all).
      queens,
      queenSessionId: singleQueenId,
      waiting,
      // Direct subagent calls from the queen are vetoed by the tool guard; the
      // counter/last attempt is observability, not a scheduling decision.
      queenBoundaryViolations: Number.isInteger(this.queenBoundary?.count) ? this.queenBoundary.count : 0,
      lastQueenBoundaryViolation: this.queenBoundary?.last ?? null,
      // Mechanical cross-repository rejections of queen hive_* calls.
      crossRepoBlocked: this.#crossRepoBlockedCount(),
      lastCrossRepoBlocked: this.crossRepoBlocked?.()?.last ?? null,
      // Actual binary paths resolved once at startup, with their source.
      bins: typeof this.bins === 'function' ? this.bins() : {},
      intervalMs: this.intervalMs,
      idleBackoffMs: this.idleBackoffMs,
      maxConcurrentRepos: this.maxConcurrentRepos,
      maxConsecutiveFailures: this.maxConsecutiveFailures,
      roleConcurrency: { ...this.roleConfig.roleConcurrency },
      repoRoleConcurrency: { ...this.roleConfig.repoRoleConcurrency },
      defaultRoleConcurrency: this.roleConfig.defaultRoleConcurrency,
      capacityRetryMs: this.capacityRetryMs,
      lastTickAt: iso(this.lastTickAt),
      lastDiscoverError: this.lastDiscoverError,
      // Undelivered anomaly digests / progress checkpoints waiting for a live
      // queen Session.
      pendingAnomalies: this.#pendingAnomalyCount(),
      lastDigest: typeof this.digestStats === 'function' ? this.digestStats() : null,
      pendingCheckpoints: this.#pendingCheckpointCount(),
      // One-shot diagnostic: which tool names the registered queen agent can see.
      ...this.#queenToolsStatus(),
      repoCount: this.repos.size,
      // Worker Session ids across all repositories: the panel exempts them from
      // queen-mode prompt injection and the guard exempts their tool calls.
      workerSessionIds: this.workerSessionIds(),
      // Aggregate of the per-repository orphan-claim counts.
      claimedButOrphaned: repoSnapshots.reduce((sum, repo) => sum + repo.claimedButOrphaned, 0),
      repos: repoSnapshots,
    };
  }

  async #refreshDiscovery(at) {
    this.nextDiscoverAt = at + this.discoverIntervalMs;
    try {
      const found = await this.discover();
      let added = 0;
      for (const repo of found ?? []) {
        const key = normalizeRepoKey(repo);
        if (!this.repos.has(key)) {
          this.#registerRepo(key);
          added += 1;
        }
      }
      this.lastDiscoverError = null;
      if (added > 0) this.#log('info', 'auto-discovered repositories', added);
    } catch (error) {
      this.lastDiscoverError = messageOf(error);
      this.#log('warn', 'auto-discovery failed', this.lastDiscoverError);
    }
  }

  /**
   * While a drain is in flight, fill newly-ready cards into free per-role
   * slots immediately. This is what makes a new role (e.g. coder) start while
   * an existing worker batch is still running; the next full tick continues to
   * see the same board.
   * @param {object} entry
   */
  async #topUp(entry) {
    if (entry.topUpInFlight || entry.paused || entry.inFlight === false || entry.syncBlocked === true) return;
    if (typeof this.listReady !== 'function' || typeof this.runCard !== 'function') return;
    const signal = this.abortController?.signal;
    if (signal?.aborted) return;
    entry.topUpInFlight = true;
    try {
      // top-up follows the exact same dispatch rules as a full tick: freeze is
      // a full stop, not a fix-only exception.
      if (typeof this.readMode === 'function') {
        const read = await this.readMode(entry.repo);
        const mode = typeof read === 'string' ? read : read?.mode ?? 'free';
        entry.mode = mode;
        if (mode === 'freeze') return;
      }
      const cards = await this.listReady(entry.repo, { signal });
      this.#rememberTaskRoles(entry, cards);
      entry.readyCount = Array.isArray(cards) ? cards.length : 0;
      const gate = await this.#gateFor(entry.repo, signal);
      const dispatchable = filterDispatchable(cards, gate.phase);
      const active = this.#workers(entry.repo);
      const activeIds = new Set(active.map((worker) => worker.cardId).filter(Boolean));
      const queuedIds = new Set(entry.queue.map((item) => item?.card?.id).filter(Boolean));
      const liveByRole = new Map();
      for (const worker of active) {
        const role = typeof worker.role === 'string' && worker.role !== '' ? worker.role : 'worker';
        liveByRole.set(role, (liveByRole.get(role) ?? 0) + 1);
      }
      const launched = new Set();
      for (const card of Array.isArray(dispatchable) ? dispatchable : []) {
        const id = typeof card?.id === 'string' ? card.id : null;
        if (id === null || activeIds.has(id) || queuedIds.has(id) || launched.has(id) || entry.dispatched?.has(id)) continue;
        const role = typeof card.role === 'string' && card.role !== '' ? card.role : 'worker';
        const live = liveByRole.get(role) ?? 0;
        if (!(this.limits.limitFor(entry.repo, role) > live)) continue;
        liveByRole.set(role, live + 1);
        launched.add(id);
        entry.dispatched?.add(id);
        entry.launching.add(id);
        entry.taskRoles.add(role);
        const markDone = this.#markRunning(entry, card);
        const running = Promise.resolve()
          .then(() => this.runCard({ repo: entry.repo, card, claimed: false, signal }))
          .catch((error) => {
            if (isDeferrableError(error) || error?.capacity === true || isCapacityError(error)) {
              // A capacity rejection did not take the task: let the next top-up
              // retry the same id instead of treating it as dispatched.
              entry.dispatched?.delete(id);
              entry.nextAttemptAt = this.now() + this.capacityRetryMs;
            }
            this.#log('warn', 'top-up card ' + id + ' failed: ' + messageOf(error));
          })
          .finally(() => {
            markDone();
            entry.launching.delete(id);
            entry.topUps.delete(running);
            if (entry.inFlight) {
              void this.#topUp(entry).catch((wakeError) => this.#log('warn', 'top-up refill failed', messageOf(wakeError)));
            } else {
              this.wake(entry.repo);
            }
          });
        entry.topUps.add(running);
      }
    } catch (error) {
      this.#log('warn', 'top-up failed for ' + entry.repo + ': ' + messageOf(error));
    } finally {
      entry.topUpInFlight = false;
    }
  }
  /** Fetch claimed tasks and derive peers from unexpired leases. */
  async #refreshPeers(entry) {
    if (entry.sync === null || entry.sync === undefined) return;
    if (typeof this.listClaimed !== 'function') {
      entry.peers = [];
      return;
    }
    try {
      const claimed = await this.listClaimed(entry.repo, { signal: this.abortController?.signal });
      entry.peers = peersFromClaims(claimed, { selfName: entry.sync.name, at: this.now() });
      entry.peersAt = new Date(this.now()).toISOString();
    } catch (error) {
      this.#log('warn', 'reading node leases failed for ' + entry.repo + ': ' + messageOf(error));
    }
  }

  /**
   * One distributed-node step. Worker: run \`hive sync once\` before dispatch;
   * a failure blocks new claims for this round. Peers always come from leases.
   * @returns {Promise<boolean>} whether dispatch may proceed
   */
  async #syncNode(entry) {
    if (entry.sync === null || entry.sync === undefined) return true;
    await this.#refreshPeers(entry);
    if (entry.sync.role === 'hub') return true;
    if (typeof this.syncOnce !== 'function') {
      entry.syncBlocked = true;
      entry.lastSyncError = 'hive sync once is not configured';
      return false;
    }
    try {
      await this.syncOnce(entry.repo, { signal: this.abortController?.signal });
      entry.lastSyncAt = new Date(this.now()).toISOString();
      entry.lastSyncError = null;
      entry.syncBlocked = false;
      return true;
    } catch (error) {
      entry.syncBlocked = true;
      entry.lastSyncError = messageOf(error);
      entry.state = entry.paused ? STATES.PAUSED : STATES.BACKOFF;
      entry.nextAttemptAt = this.now() + this.intervalMs;
      this.#anomaly({ kind: 'sync-failed', repo: entry.repo, detail: entry.lastSyncError });
      try {
        appendEvent(entry.repo, {
          ts: new Date(this.now()).toISOString(),
          actor: 'supervisor',
          kind: 'sync_failed',
          detail: entry.lastSyncError,
          remote: entry.sync.remote ?? null,
        });
      } catch {
        // Audit failure must not mask the blocked dispatch.
      }
      this.#log('warn', 'hive sync once failed for ' + entry.repo + ': ' + entry.lastSyncError);
      return false;
    }
  }

  /** Public node view for status (null for a local single-node repository). */
  #nodeStatus(entry) {
    if (entry.sync === null || entry.sync === undefined) return null;
    return {
      name: entry.sync.name,
      role: entry.sync.role,
      remote: entry.sync.remote,
      online: true,
      lastSyncAt: entry.lastSyncAt ?? null,
      lastSyncError: entry.lastSyncError ?? null,
      peers: Array.isArray(entry.peers) ? entry.peers : [],
    };
  }

  /** Claim all unclaimed queued cards in one CAS call; partial failures stay queued. */
  async #claimQueued(entry, signal) {
    if (typeof this.claimBatch !== 'function') return;
    const pending = entry.queue.filter((item) => item?.claimed !== true && typeof item?.card?.id === 'string');
    if (pending.length === 0) return;
    let claimed;
    try {
      claimed = await this.claimBatch(entry.repo, pending.map((item) => item.card), {
        signal,
        agent: this.claimAgent,
        ttl: this.claimTtl,
      });
    } catch (error) {
      // Fall back to the per-card claim path; never fail the round on a batch.
      this.#log('warn', 'batch claim failed for ' + entry.repo + ': ' + messageOf(error));
      return;
    }
    if (!(claimed instanceof Set)) return;
    const kept = [];
    for (const item of entry.queue) {
      if (item?.claimed === true) {
        kept.push(item);
        continue;
      }
      const id = item?.card?.id;
      if (typeof id === 'string' && claimed.has(id)) {
        kept.push({ ...item, claimed: true });
      } else if (typeof id === 'string') {
        // Partial success: this id was not claimed and must not be dispatched.
        this.#log('info', 'batch claim skipped task ' + id + ' in ' + entry.repo);
      }
    }
    entry.queue = kept;
    entry.lastBatchClaim = { at: new Date(this.now()).toISOString(), requested: pending.length, claimed: claimed.size };
  }

  async #runEntry(entry) {
    entry.inFlight = true;
    entry.state = STATES.RUNNING;
    const signal = this.abortController?.signal;
    let backgroundDrain = false;
    try {
      if (entry.paused) return { repo: entry.repo, state: entry.state };
      if (entry.syncBlocked === true) return { repo: entry.repo, state: entry.state, error: entry.lastSyncError };

      // Legacy host fallback: when the runner does not expose reconcileClaims,
      // recover claims on every tick. Claims of other agents are left to the
      // claim reconciler; this path only exists for older injected hosts/tests.
      if (typeof this.recoverOrphans === 'function' && typeof this.reconcileClaims !== 'function' && entry.resumeClaimed !== true) {
        try {
          const activeCardIds = new Set(this.#workers(entry.repo).map((worker) => worker.cardId));
          const recovered = await this.recoverOrphans(entry.repo, { signal, activeCardIds });
          entry.orphanRecoveryAt = this.now();
          entry.claimedButOrphaned = Array.isArray(recovered?.orphans)
            ? recovered.orphans.length
            : Number.isInteger(recovered?.orphans) ? recovered.orphans : 0;
          entry.orphanRecovered = Array.isArray(recovered?.recovered) ? recovered.recovered.length : entry.claimedButOrphaned;
          if (entry.claimedButOrphaned > 0) {
            this.#log('info', 'recovered orphaned claims in ' + entry.repo + ':', entry.orphanRecovered + '/' + entry.claimedButOrphaned);
          }
          const failed = Array.isArray(recovered?.failed) ? recovered.failed : [];
          if (failed.length > 0) {
            entry.lastError = 'orphan claim recovery failed for ' + failed.map((item) => item?.id).join(', ');
            this.#log('warn', 'orphan claim recovery left claims behind', entry.lastError);
          }
        } catch (error) {
          // Retry on the next tick; an unreadable/reopen-failing board must not
          // be treated as a normal empty round or consume the failure budget.
          entry.lastError = 'orphan claim recovery failed: ' + messageOf(error);
          entry.environmentError = isDeferrableError(error) ? messageOf(error) : null;
          entry.state = STATES.BACKOFF;
          entry.lastCheckAt = this.now();
          entry.nextAttemptAt = this.now() + this.intervalMs;
          return { repo: entry.repo, state: entry.state, error: entry.lastError };
        }
      }

      // Per-repository parent: only the queen registered for this repo may own
      // its workers. A repo without one is unmanaged and never dispatches.
      const repoQueen = this.queenFor(entry.repo);
      if (repoQueen === null) {
        entry.state = STATES.IDLE;
        entry.lastError = null;
        entry.lastCheckAt = this.now();
        entry.nextAttemptAt = this.now() + this.intervalMs;
        return { repo: entry.repo, state: entry.state, waiting: 'no-queen-session', unmanaged: true };
      }
      if (typeof this.listReady !== 'function') throw new Error('supervisor has no listReady implementation');
      if (typeof this.runCard !== 'function') throw new Error('supervisor has no runCard implementation');

      // Round-start environment check (merge-on-commit pre-commit hook). A
      // missing hook is a deferrable environment error, never a card failure.
      if (typeof this.preflight === 'function') this.preflight(entry.repo);

      // Hot-reload <repo>/.hive/limits.json at the start of every drain.
      this.limits.refresh(entry.repo);
      entry.limitsError = this.limits.errorFor(entry.repo);

      // Read the Hive mode first. freeze is a full stop: no card of any tag is
      // dispatched, matching the pause/top-up rule (no fix exception).
      if (typeof this.readMode === 'function') {
        const read = await this.readMode(entry.repo);
        entry.mode = typeof read === 'string' ? read : read?.mode ?? 'free';
      } else {
        entry.mode = 'free';
      }
      const frozen = entry.mode === 'freeze';
      let frozenSkipped = 0;
      if (frozen) {
        entry.queue = [];
      }

      const cards = await this.listReady(entry.repo, { signal });
      this.#rememberTaskRoles(entry, cards);
      entry.readyCount = Array.isArray(cards) ? cards.length : 0;
      entry.lastCheckAt = this.now();
      if (entry.paused) return { repo: entry.repo, state: entry.state };
      if (entry.syncBlocked === true) return { repo: entry.repo, state: entry.state, error: entry.lastSyncError };
      // Gate ordering: base work first, then gate:group, then gate:overall.
      // A phase that is not all-green blocks the next gate; gate cards left in
      // the ready list are simply not dispatched (they stay on the board).
      const gate = await this.#gateFor(entry.repo, signal);
      const dispatchable = filterDispatchable(cards, gate.phase);
      const queuedIds = new Set(entry.queue.map((item) => item?.card?.id));
      if (frozen) {
        frozenSkipped = Array.isArray(dispatchable) ? dispatchable.length : 0;
      } else {
        for (const card of Array.isArray(dispatchable) ? dispatchable : []) {
          if (typeof card?.id !== 'string' || queuedIds.has(card.id)) continue;
          entry.queue.push({ role: card.role, card, claimed: false });
          if (typeof card.role === 'string' && card.role !== '') entry.taskRoles.add(card.role);
          queuedIds.add(card.id);
        }
      }
      // Resume after a pause: cards that stayed claimed must be re-launched
      // without re-claiming; they continue from the interruption point.
      if (entry.resumeClaimed === true && typeof this.listClaimed === 'function') {
        entry.resumeClaimed = false;
        try {
          const claimedCards = await this.listClaimed(entry.repo, { signal });
          const activeIds = new Set(this.#workers(entry.repo).map((worker) => worker.cardId).filter(Boolean));
          for (const card of Array.isArray(claimedCards) ? claimedCards : []) {
            if (card === null || typeof card !== 'object' || typeof card.id !== 'string') continue;
            if (card.owner !== this.claimAgent || activeIds.has(card.id) || queuedIds.has(card.id)) continue;
            entry.queue.push({ role: card.role, card, claimed: true, resumed: true });
            if (typeof card.role === 'string' && card.role !== '') entry.taskRoles.add(card.role);
            queuedIds.add(card.id);
          }
        } catch (error) {
          entry.resumeClaimed = true;
          this.#log('warn', 'resuming claimed cards failed for ' + entry.repo + ': ' + messageOf(error));
        }
      }
      if (typeof this.claimBatch === 'function') await this.#claimQueued(entry, signal);
      entry.frozenSkipped = frozenSkipped;
      entry.lastSkipReason = frozen && frozenSkipped > 0
        ? 'mode=freeze: paused dispatch; skipped ' + frozenSkipped + ' card(s)'
        : null;
      if (entry.queue.length === 0) {
        entry.state = STATES.BACKOFF;
        entry.lastError = null;
        this.#resetLiveCounts(entry);
        entry.nextAttemptAt = entry.wakeRequested ? this.now() : this.now() + this.idleBackoffMs;
        entry.wakeRequested = false;
        return { repo: entry.repo, state: entry.state, cards: 0 };
      }

      const queueRoles = entry.queue.map((item) => item.role);
      const roleNames = this.limits.rolesFor(entry.repo, queueRoles);
      const BACKGROUND = Symbol('background-drain');
      const drainPromise = (async () => {
        const outcome = await drainQueue({
          queue: entry.queue,
          roleNames,
          limitFor: (role) => this.limits.limitFor(entry.repo, role),
          capacityRetryMs: this.capacityRetryMs,
          signal,
          sleep: (ms) => this.#sleep(ms, signal),
          runCard: (item) => {
            const done = this.#markRunning(entry, item.card);
            return Promise.resolve(this.runCard({
              repo: entry.repo,
              card: item.card,
              claimed: item.claimed === true,
              resumed: item.resumed === true,
              signal,
            })).finally(done);
          },
          onState: (state) => {
            entry.roles = copyRoles(state.roles);
            entry.backlog = { queued: state.queued, inFlight: state.live, completed: state.completed };
          },
        });

        entry.queue = outcome.queue;
        entry.roles = copyRoles(outcome.state.roles);
        entry.backlog = {
          queued: outcome.state.queued,
          inFlight: outcome.state.live,
          completed: outcome.state.completed,
        };
        if (signal?.aborted) return { repo: entry.repo, state: entry.state, aborted: true };
        if (outcome.error !== undefined) throw outcome.error;

        entry.lastRoundAt = this.now();
        entry.lastCards = outcome.results.length;
        entry.lastResults = outcome.results.length;
        entry.consecutiveFailures = 0;
        entry.lastError = null;
        entry.environmentError = null;
        if (!entry.paused) {
          entry.state = STATES.IDLE;
          entry.nextAttemptAt = entry.wakeRequested ? this.now() : this.now() + this.intervalMs;
          entry.wakeRequested = false;
        }
        return { repo: entry.repo, state: entry.state, cards: outcome.results.length, results: outcome.results };
      })();
      entry.drainPromise = drainPromise;
      const raced = await Promise.race([
        drainPromise,
        new Promise((resolve) => {
          setTimeout(() => resolve(BACKGROUND), 50);
        }),
      ]);
      if (raced === BACKGROUND) {
        backgroundDrain = true;
        // A long worker must not hold the whole repository round. The drain
        // keeps running in the background; top-up ticks can claim/dispatch other
        // roles against the same per-role limits. Each task settles itself.
        void drainPromise.then(() => {
          entry.inFlight = false;
          if (entry.paused) entry.state = STATES.PAUSED;
        }).catch((error) => {
          entry.inFlight = false;
          entry.lastError = messageOf(error);
          entry.state = entry.paused ? STATES.PAUSED : STATES.BACKOFF;
          entry.nextAttemptAt = this.now() + this.intervalMs;
          this.#anomaly({ kind: 'round-failed', repo: entry.repo, detail: entry.lastError });
          this.#log('warn', 'background drain failed for ' + entry.repo + ': ' + entry.lastError);
        });
        return { repo: entry.repo, state: entry.state, cards: queueRoles.length, background: true };
      }
      return raced;
    } catch (error) {
      if (signal?.aborted) return { repo: entry.repo, state: entry.state, aborted: true };
      entry.lastError = messageOf(error);
      entry.backlog.queued = entry.queue.length;
      entry.environmentError = isDeferrableError(error) ? entry.lastError : null;
      if (isDeferrableError(error)) {
        // Environmental: retry after the idle backoff without burning the
        // failure budget (opening a session later must not be "3 failures").
        entry.state = entry.paused ? STATES.PAUSED : STATES.BACKOFF;
        entry.nextAttemptAt = this.now() + this.idleBackoffMs;
        this.#anomaly({ kind: 'environment-error', repo: entry.repo, detail: entry.lastError });
        this.#log('warn', 'deferred round for ' + entry.repo + ': ' + entry.lastError);
      } else {
        entry.consecutiveFailures += 1;
        entry.lastRoundAt = this.now();
        this.#anomaly({ kind: 'round-failed', repo: entry.repo, detail: entry.lastError });
        if (entry.consecutiveFailures >= this.maxConsecutiveFailures) {
          entry.paused = true;
          entry.pausedBy = 'auto';
          entry.pausedReason = 'auto-paused after ' + entry.consecutiveFailures + ' consecutive round failures: ' + entry.lastError;
          entry.pausedAt = new Date(this.now()).toISOString();
          entry.pausedActor = 'supervisor';
          writePauseMarker(entry.repo, {
            reason: entry.pausedReason,
            at: entry.pausedAt,
            by: 'supervisor',
            kind: 'auto',
          });
          entry.state = STATES.PAUSED;
          this.#anomaly({ kind: 'auto-paused', repo: entry.repo, detail: entry.pausedReason });
          this.#log('warn', entry.pausedReason);
        } else {
          entry.state = STATES.BACKOFF;
          entry.nextAttemptAt = this.now() + this.#failureBackoff(entry.consecutiveFailures);
        }
      }
      return { repo: entry.repo, state: entry.state, error: entry.lastError };
    } finally {
      if (backgroundDrain !== true) {
        entry.inFlight = false;
        if (entry.paused) entry.state = STATES.PAUSED;
      }
    }
  }

  /** Abort-aware sleep used between capacity retries. */
  async #sleep(ms, signal) {
    if (signal?.aborted) return;
    await new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      timer.unref?.();
      function done() {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      }
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  /** Exponential failure backoff, capped at the idle backoff. */
  #failureBackoff(failures) {
    return Math.min(this.idleBackoffMs, this.intervalMs * 2 ** failures);
  }

  #entry(repo) {
    const key = normalizeRepoKey(repo);
    const entry = this.repos.get(key);
    if (entry === undefined) throw new UnknownRepoError(key);
    return entry;
  }

  /** Track when each role's runtime fell below its cap, for the patrol hint. */
  #syncRuntimeSince(entry) {
    const status = this.#limitStatus(entry.repo);
    const previous = entry.runtimeSince !== null && typeof entry.runtimeSince === 'object' ? entry.runtimeSince : {};
    const next = {};
    const at = new Date(this.now()).toISOString();
    for (const role of Object.keys(status.effective ?? {})) {
      const cap = status.cap?.[role];
      const runtime = status.runtime?.[role];
      if (Number.isFinite(cap) && Number.isFinite(runtime) && runtime < cap) {
        next[role] = typeof previous[role] === 'string' ? previous[role] : at;
      }
    }
    entry.runtimeSince = next;
    return status;
  }

  /** Status roles including board-only roles and each effective limit's source. */
  #roleSnapshot(entry) {
    const roles = copyRoles(entry.roles);
    // Live workers are authoritative, including top-up dispatch outside the
    // current drainQueue state.
    const liveWorkers = new Map();
    for (const worker of this.#workers(entry.repo)) {
      const role = typeof worker.role === 'string' && worker.role !== '' ? worker.role : 'worker';
      liveWorkers.set(role, (liveWorkers.get(role) ?? 0) + 1);
    }
    for (const [role, live] of liveWorkers) {
      if (roles[role] === undefined) {
        roles[role] = { limit: this.limits.limitFor(entry.repo, role), live: 0, queued: 0 };
      }
      roles[role].live = Math.max(roles[role].live ?? 0, live);
    }
    for (const role of entry.taskRoles instanceof Set ? entry.taskRoles : []) {
      if (roles[role] === undefined) {
        roles[role] = { limit: this.limits.limitFor(entry.repo, role), live: 0, queued: 0 };
      }
    }
    for (const role of Object.keys(roles)) {
      roles[role].source = typeof this.limits?.sourceFor === 'function'
        ? this.limits.sourceFor(entry.repo, role)
        : 'default';
    }
    return roles;
  }
  #snapshot(entry) {
    const repoQueen = this.queenFor(entry.repo);
    return {
      repo: entry.repo,
      state: entry.state,
      lastRoundAt: iso(entry.lastRoundAt),
      lastError: entry.lastError,
      inFlight: entry.inFlight,
      paused: entry.paused,
      pausedBy: entry.pausedBy,
      resumeAvailable: entry.paused === true,
      autoPaused: entry.pausedBy === 'auto',
      pausedReason: entry.pausedReason,
      pausedAt: entry.pausedAt ?? null,
      pausedActor: entry.pausedActor ?? null,
      lastCheckAt: iso(entry.lastCheckAt),
      nextAttemptAt: iso(entry.nextAttemptAt === 0 ? null : entry.nextAttemptAt),
      consecutiveFailures: entry.consecutiveFailures,
      lastCards: entry.lastCards,
      lastResults: entry.lastResults,
      // Claims left by this runner identity after a restart; they are recovered
      // on the first tick and shown here so a panel can distinguish them from
      // live work in the meantime.
      claimedButOrphaned: Number.isInteger(entry.claimedButOrphaned) ? entry.claimedButOrphaned : 0,
      orphanRecovered: Number.isInteger(entry.orphanRecovered) ? entry.orphanRecovered : 0,
      orphanRecoveryAt: iso(entry.orphanRecoveryAt),
      backlog: { ...entry.backlog },
      readyCount: entry.readyCount,
      queue: (Array.isArray(entry.queue) ? entry.queue : []).map((item) => ({
        cardId: item?.card?.id ?? null,
        role: item?.role ?? null,
        claimed: item?.claimed === true,
        resumed: item?.resumed === true,
      })),
      roles: this.#roleSnapshot(entry),
      // Persistent cap, in-memory runtime and effective dispatch values.
      ...(() => {
        const status = this.#syncRuntimeSince(entry);
        const difference = {};
        for (const role of Object.keys(status.cap ?? {})) {
          difference[role] = Math.max(0, (status.cap[role] ?? 0) - (status.runtime[role] ?? 0));
        }
        return { limits: { ...status, difference, runtimeSince: { ...entry.runtimeSince } } };
      })(),
      // Roles actually present on the task board (also discoverable when config
      // and roles.yaml do not mention them).
      taskRoles: [...(entry.taskRoles instanceof Set ? entry.taskRoles : [])].sort(),
      // Live workers currently running in this repository: sessionId/start time
      // let the panel jump to the conversation or diagnose a stuck card.
      workers: this.#workers(entry.repo),
      queenSessionId: repoQueen,
      unmanaged: repoQueen === null,
      waiting: repoQueen === null ? 'no-queen-session' : null,
      limitsError: entry.limitsError ?? null,
      node: this.#nodeStatus(entry),
      watches: typeof this.watches === 'function' ? this.watches(entry.repo) : [],
      environmentError: entry.environmentError ?? null,
      mode: entry.mode ?? null,
      frozenSkipped: entry.frozenSkipped ?? 0,
      lastSkipReason: entry.lastSkipReason ?? null,
      // Gate pipeline: phase base -> group -> overall -> released, and whether
      // a release/delivery is allowed (an overall gate exists and is all green).
      gate: entry.gate ?? null,
      lastLimitsChange: entry.lastLimitsChange ?? null,
      lastConcurrencyChange: entry.lastConcurrencyChange ?? null,
      lastBatchClaim: entry.lastBatchClaim ?? null,
    };
  }

  /** Cross-repo rejection count for status; observability never throws. */
  #crossRepoBlockedCount() {
    try {
      const info = typeof this.crossRepoBlocked === 'function' ? this.crossRepoBlocked() : null;
      const count = info?.count;
      return Number.isInteger(count) && count >= 0 ? count : 0;
    } catch {
      return 0;
    }
  }
  /** Tool visibility diagnostic for status; observability never throws. */
  #queenToolsStatus() {
    try {
      const info = typeof this.queenTools === 'function' ? this.queenTools() : null;
      if (info === null || typeof info !== 'object') {
        return { queenTools: [], queenToolsSessionId: null, queenToolsListedAt: null, queenToolsError: null };
      }
      return {
        queenTools: Array.isArray(info.names) ? info.names : [],
        queenToolsSessionId: typeof info.sessionId === 'string' ? info.sessionId : null,
        queenToolsListedAt: typeof info.listedAt === 'string' ? info.listedAt : null,
        queenToolsError: typeof info.error === 'string' ? info.error : null,
      };
    } catch {
      return { queenTools: [], queenToolsSessionId: null, queenToolsListedAt: null, queenToolsError: 'status-read-failed' };
    }
  }
  /** Emit one supervision event without letting the sink break scheduling. */
  #anomaly(event) {
    if (this.onAnomaly === undefined) return;
    try {
      this.onAnomaly(event);
    } catch (error) {
      this.#log('warn', 'anomaly sink failed', messageOf(error));
    }
  }

  /** Undelivered anomaly count for status; observability never throws. */
  #pendingAnomalyCount() {
    try {
      const value = typeof this.pendingAnomalies === 'function' ? this.pendingAnomalies() : 0;
      return Number.isInteger(value) && value >= 0 ? value : 0;
    } catch {
      return 0;
    }
  }

  /** Undelivered progress checkpoint count; observability never throws. */
  #pendingCheckpointCount() {
    try {
      const value = typeof this.pendingCheckpoints === 'function' ? this.pendingCheckpoints() : 0;
      return Number.isInteger(value) && value >= 0 ? value : 0;
    } catch {
      return 0;
    }
  }

  /** Best-effort live worker list for status; observability never throws. */
  #workers(repo) {
    let injected = [];
    try {
      if (typeof this.activeRuns === 'function') injected = this.activeRuns(repo) ?? [];
    } catch {
      injected = [];
    }
    let key;
    try {
      key = normalizeRepoKey(repo);
    } catch {
      return injected;
    }
    const entry = this.repos.get(key);
    const local = entry?.running instanceof Map ? [...entry.running.values()] : [];
    if (local.length === 0) return injected;
    const seen = new Set();
    const merged = [];
    for (const worker of [...injected, ...local]) {
      const id = worker?.cardId ?? worker?.sessionId ?? null;
      if (id !== null && seen.has(id)) continue;
      if (id !== null) seen.add(id);
      merged.push(worker);
    }
    return merged;
  }

  /** Track a worker from launch until its own promise settles. */
  #markRunning(entry, card) {
    if (!(entry.running instanceof Map) || typeof card?.id !== 'string') return () => {};
    entry.running.set(card.id, { cardId: card.id, role: card.role ?? null });
    return () => { entry.running.delete(card.id); };
  }

  #log(level, ...args) {
    if (this.logger === false || this.logger === null) return;
    const write = this.logger?.[level];
    if (typeof write === 'function') write.call(this.logger, '[hive-runner]', ...args);
  }
}

export default HiveSupervisor;
