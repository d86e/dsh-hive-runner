/**
 * Per-repository work queue with finite, user-set per-role concurrency.
 *
 * Concurrency is a user setting, not "one worker per ready card": for each role
 * at most `limitFor(role)` card workers are **live** at the same time. Only
 * live workers occupy a slot; cards waiting in the queue do not. When a worker
 * finishes a card, it immediately picks the next queued card of the same role
 * (a completion frees its slot at once).
 *
 * Real subagent capacity is still owned by DSH
 * (`subagent.maxActiveSubagents`). When the harness rejects a start with
 * `ACTIVATION_LIMIT_REACHED`, the card goes back to its role queue, the worker
 * waits `capacityRetryMs`, and retries; nothing is dropped.
 *
 * `limitFor(role) === 0` pauses that role: its queued cards are left on the
 * Hive board and never dispatched.
 */

/** Error code DSH's subagent activation pool uses when it is full. */
export const CAPACITY_ERROR_CODE = 'ACTIVATION_LIMIT_REACHED';

/**
 * Whether an error means "DSH subagent capacity is temporarily exhausted".
 * These are queue-and-retry events, not round failures.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isCapacityError(error) {
  if (error === null || typeof error !== 'object') return false;
  if (error.code === CAPACITY_ERROR_CODE) return true;
  if (error.capacity === true) return true;
  return typeof error.message === 'string' && /subagent limit reached/i.test(error.message);
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Drain a multi-role queue into card workers with live-only accounting.
 *
 * @param {object} options
 * @param {Array<{ role?: string, card?: object, claimed?: boolean }>} options.queue work items (mutated during the drain)
 * @param {(item: object) => Promise<object>} options.runCard runs one item
 * @param {(role: string) => number} [options.limitFor] per-role live-worker limit (0 = paused)
 * @param {string[]} [options.roleNames] additional roles to report in `state`
 * @param {number} [options.capacityRetryMs] delay before retrying capacity-rejected items
 * @param {AbortSignal} [options.signal]
 * @param {(state: object) => void} [options.onState] live per-role status callback
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @returns {Promise<{ results: object[], queue: object[], state: object, error?: unknown }>}
 */
export async function drainQueue({
  queue,
  runCard,
  limitFor = () => 5,
  roleNames = [],
  capacityRetryMs = 2_000,
  signal,
  onState,
  sleep = defaultSleep,
} = {}) {
  if (!Array.isArray(queue)) throw new TypeError('drainQueue: queue must be an array');
  if (typeof runCard !== 'function') throw new TypeError('drainQueue: runCard must be a function');
  if (typeof limitFor !== 'function') throw new TypeError('drainQueue: limitFor must be a function');

  /** @type {Map<string, object[]>} */
  const buckets = new Map();
  for (const item of queue) {
    const role = typeof item?.role === 'string' && item.role !== '' ? item.role : 'worker';
    if (!buckets.has(role)) buckets.set(role, []);
    buckets.get(role).push(item);
  }
  const knownRoles = new Set([...roleNames.filter((role) => typeof role === 'string' && role !== ''), ...buckets.keys()]);
  const liveByRole = new Map();
  const results = [];
  let completed = 0;
  let error;

  function snapshot() {
    const roles = {};
    let live = 0;
    let queued = 0;
    for (const role of knownRoles) {
      const liveCount = liveByRole.get(role) ?? 0;
      const queuedCount = buckets.get(role)?.length ?? 0;
      roles[role] = { limit: limitFor(role), live: liveCount, queued: queuedCount };
      live += liveCount;
      queued += queuedCount;
    }
    return { roles, live, queued, completed };
  }

  const report = () => onState?.(snapshot());

  // A paused role (limit 0) leaves its cards on the Hive board.
  for (const [role, bucket] of buckets) {
    if (!(limitFor(role) > 0)) bucket.length = 0;
  }
  report();

  async function workRole(role) {
    const bucket = buckets.get(role) ?? [];
    const limit = limitFor(role);
    if (!(limit > 0) || bucket.length === 0) return;

    async function worker() {
      while (bucket.length > 0 && error === undefined && !signal?.aborted) {
        const item = bucket.shift();
        liveByRole.set(role, (liveByRole.get(role) ?? 0) + 1);
        report();
        let result;
        let failure;
        try {
          result = await runCard(item);
        } catch (caught) {
          failure = caught;
        }
        // A settled worker frees its live slot immediately; the next card below
        // is started before this worker waits/continues.
        liveByRole.set(role, Math.max(0, (liveByRole.get(role) ?? 1) - 1));
        report();

        if (failure === undefined) {
          results.push(result);
          completed += 1;
          report();
          continue;
        }
        if (isCapacityError(failure)) {
          const retry = failure.item ?? { ...item, claimed: true };
          bucket.unshift(retry);
          report();
          await sleep(capacityRetryMs);
          continue;
        }
        if (error === undefined) error = failure;
        break;
      }
    }

    const workers = [];
    const count = Math.min(Math.floor(limit), bucket.length);
    for (let index = 0; index < count; index += 1) workers.push(worker());
    await Promise.all(workers);
  }

  await Promise.all([...knownRoles].map((role) => workRole(role)));

  const leftover = [];
  for (const role of knownRoles) {
    const bucket = buckets.get(role);
    if (bucket !== undefined && bucket.length > 0) leftover.push(...bucket);
  }
  const state = snapshot();
  report();
  return { results, queue: leftover, state, error };
}
