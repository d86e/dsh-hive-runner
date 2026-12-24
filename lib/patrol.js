/**
 * Queen patrol: the periodic supervision tick.
 *
 * Every `intervalMs` (default 5 minutes) it re-reads the supervisor status and
 * turns anything that needs a decision into anomaly entries — auto-paused
 * repositories, deferred environment errors, a worker whose heartbeat stalled,
 * a worker past its timeout. Then it delivers ONE digest to the queen.
 *
 * It is deliberately quiet: with nothing to report it delivers nothing, so a
 * healthy swarm costs no model tokens. Immediate card events use
 * `scheduleFlush` and are debounced into a single digest.
 *
 * @module dsh-hive-runner/patrol
 */
import fs from 'node:fs';
import path from 'node:path';

import { renderDigest, renderDigestTrigger } from './anomalies.js';
import { normalizeRepoKey } from './config.js';

/** How long runtime may stay below cap before the queen is nudged. */
export const RUNTIME_RESTORE_HINT_MS = 10 * 60_000;

/**
 * @param {{
 *   supervisor?: { status: () => object },
 *   feed: { push: Function, pending: Function, markDelivered: Function },
 *   notifier?: { deliver: (body: string) => { delivered: boolean, via?: string, reason?: string } },
 *   inspect?: () => Promise<void> | void,
 *   intervalMs?: number,
 *   debounceMs?: number,
 *   now?: () => number,
 *   setTimer?: typeof setTimeout,
 *   clearTimer?: typeof clearTimeout,
 *   setIntervalFn?: typeof setInterval,
 *   clearIntervalFn?: typeof clearInterval,
 *   log?: (level: string, ...args: unknown[]) => void,
 * }} options
 */
export function createPatrol(options = {}) {
  const feed = options.feed;
  if (feed === undefined || typeof feed.push !== 'function' || typeof feed.pending !== 'function') {
    throw new TypeError('createPatrol: an anomaly feed is required');
  }
  const supervisor = options.supervisor;
  const notifier = options.notifier;
  // Optional audit hook (arch review completeness) run on every patrol tick.
  const inspect = typeof options.inspect === 'function' ? options.inspect : undefined;
  const watchTick = typeof options.watchTick === 'function' ? options.watchTick : undefined;
  // Resolve the repository owned by the queen that would receive one repo's
  // digest. A mismatch means the entry belongs to another repository and must
  // not enter this queen's digest at all.
  const queenRepoFor = typeof options.queenRepoFor === 'function' ? options.queenRepoFor : undefined;
  // A repo whose tasks are all done is dormant: no audits, no digests, no status
  // pushes until a new task changes the board (checkpoint controller owns this).
  const isDormant = typeof options.isDormant === 'function' ? options.isDormant : () => false;
  const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0 ? options.intervalMs : 5 * 60_000;
  const debounceMs = Number.isFinite(options.debounceMs) && options.debounceMs >= 0 ? options.debounceMs : 3_000;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;
  const setIntervalFn = typeof options.setIntervalFn === 'function' ? options.setIntervalFn : setInterval;
  const clearIntervalFn = typeof options.clearIntervalFn === 'function' ? options.clearIntervalFn : clearInterval;
  const log = typeof options.log === 'function' ? options.log : () => {};
  // Default delivery is a <=100-char trigger; detail stays behind hive_anomalies.
  const compact = options.compact === true || options.compact === undefined;
  // A signature is the stable anomaly-id set: kind/repo/card/scope, not the
  // volatile feed ids. Persisting it is what stops a restart from re-delivering
  // the same digest.
  const statePath = typeof options.statePath === 'string' && options.statePath !== '' ? options.statePath : null;
  const rateLimitMs = Number.isFinite(options.digestRateLimitMs) && options.digestRateLimitMs >= 0
    ? options.digestRateLimitMs
    : 10 * 60_000;
  let deliveryState = loadState();
  const runtimeHintKeys = new Set();

  function loadState() {
    if (statePath === null) return { repos: {} };
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return parsed !== null && typeof parsed === 'object' && parsed.repos !== null && typeof parsed.repos === 'object'
        ? { repos: parsed.repos }
        : { repos: {} };
    } catch {
      return { repos: {} };
    }
  }

  function saveState() {
    if (statePath === null) return;
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify({ ...deliveryState, updatedAt: new Date(now()).toISOString() }, null, 2) + '\n');
    } catch (error) {
      log('warn', 'saving patrol delivery state failed', error);
    }
  }

  /** Stable hash of the anomaly id set (independent of feed ids/counts). */
  function signatureOf(entries) {
    const keys = entries.map((entry) => [entry.kind, entry.repo, entry.cardId, entry.summary, entry.detail]
      .map((value) => String(value ?? '')).join('\u0000')).sort();
    let hash = 2166136261;
    for (const key of keys.join('\n')) {
      hash ^= key.codePointAt(0);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16) + ':' + String(keys.length);
  }

  let patrolTimer = null;
  let flushTimer = null;
  let started = false;
  let lastDigestStats = null;

  function push(event) {
    try {
      return feed.push(event);
    } catch (error) {
      log('warn', 'anomaly push failed', error);
      return null;
    }
  }

  /** Deliver every pending entry as one digest; keep them when nobody listens. */
  function flushPending() {
    let pending;
    try {
      pending = feed.pending();
    } catch (error) {
      log('warn', 'reading pending anomalies failed', error);
      return { delivered: false, count: 0, reason: 'read-failed' };
    }
    if (!Array.isArray(pending) || pending.length === 0) {
      return { delivered: false, count: 0, reason: 'nothing-pending' };
    }
    // Heartbeat hints and blocked boundary attempts are diagnostics, not alarms:
    // workers routinely read/plan before their first commit, and an agent's
    // boundary overreach is already blocked. Neither should wake the queen.
    const quietKinds = new Set(['heartbeat-warn', 'queen-boundary-violation']);
    const quietOnly = pending.filter((entry) => entry && quietKinds.has(entry.kind));
    if (quietOnly.length > 0) {
      try { feed.markDelivered(quietOnly.map((entry) => entry.id)); } catch { /* best effort */ }
      pending = pending.filter((entry) => !entry || !quietKinds.has(entry.kind));
    }
    if (pending.length === 0) {
      return { delivered: false, count: 0, reason: 'quiet-heartbeat', deduped: quietOnly.length };
    }
    if (notifier === undefined || typeof notifier.deliver !== 'function') {
      return { delivered: false, count: pending.length, reason: 'no-notifier' };
    }
    // Hard repo isolation: group by repository and deliver each digest only to
    // that repo's queen. Entries without a repository stay pending; a digest
    // never reaches a queen registered for another repository.
    let pausedRepos = new Set();
    try {
      const status = supervisor !== undefined && typeof supervisor.status === 'function' ? supervisor.status() : null;
      if (Array.isArray(status?.repos)) {
        pausedRepos = new Set(status.repos.filter((repo) => repo?.paused === true && repo?.pausedBy === 'manual').map((repo) => repo.repo));
      }
    } catch {
      pausedRepos = new Set();
    }
    const groups = new Map();
    let unknownQueenRepoWarned = false;
    for (const entry of pending) {
      if (pausedRepos.has(entry.repo)) continue;
      const repo = typeof entry.repo === 'string' && entry.repo !== '' ? entry.repo : '';
      if (repo === '') continue;
      if (queenRepoFor !== undefined) {
        let queenRepo;
        try {
          queenRepo = queenRepoFor(repo);
        } catch (error) {
          queenRepo = undefined;
          log('warn', 'resolving queen repository failed for ' + repo, error);
        }
        if (queenRepo === null || queenRepo === undefined) {
          // No repository information: keep the legacy behaviour, but say so.
          if (!unknownQueenRepoWarned) {
            unknownQueenRepoWarned = true;
            log('warn', 'queen repository unknown for digest filtering; keeping legacy delivery');
          }
        } else if (String(normalizeRepoKey(queenRepo)) !== String(normalizeRepoKey(repo))) {
          // This queen owns another repository: omit the entry completely.
          continue;
        }
      }
      if (!groups.has(repo)) groups.set(repo, []);
      groups.get(repo).push(entry);
    }
    let deliveredCount = 0;
    let dedupedCount = 0;
    let throttledCount = 0;
    let lastDigestChars = 0;
    let lastDigestItems = 0;
    let stateChanged = false;
    let via = null;
    let lastReason = null;
    for (const [repo, entries] of groups) {
      const ids = entries.map((entry) => entry.id);
      const signature = signatureOf(entries);
      const previous = deliveryState.repos[repo];
      const at = now();
      if (isDormant(repo)) {
        // All tasks done: swallow the anomalies silently instead of waking the queen.
        try { feed.markDelivered(ids); } catch (error) { log('warn', 'marking dormant anomalies delivered failed', error); }
        deliveryState.repos[repo] = { ...(previous ?? {}), lastSeenAt: at, count: entries.length };
        stateChanged = true;
        dedupedCount += entries.length;
        continue;
      }
      // Same anomaly-id set as the last delivered digest: acknowledge the new
      // feed ids silently and update the count, never re-send the digest.
      if (previous !== undefined && previous.signature === signature) {
        try {
          feed.markDelivered(ids);
        } catch (error) {
          log('warn', 'marking duplicate anomalies delivered failed', error);
        }
        deliveryState.repos[repo] = { ...previous, count: entries.length, lastSeenAt: at };
        stateChanged = true;
        dedupedCount += entries.length;
        continue;
      }
      // Rate limit a changing repository state to one digest per window.
      if (previous !== undefined && Number.isFinite(previous.deliveredAt) && at - previous.deliveredAt < rateLimitMs) {
        lastReason = 'rate-limited';
        throttledCount += entries.length;
        continue;
      }
      let result;
      const body = compact ? renderDigestTrigger(entries, { repo }) : renderDigest(entries);
      lastDigestChars += body.length;
      lastDigestItems += entries.length;
      lastDigestStats = { at: now(), repo, chars: body.length, items: entries.length, delivered: false };
      try {
        result = notifier.deliver(body, repo);
      } catch (error) {
        log('warn', 'queen digest delivery failed', error);
        lastReason = 'delivery-threw';
        continue;
      }
      if (result !== undefined && result.delivered === true) {
        if (lastDigestStats !== null) lastDigestStats.delivered = true;
        try {
          feed.markDelivered(ids);
        } catch (error) {
          log('warn', 'marking anomalies delivered failed', error);
        }
        deliveryState.repos[repo] = { signature, deliveredAt: at, lastSeenAt: at, count: entries.length };
        stateChanged = true;
        deliveredCount += entries.length;
        via = result.via ?? via;
      } else {
        lastReason = result?.reason ?? 'not-delivered';
      }
    }
    if (stateChanged) saveState();
    let stillPending = 0;
    try {
      const rest = feed.pending();
      stillPending = Array.isArray(rest) ? rest.length : 0;
    } catch {
      stillPending = pending.length - deliveredCount;
    }
    if (deliveredCount > 0) {
      return { delivered: true, count: deliveredCount, pending: stillPending, via, reason: null, deduped: dedupedCount, throttled: throttledCount, chars: lastDigestChars, digestItems: lastDigestItems };
    }
    return {
      delivered: false,
      count: deliveredCount,
      pending: stillPending,
      via: null,
      reason: lastReason ?? (dedupedCount > 0 ? 'deduped' : 'no-live-queen-session'),
      deduped: dedupedCount,
      throttled: throttledCount,
      chars: lastDigestChars,
      digestItems: lastDigestItems,
    };
  }

  /** Debounce card-level events into one digest. */
  function scheduleFlush() {
    if (debounceMs <= 0) return flushPending();
    if (flushTimer !== null) return { delivered: false, count: 0, reason: 'scheduled' };
    flushTimer = setTimer(() => {
      flushTimer = null;
      flushPending();
    }, debounceMs);
    flushTimer?.unref?.();
    return { delivered: false, count: 0, reason: 'scheduled' };
  }

  /** Scan the supervisor status for conditions that need the queen. */
  function inspectStatus() {
    if (supervisor === undefined || typeof supervisor.status !== 'function') return;
    let status;
    try {
      status = supervisor.status();
    } catch (error) {
      log('warn', 'patrol could not read supervisor status', error);
      return;
    }
    if (status === null || typeof status !== 'object' || !Array.isArray(status.repos)) return;
    const at = now();
    for (const repo of status.repos) {
      if (repo === null || typeof repo !== 'object') continue;
      if (repo.paused === true && repo.pausedBy === 'manual') continue;
      const name = typeof repo.repo === 'string' ? repo.repo : '';
      if (isDormant(name)) continue;
      if (repo.paused === true && repo.pausedBy === 'auto') {
        push({
          kind: 'auto-paused',
          repo: name,
          summary: 'repository auto-paused',
          detail: String(repo.pausedReason ?? 'auto-paused after repeated round failures'),
        });
      }
      if (typeof repo.environmentError === 'string' && repo.environmentError !== '') {
        push({ kind: 'environment-error', repo: name, summary: 'environment error', detail: repo.environmentError });
      }
      // If the queen lowered runtime and work has been waiting without any
      // conflict/failure for a long time, suggest restoring it. Patrol never
      // changes runtime itself; the queen decides with action=concurrency.
      if (repo.paused !== true && (repo.consecutiveFailures ?? 0) === 0 && !repo.environmentError) {
        const sinceMap = repo.limits?.runtimeSince;
        const pending = Number(repo.readyCount ?? 0) > 0
          || Number(repo.backlog?.queued ?? 0) > 0
          || (Array.isArray(repo.queue) && repo.queue.length > 0);
        if (pending && sinceMap !== null && typeof sinceMap === 'object') {
          for (const [role, since] of Object.entries(sinceMap)) {
            const started = Date.parse(since);
            if (!Number.isFinite(started) || at - started < RUNTIME_RESTORE_HINT_MS) continue;
            const cap = repo.limits?.cap?.[role];
            const runtime = repo.limits?.runtime?.[role];
            if (!Number.isFinite(cap) || !Number.isFinite(runtime) || runtime >= cap) continue;
            const key = [name, role, since, cap, runtime].join('|');
            if (runtimeHintKeys.has(key)) continue;
            runtimeHintKeys.add(key);
            push({
              kind: 'runtime-underutilized',
              repo: name,
              role,
              summary: 'runtime below cap while work waits',
              detail: 'runtime ' + String(runtime) + ' < cap ' + String(cap) + ' for 10+ minutes with pending work; '
                + 'consider restoring with hive_supervisor_control action=concurrency '
                + 'roleLimits { "' + role + '": ' + String(cap) + ' }. Patrol does not change runtime.',
            });
          }
        }
      }
      if (!Array.isArray(repo.workers)) continue;
      for (const worker of repo.workers) {
        if (worker === null || typeof worker !== 'object') continue;
        const cardId = typeof worker.cardId === 'string' ? worker.cardId : null;
        const role = typeof worker.role === 'string' ? worker.role : null;
        if (worker.heartbeat === 'warn') {
          push({
            kind: 'heartbeat-warn',
            repo: name,
            cardId,
            role,
            summary: 'worker heartbeat stalled',
            detail: 'no commit observed since ' + String(worker.lastOutputAt ?? 'unknown'),
          });
        }
        const timeoutAt = typeof worker.timeoutAt === 'string' ? Date.parse(worker.timeoutAt) : Number.NaN;
        if (Number.isFinite(timeoutAt) && timeoutAt <= at) {
          push({
            kind: 'card-timeout',
            repo: name,
            cardId,
            role,
            summary: 'worker past its task deadline',
            detail: 'timeoutAt ' + String(worker.timeoutAt),
          });
        }
      }
    }
  }

  /**
   * One patrol tick: run the optional audit, scan the supervisor status, then
   * deliver whatever is pending. Async because the audit reads the board.
   */
  async function patrol() {
    if (watchTick !== undefined) {
      try {
        await watchTick();
      } catch (error) {
        log('warn', 'cross-repo watch tick failed', error);
      }
    }
    if (inspect !== undefined) {
      try {
        await inspect();
      } catch (error) {
        log('warn', 'patrol inspect hook failed', error);
      }
    }
    inspectStatus();
    return flushPending();
  }

  return {
    scheduleFlush,
    flushPending,
    patrol,
    stats() {
      return lastDigestStats === null ? null : { ...lastDigestStats };
    },
    /** Whether the patrol timer is armed. */
    isRunning() {
      return started;
    },
    start() {
      if (started) return;
      started = true;
      patrolTimer = setIntervalFn(() => {
        void Promise.resolve()
          .then(() => patrol())
          .catch((error) => log('warn', 'patrol tick failed', error));
      }, intervalMs);
      patrolTimer?.unref?.();
    },
    stop() {
      started = false;
      if (patrolTimer !== null) {
        clearIntervalFn(patrolTimer);
        patrolTimer = null;
      }
      if (flushTimer !== null) {
        clearTimer(flushTimer);
        flushTimer = null;
      }
    },
  };
}

export default createPatrol;
