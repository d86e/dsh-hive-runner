/**
 * Model/effort activation hints behind an injected capability gate.
 *
 * The runner never inspects the host switch: the host injects a capability
 * resolver with the enabled state and session-projection-authorized routes. The
 * DSH contract passes hints only as startActivation({ agentOptions: { provider?,
 * model?, reasoningEffort? } }); top-level fields are ignored. A host rejection
 * falls back once to inheriting the parent. Failures never fail the task.
 */
import { resolveWorkerEffort } from './effort.js';

const loggedGaps = new Set();

function capabilityEnabled(value) {
  if (value === true) return true;
  if (value === null || typeof value !== 'object') return false;
  return value.enabled === true || value.allowed === true || value.modelSelection === true;
}

/** Map runner effort levels onto the DSH DeepSeek effort ids. */
export function toDshEffort(level) {
  if (level === 'none') return 'off';
  if (level === 'medium') return 'high';
  return level;
}

function nearestDsh(desired, supported) {
  const order = ['off', 'low', 'high', 'max'];
  const target = order.indexOf(desired);
  if (target < 0) return desired;
  return [...supported]
    .sort((left, right) => {
      const leftDistance = Math.abs(order.indexOf(left) - target);
      const rightDistance = Math.abs(order.indexOf(right) - target);
      return leftDistance - rightDistance || order.indexOf(right) - order.indexOf(left);
    })[0] ?? desired;
}

/**
 * @param {{ card?: object, config?: object, provider?: object|null, capability?: unknown, resolveCapability?: Function, log?: Function }} input
 * @returns {{ provider: string|null, model: string|null, effort: object, reasoningEffort: string|null, capabilityGap: boolean, capabilityStatus: string, gapReason: string|null }}
 */
export function resolveActivationHints({
  card = {},
  config = {},
  provider = null,
  capability = undefined,
  resolveCapability,
  log = () => {},
} = {}) {
  let gate = capability;
  if (typeof resolveCapability === 'function') {
    try {
      gate = resolveCapability(card);
    } catch (error) {
      return {
        provider: null,
        model: null,
        effort: resolveWorkerEffort(card, config, provider, { log }),
        reasoningEffort: null,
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
    return {
      provider: null,
      model: null,
      effort: resolveWorkerEffort(card, config, provider, { log }),
      reasoningEffort: null,
      capabilityGap: true,
      capabilityStatus: 'disabled',
      gapReason: reason,
    };
  }
  // The host's session projection already authorizes routes. An explicit model
  // outside them must not be passed; inherit instead.
  if (gate !== null && typeof gate === 'object' && gate.modelAllowed === false) {
    const reason = typeof gate.gapReason === 'string' ? gate.gapReason : 'model is not in the authorized model list';
    return {
      provider: null,
      model: null,
      effort: resolveWorkerEffort(card, config, provider, { log }),
      reasoningEffort: null,
      capabilityGap: true,
      capabilityStatus: 'unauthorized',
      gapReason: reason,
    };
  }
  const effort = resolveWorkerEffort(card, config, provider, { log });
  const supported = gate !== null && typeof gate === 'object' && Array.isArray(gate.supportedEfforts)
    ? gate.supportedEfforts.filter((value) => typeof value === 'string')
    : null;
  let reasoningEffort = toDshEffort(effort.effective);
  if (supported !== null && supported.length > 0 && !supported.includes(reasoningEffort)) {
    reasoningEffort = nearestDsh(reasoningEffort, supported);
  }
  const model = gate !== null && typeof gate === 'object' && typeof gate.model === 'string'
    ? gate.model
    : (typeof card?.model === 'string' && card.model.trim() !== '' ? card.model.trim() : null);
  const routeProvider = gate !== null && typeof gate === 'object' && typeof gate.provider === 'string'
    ? gate.provider
    : (typeof card?.provider === 'string' && card.provider.trim() !== '' ? card.provider.trim() : null);
  if (model !== null && routeProvider === null) {
    return {
      provider: null,
      model: null,
      effort,
      reasoningEffort: null,
      capabilityGap: true,
      capabilityStatus: 'unauthorized',
      gapReason: 'no authorized provider for the requested model',
    };
  }
  if (!loggedGaps.has('enabled')) {
    loggedGaps.add('enabled');
    log('info', 'worker model/effort hints enabled (host-authorized routes)');
  }
  return {
    provider: routeProvider,
    model,
    effort,
    reasoningEffort: model === null ? null : reasoningEffort,
    capabilityGap: false,
    capabilityStatus: 'enabled',
    gapReason: null,
  };
}
