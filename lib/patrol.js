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
import { renderDigest } from './anomalies.js';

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
  const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0 ? options.intervalMs : 5 * 60_000;
  const debounceMs = Number.isFinite(options.debounceMs) && options.debounceMs >= 0 ? options.debounceMs : 3_000;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;
  const setIntervalFn = typeof options.setIntervalFn === 'function' ? options.setIntervalFn : setInterval;
  const clearIntervalFn = typeof options.clearIntervalFn === 'function' ? options.clearIntervalFn : clearInterval;
  const log = typeof options.log === 'function' ? options.log : () => {};

  let patrolTimer = null;
  let flushTimer = null;
  let started = false;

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
    if (notifier === undefined || typeof notifier.deliver !== 'function') {
      return { delivered: false, count: pending.length, reason: 'no-notifier' };
    }
    let result;
    try {
      result = notifier.deliver(renderDigest(pending));
    } catch (error) {
      log('warn', 'queen digest delivery failed', error);
      return { delivered: false, count: pending.length, reason: 'delivery-threw' };
    }
    if (result !== undefined && result.delivered === true) {
      try {
        feed.markDelivered(pending.map((entry) => entry.id));
      } catch (error) {
        log('warn', 'marking anomalies delivered failed', error);
      }
      return { delivered: true, count: pending.length, via: result.via ?? null, reason: null };
    }
    return {
      delivered: false,
      count: pending.length,
      via: null,
      reason: result?.reason ?? 'not-delivered',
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
      const name = typeof repo.repo === 'string' ? repo.repo : '';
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
            summary: 'worker past its card deadline',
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
