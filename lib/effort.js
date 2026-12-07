/**
 * Worker reasoning-effort policy.
 *
 * Default is low (configurable). Only an explicit high/max task hint raises the
 * worker above the default; none may lower it. A provider that does not support
 * the requested level gets the nearest supported level, recorded once and never
 * blocking the task. The activation parameter itself is wired only after the
 * exec-research contract is fixed.
 */
export const EFFORT_LEVELS = Object.freeze(['none', 'low', 'medium', 'high', 'max']);
export const DEFAULT_WORKER_EFFORT = 'low';

const downgradeLog = new Set();

function normalize(value, fallback = DEFAULT_WORKER_EFFORT) {
  if (value === 'off') return 'none';
  return typeof value === 'string' && EFFORT_LEVELS.includes(value) ? value : fallback;
}

function supportedLevels(provider) {
  const values = provider?.supportedReasoningEfforts
    ?? provider?.reasoningEfforts
    ?? provider?.supportedEfforts
    ?? provider?.capabilities?.efforts
    ?? provider?.capabilities?.reasoningEfforts
    ?? null;
  if (!Array.isArray(values)) return null;
  const levels = values.filter((value) => typeof value === 'string' && EFFORT_LEVELS.includes(value));
  return levels.length > 0 ? levels : null;
}

function nearestSupported(requested, supported) {
  const target = EFFORT_LEVELS.indexOf(requested);
  const ranked = supported
    .map((level) => ({ level, index: EFFORT_LEVELS.indexOf(level) }))
    .sort((left, right) => {
      const leftDistance = Math.abs(left.index - target);
      const rightDistance = Math.abs(right.index - target);
      if (leftDistance !== rightDistance) return leftDistance - rightDistance;
      return right.index - left.index;
    });
  return ranked[0]?.level ?? requested;
}

/**
 * Resolve the worker effort for one task.
 * @param {object} card task (effort hint)
 * @param {object} config runner config (workerEffort/defaultWorkerEffort)
 * @param {object|null} [provider] subagent provider
 * @param {{ log?: Function }} [options]
 * @returns {{ requested: string, effective: string, downgraded: boolean }}
 */
export function resolveWorkerEffort(card, config = {}, provider = null, options = {}) {
  const fallback = normalize(config.workerEffort ?? config.defaultWorkerEffort, DEFAULT_WORKER_EFFORT);
  const hint = typeof card?.effort === 'string' ? card.effort : '';
  let requested;
  if (hint === 'high' || hint === 'max') requested = hint;
  else if (hint === 'none' || hint === 'off') requested = 'none';
  else requested = fallback;
  const supported = supportedLevels(provider);
  let effective = requested;
  if (supported !== null && !supported.includes(requested)) {
    effective = nearestSupported(requested, supported);
    const key = String(provider?.name ?? provider?.id ?? 'provider') + ':' + requested + ':' + effective;
    if (!downgradeLog.has(key)) {
      downgradeLog.add(key);
      if (typeof options.log === 'function') {
        options.log('warn', 'effort ' + requested + ' unsupported; using nearest ' + effective);
      }
    }
  }
  return { requested, effective, downgraded: effective !== requested };
}
