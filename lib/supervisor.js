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
import { filterDispatchable, gatePhase } from './gates.js';
import { RepoLimits, validateRoleLimits } from './limits.js';
import { drainQueue } from './queue.js';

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
   * @param {{ sessionId: string | null }} [options.queenSession] shared queen-session registration
   * @param {(repo: string, options: object) => Promise<object>} [options.recoverOrphans] first-tick orphan claim recovery
   * @param {{ count: number, last: object | null }} [options.queenBoundary] queen boundary violation counters
   * @param {(repo: string) => Promise<string|{mode: string}>} [options.readMode] Hive mode reader (free/freeze)
   * @param {() => Promise<string[]>} [options.discover]
   * @param {(event: object) => void} [options.onAnomaly] supervision event sink (queen digest)
   * @param {(event: object) => void} [options.onGateChange] gate phase/release-readiness change sink
   * @param {(sessionId: string) => void} [options.onQueenSession] called after a queen Session registers
   * @param {() => { names?: string[], sessionId?: string | null, listedAt?: string | null, error?: string | null }} [options.queenTools] diagnostic: tools visible to the queen agent
   * @param {(repo: string, review: object) => Promise<object>} [options.archReview] host-side arch_review fallback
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
    this.preflight = typeof options.preflight === 'function' ? options.preflight : undefined;
    this.activeRuns = typeof options.activeRuns === 'function' ? options.activeRuns : undefined;
    // Shared with the round runner: the Session registered by the panel when the
    // queen takes over. Nothing is dispatched until this is set.
    this.queenSession = options.queenSession ?? { sessionId: null };
    this.recoverOrphans = typeof options.recoverOrphans === 'function' ? options.recoverOrphans : undefined;
    this.queenBoundary = options.queenBoundary ?? { count: 0, last: null };
    this.readMode = typeof options.readMode === 'function' ? options.readMode : undefined;
    this.onAnomaly = typeof options.onAnomaly === 'function' ? options.onAnomaly : undefined;
    this.onGateChange = typeof options.onGateChange === 'function' ? options.onGateChange : undefined;
    this.onQueenSession = typeof options.onQueenSession === 'function' ? options.onQueenSession : undefined;
    this.queenTools = typeof options.queenTools === 'function' ? options.queenTools : undefined;
    this.archReview = typeof options.archReview === 'function' ? options.archReview : undefined;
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
      limitsError: this.limits.errorFor(key),
      environmentError: null,
      mode: null,
      frozenSkipped: 0,
      lastSkipReason: null,
      // First-tick orphan-claim recovery: claims left by the previous process.
      orphanRecoveryDone: false,
      claimedButOrphaned: 0,
      orphanRecovered: 0,
      orphanRecoveryAt: null,
    };
    if (this.configPaused.has(key)) {
      entry.paused = true;
      entry.pausedBy = 'config';
      entry.pausedReason = 'paused by config (remove it from config.paused and restart, or POST ?op=resume)';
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
   * @param {Record<string, number>} roleLimits
   * @returns {object} the repository status snapshot
   */
  setRoleLimits(repo, roleLimits) {
    const entry = this.#entry(repo);
    validateRoleLimits(roleLimits);
    this.limits.write(entry.repo, roleLimits);
    this.limits.refresh(entry.repo);
    entry.limitsError = this.limits.errorFor(entry.repo);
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
    this.#log('info', 'role limits updated for ' + entry.repo);
    return this.#snapshot(entry);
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
  pause(repo, reason = 'paused manually') {
    const entry = this.#entry(repo);
    entry.paused = true;
    entry.pausedBy = 'manual';
    entry.pausedReason = reason;
    entry.state = STATES.PAUSED;
    this.#log('info', 'paused repository', entry.repo);
    return this.#snapshot(entry);
  }

  /** Resume one repository and clear its failure budget / error. */
  resume(repo) {
    const entry = this.#entry(repo);
    entry.paused = false;
    entry.pausedBy = null;
    entry.pausedReason = null;
    entry.consecutiveFailures = 0;
    entry.lastError = null;
    entry.state = STATES.IDLE;
    entry.nextAttemptAt = this.now();
    this.#log('info', 'resumed repository', entry.repo);
    return this.#snapshot(entry);
  }

  /**
   * Register the queen Session that owns every worker. The panel calls this when
   * its init/queen activation succeeds; until then no card is dispatched.
   * @param {string} sessionId live DSH Session id of the queen conversation
   * @returns {object} supervisor status
   */
  setQueenSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new TypeError('setQueenSession: sessionId must be a non-empty string');
    }
    this.queenSession.sessionId = sessionId.trim();
    for (const entry of this.repos.values()) {
      entry.waiting = null;
      entry.nextAttemptAt = this.now();
    }
    this.#log('info', 'registered queen session', this.queenSession.sessionId);
    // Let the plugin flush anomalies accumulated while no queen was live.
    if (this.onQueenSession !== undefined) {
      try {
        this.onQueenSession(this.queenSession.sessionId);
      } catch (error) {
        this.#log('warn', 'queen-session hook failed', messageOf(error));
      }
    }
    return this.status();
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
  async tick(at = this.now()) {
    this.lastTickAt = at;
    if (this.autoDiscover && typeof this.discover === 'function' && at >= this.nextDiscoverAt) {
      await this.#refreshDiscovery(at);
    }
    const due = [...this.repos.values()]
      .filter((entry) => !entry.paused && !entry.inFlight && entry.nextAttemptAt <= at)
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

  /** Serializable supervisor + per-repository status. */
  status() {
    const waiting = this.queenSession.sessionId === null || this.queenSession.sessionId === undefined
      ? 'no-queen-session'
      : null;
    const repoSnapshots = [...this.repos.values()]
      .map((entry) => this.#snapshot(entry))
      .sort((a, b) => a.repo.localeCompare(b.repo));
    return {
      started: this.started,
      // The queen Session registered by the panel; every card worker is parented
      // to it. Until it is registered nothing is dispatched.
      queenSessionId: this.queenSession.sessionId ?? null,
      waiting,
      // Direct subagent calls from the queen are vetoed by the tool guard; the
      // counter/last attempt is observability, not a scheduling decision.
      queenBoundaryViolations: Number.isInteger(this.queenBoundary?.count) ? this.queenBoundary.count : 0,
      lastQueenBoundaryViolation: this.queenBoundary?.last ?? null,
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

  async #runEntry(entry) {
    entry.inFlight = true;
    entry.state = STATES.RUNNING;
    const signal = this.abortController?.signal;
    try {
      if (entry.paused) return { repo: entry.repo, state: entry.state };

      // First tick after (re)start: claims held by this runner identity but not
      // backed by a live worker are from the previous process. Release their
      // announcements, reopen them (attempt+1) and dispatch them below. Claims
      // of other agents are never touched.
      if (!entry.orphanRecoveryDone && typeof this.recoverOrphans === 'function') {
        try {
          const activeCardIds = new Set(this.#workers(entry.repo).map((worker) => worker.cardId));
          const recovered = await this.recoverOrphans(entry.repo, { signal, activeCardIds });
          entry.orphanRecoveryDone = true;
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

      // One parent only: the queen Session registered by the panel. Before that
      // registration the supervisor waits; it never picks another Session.
      if (this.queenSession.sessionId === null || this.queenSession.sessionId === undefined) {
        entry.state = STATES.IDLE;
        entry.lastError = null;
        entry.lastCheckAt = this.now();
        entry.nextAttemptAt = this.now() + this.intervalMs;
        return { repo: entry.repo, state: entry.state, waiting: 'no-queen-session' };
      }
      if (typeof this.listReady !== 'function') throw new Error('supervisor has no listReady implementation');
      if (typeof this.runCard !== 'function') throw new Error('supervisor has no runCard implementation');

      // Round-start environment check (merge-on-commit pre-commit hook). A
      // missing hook is a deferrable environment error, never a card failure.
      if (typeof this.preflight === 'function') this.preflight(entry.repo);

      // Hot-reload <repo>/.hive/limits.json at the start of every drain.
      this.limits.refresh(entry.repo);
      entry.limitsError = this.limits.errorFor(entry.repo);

      // Read the Hive mode first: in freeze mode only fix-tagged cards run.
      // Non-fix cards are skipped (left on the board), never marked failed.
      if (typeof this.readMode === 'function') {
        const read = await this.readMode(entry.repo);
        entry.mode = typeof read === 'string' ? read : read?.mode ?? 'free';
      } else {
        entry.mode = 'free';
      }
      const frozen = entry.mode === 'freeze';
      let frozenSkipped = 0;
      if (frozen) {
        entry.queue = entry.queue.filter((item) => {
          const keep = Array.isArray(item?.card?.tags) && item.card.tags.includes('fix');
          if (!keep) frozenSkipped += 1;
          return keep;
        });
      }

      const cards = await this.listReady(entry.repo, { signal });
      entry.lastCheckAt = this.now();
      if (entry.paused) return { repo: entry.repo, state: entry.state };
      // Gate ordering: base work first, then gate:group, then gate:overall.
      // A phase that is not all-green blocks the next gate; gate cards left in
      // the ready list are simply not dispatched (they stay on the board).
      const gate = await this.#gateFor(entry.repo, signal);
      const dispatchable = filterDispatchable(cards, gate.phase);
      const queuedIds = new Set(entry.queue.map((item) => item?.card?.id));
      for (const card of Array.isArray(dispatchable) ? dispatchable : []) {
        if (typeof card?.id !== 'string' || queuedIds.has(card.id)) continue;
        if (frozen && !(Array.isArray(card.tags) && card.tags.includes('fix'))) {
          frozenSkipped += 1;
          continue;
        }
        entry.queue.push({ role: card.role, card, claimed: false });
        queuedIds.add(card.id);
      }
      entry.frozenSkipped = frozenSkipped;
      entry.lastSkipReason = frozen && frozenSkipped > 0
        ? 'mode=freeze: skipped ' + frozenSkipped + ' non-fix card(s); only fix-tagged cards are dispatched'
        : null;
      if (entry.queue.length === 0) {
        entry.state = STATES.BACKOFF;
        entry.lastError = null;
        this.#resetLiveCounts(entry);
        entry.nextAttemptAt = this.now() + this.idleBackoffMs;
        return { repo: entry.repo, state: entry.state, cards: 0 };
      }

      const queueRoles = entry.queue.map((item) => item.role);
      const roleNames = this.limits.rolesFor(entry.repo, queueRoles);
      const outcome = await drainQueue({
        queue: entry.queue,
        roleNames,
        limitFor: (role) => this.limits.limitFor(entry.repo, role),
        capacityRetryMs: this.capacityRetryMs,
        signal,
        sleep: (ms) => this.#sleep(ms, signal),
        runCard: (item) => this.runCard({
          repo: entry.repo,
          card: item.card,
          claimed: item.claimed === true,
          signal,
        }),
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
        entry.nextAttemptAt = this.now() + this.intervalMs;
      }
      return { repo: entry.repo, state: entry.state, cards: outcome.results.length, results: outcome.results };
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
      entry.inFlight = false;
      if (entry.paused) entry.state = STATES.PAUSED;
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

  #snapshot(entry) {
    return {
      repo: entry.repo,
      state: entry.state,
      lastRoundAt: iso(entry.lastRoundAt),
      lastError: entry.lastError,
      inFlight: entry.inFlight,
      paused: entry.paused,
      pausedBy: entry.pausedBy,
      pausedReason: entry.pausedReason,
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
      roles: copyRoles(entry.roles),
      // Live workers currently running in this repository: sessionId/start time
      // let the panel jump to the conversation or diagnose a stuck card.
      workers: this.#workers(entry.repo),
      waiting: this.queenSession.sessionId === null || this.queenSession.sessionId === undefined
        ? 'no-queen-session'
        : null,
      limitsError: entry.limitsError ?? null,
      environmentError: entry.environmentError ?? null,
      mode: entry.mode ?? null,
      frozenSkipped: entry.frozenSkipped ?? 0,
      lastSkipReason: entry.lastSkipReason ?? null,
      // Gate pipeline: phase base -> group -> overall -> released, and whether
      // a release/delivery is allowed (an overall gate exists and is all green).
      gate: entry.gate ?? null,
    };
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
    try {
      return typeof this.activeRuns === 'function' ? this.activeRuns(repo) : [];
    } catch {
      return [];
    }
  }

  #log(level, ...args) {
    if (this.logger === false || this.logger === null) return;
    const write = this.logger?.[level];
    if (typeof write === 'function') write.call(this.logger, '[hive-runner]', ...args);
  }
}

export default HiveSupervisor;
