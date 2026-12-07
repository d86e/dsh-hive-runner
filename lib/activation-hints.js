/**
 * Model/effort activation hints behind an injected capability gate.
 *
 * The runner does not inspect or hardcode where the host exposes the
 * "subagents may choose their own model" switch. The host (exec-research wiring)
 * injects a `modelCapability` resolver returning true/false/object; when absent
 * or disabled the worker inherits the parent model/effort and the run record
 * carries one capability-gap marker. When enabled, the host's authorized-model
 * policy is authoritative: the runner passes the task's requested values and, if
 * the host rejects them, retries once without hints and records the gap. The
 * runner never maintains or hardcodes an authorized-model list.
 */
import { resolveWorkerEffort } from './effort.js';

const loggedGaps = new Set();

function capabilityEnabled(value) {
  if (value === true) return true;
  if (value === null || typeof value !== 'object') return false;
  return value.enabled === true || value.allowed === true || value.modelSelection === true;
}

/**
 * @param {{ card?: object, config?: object, provider?: object|null, capability?: unknown, log?: Function, resolveCapability?: Function }} input
 * @returns {{ model: string|null, effort: object, capabilityGap: boolean, gapReason: string|null }}
 */
export function resolveActivationHints({
  card = {},
  config = {},
  provider = null,
  capability = undefined,
  resolveCapability,
  log = () => {},
} = {}) {
  const effort = resolveWorkerEffort(card, config, provider, { log });
  let gate = capability;
  if (typeof resolveCapability === 'function') {
    try {
      gate = resolveCapability(card);
    } catch (error) {
      return {
        model: null,
        effort,
        capabilityGap: true,
        capabilityStatus: 'disabled',
        gapReason: 'capability resolver failed: ' + String(error instanceof Error ? error.message : error),
      };
    }
  }
  if (!capabilityEnabled(gate)) {
    const reason = gate === undefined || gate === null ? 'model-selection capability unavailable' : 'model-selection capability disabled';
    if (!loggedGaps.has(reason)) {
      loggedGaps.add(reason);
      log('info', 'worker model/effort hints skipped: ' + reason);
    }
    return { model: null, effort, capabilityGap: true, capabilityStatus: 'disabled', gapReason: reason };
  }
  const model = typeof card?.model === 'string' && card.model.trim() !== '' ? card.model.trim() : null;
  if (!loggedGaps.has('enabled')) {
    loggedGaps.add('enabled');
    log('info', 'worker model/effort hints enabled (authorized list enforced by the host)');
  }
  return { model, effort, capabilityGap: false, capabilityStatus: 'enabled', gapReason: null };
}
