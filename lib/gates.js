/**
 * Gate ordering: two labels turn the board into a release pipeline.
 *
 *   base cards          ordinary work cards (no gate tag)
 *   gate:group          module/functional-group test cards
 *   gate:overall        overall (smoke/e2e/regression/performance/compat/security/docs) test cards
 *
 * The supervisor dispatches a gate only when the previous gate is ALL GREEN:
 *
 *   phase 'base'      some base card is not done          -> no gate card runs
 *   phase 'group'     base all done, some group gate open -> only gate:group cards run
 *   phase 'overall'   group gates all done               -> only gate:overall cards run
 *   phase 'released'  every overall gate card done       -> releaseReady = true
 *   phase 'no-overall' base+group done but NO overall gate card exists
 *                      -> release block: the repository must declare its overall gate
 *
 * A failed card is not green, so it blocks the next gate: the queen reopens it or
 * removes it, or the gate stays closed. The four card states are unchanged —
 * gates are tags plus ordinary dependencies.
 *
 * @module dsh-hive-runner/gates
 */

/** Tag marking a functional-group test card. */
export const GATE_GROUP_TAG = 'gate:group';
/** Tag marking an overall (release) test card. */
export const GATE_OVERALL_TAG = 'gate:overall';

/** The gate a card participates in, or null for an ordinary work card. */
export function gateOf(card) {
  const tags = Array.isArray(card?.tags) ? card.tags : [];
  if (tags.includes(GATE_OVERALL_TAG)) return 'overall';
  if (tags.includes(GATE_GROUP_TAG)) return 'group';
  return null;
}

/** Compact progress of one group of cards. */
function progressOf(cards) {
  const done = cards.filter((card) => card.state === 'done').length;
  return {
    total: cards.length,
    done,
    outstanding: cards.length - done,
    failed: cards.filter((card) => card.state === 'failed').length,
  };
}

/**
 * Compute the current gate phase and whether a release is allowed.
 * @param {object[]} tasks all cards of one repository (any state)
 * @returns {{ phase: string, base: object, group: object, overall: object, releaseReady: boolean, reason: string }}
 */
export function gatePhase(tasks) {
  // Draft and superseded cards are not work: they never gate progress.
  // (Both are flags on a four-state card, never states.)
  const cards = Array.isArray(tasks)
    ? tasks.filter((card) => card !== null && typeof card === 'object'
      && card.draft !== true && card.superseded !== true)
    : [];
  const base = cards.filter((card) => gateOf(card) === null);
  const group = cards.filter((card) => gateOf(card) === 'group');
  const overall = cards.filter((card) => gateOf(card) === 'overall');
  const state = {
    base: progressOf(base),
    group: progressOf(group),
    overall: progressOf(overall),
    releaseReady: false,
    reason: '',
  };
  if (state.base.outstanding > 0) {
    return { ...state, phase: 'base', reason: 'waiting for ' + state.base.outstanding + ' base card(s) to finish' };
  }
  if (state.group.outstanding > 0) {
    return { ...state, phase: 'group', reason: 'waiting for ' + state.group.outstanding + ' group gate card(s)' };
  }
  if (state.overall.total === 0) {
    return {
      ...state,
      phase: 'no-overall',
      reason: 'no overall gate card: add cards tagged ' + GATE_OVERALL_TAG + ' (smoke/e2e/regression/...) before release',
    };
  }
  if (state.overall.outstanding > 0) {
    return { ...state, phase: 'overall', reason: 'waiting for ' + state.overall.outstanding + ' overall gate card(s)' };
  }
  return { ...state, phase: 'released', releaseReady: true, reason: 'all gates green; release is allowed' };
}

/** Whether one card may be dispatched in the current phase. */
export function gateAllows(card, phase) {
  const gate = gateOf(card);
  if (gate === null) return phase === 'base' || phase === 'ungated' || phase === 'unknown';
  if (gate === 'group') return phase === 'group';
  return phase === 'overall';
}

/** Filter a ready list down to the cards the current phase allows. */
export function filterDispatchable(cards, phase) {
  const list = Array.isArray(cards) ? cards : [];
  return list.filter((card) => gateAllows(card, phase));
}

export default gatePhase;
