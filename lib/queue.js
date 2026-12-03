/**
 * Work-item queue shared by the supervisor and the one-shot tool round.
 *
 * The default concurrency policy is **unlimited**: every ready card is a work
 * item and gets its own subagent. Real capacity is owned by DSH's
 * `subagent.maxActiveSubagents` (and by model rate limits); when a start is
 * rejected with `ACTIVATION_LIMIT_REACHED`, the card is put back at the head of
 * the queue, the dispatcher waits `capacityRetryMs`, and tries again. Nothing
 * is dropped: a card is either completed, recorded failed/skipped by the Hive
 * CLI, or still sitting in the queue when we return.
 *
 * `roleConcurrency` is an optional operations cap: when configured for a role,
 * at most that many workers of that role run per repository at once; unlisted
 * roles stay unlimited. A configured 0 disables the role (its cards are filtered
 * out before they enter the queue).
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
 * Drain a queue of work items into card workers.
 *
 * @param {object} options
 * @param {Array<{ role?: string, card?: object, claimed?: boolean }>} options.queue mutable work queue
 * @param {(item: object) => Promise<object>} options.runCard runs one item
 * @param {(role: string) => number} [options.roleCap] per-role concurrent cap (default unlimited)
 * @param {number} [options.capacityRetryMs] delay before retrying capacity-rejected items
 * @param {AbortSignal} [options.signal]
 * @param {(backlog: { queued: number, inFlight: number, completed: number }) => void} [options.onBacklog]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @returns {Promise<{ results: object[], backlog: object, queue: object[], error?: unknown }>}
 */
export async function drainQueue({
  queue,
  runCard,
  roleCap = () => Infinity,
  capacityRetryMs = 2_000,
  signal,
  onBacklog,
  sleep = defaultSleep,
} = {}) {
  if (!Array.isArray(queue)) throw new TypeError('drainQueue: queue must be an array');
  if (typeof runCard !== 'function') throw new TypeError('drainQueue: runCard must be a function');

  const backlog = { queued: queue.length, inFlight: 0, completed: 0 };
  const inFlightByRole = new Map();
  const results = [];
  let error;

  const report = () => onBacklog?.({ ...backlog });

  while (queue.length > 0) {
    if (signal?.aborted) break;
    const batch = [];
    for (let index = 0; index < queue.length;) {
      const item = queue[index];
      const role = typeof item.role === 'string' && item.role !== '' ? item.role : 'worker';
      const cap = roleCap(role);
      if (cap <= 0) {
        queue.splice(index, 1);
        continue;
      }
      const active = inFlightByRole.get(role) ?? 0;
      if (active < cap) {
        batch.push({ item, role });
        queue.splice(index, 1);
        inFlightByRole.set(role, active + 1);
      } else {
        index += 1;
      }
    }
    backlog.queued = queue.length;
    if (batch.length === 0) break;
    backlog.inFlight = batch.length;
    report();

    const settled = await Promise.allSettled(batch.map(async ({ item, role }) => {
      try {
        return await runCard(item);
      } finally {
        inFlightByRole.set(role, (inFlightByRole.get(role) ?? 1) - 1);
        backlog.inFlight = Math.max(0, backlog.inFlight - 1);
        report();
      }
    }));

    let capacityHits = 0;
    for (let index = 0; index < settled.length; index += 1) {
      const settledItem = settled[index];
      if (settledItem.status === 'fulfilled') {
        results.push(settledItem.value);
        backlog.completed += 1;
      } else if (isCapacityError(settledItem.reason)) {
        capacityHits += 1;
        const retry = settledItem.reason.item ?? { ...batch[index].item, claimed: true };
        queue.unshift(retry);
      } else if (error === undefined) {
        error = settledItem.reason;
      }
    }
    backlog.queued = queue.length;
    report();
    if (error !== undefined) break;
    if (capacityHits > 0) await sleep(capacityRetryMs);
  }

  backlog.queued = queue.length;
  report();
  return { results, backlog, queue, error };
}
