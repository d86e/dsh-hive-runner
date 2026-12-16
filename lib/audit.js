/**
 * Architecture-review audit: a done card must carry an `arch_review` event.
 *
 * The queen reviews every accepted card (pass/reject) and records the decision with
 * `hive_arch_review`. This audit is the mechanical half: the supervisor patrols, and
 * a done card that stayed unreviewed past `archReviewGraceMs` becomes an
 * `arch-review-missing` anomaly — logged as a warning and listed in the queen's
 * pending digest. The grace window lets the queen review a card that just finished
 * at the next patrol instead of flagging it the second it lands.
 *
 * @module dsh-hive-runner/audit
 */
import { ANOMALY_KINDS } from './anomalies.js';
import {
  ARCH_REVIEW_KIND,
  appendEscalation,
  escalatedCards,
  INTERVENTION_ESCALATE_AFTER,
  INTERVENTION_KIND,
  interventionCounts,
  readEvents,
} from './events.js';

/** A done card gets this long to be reviewed before it is flagged. */
export const DEFAULT_ARCH_REVIEW_GRACE_MS = 10 * 60_000;

/**
 * Pure computation: done cards with no arch_review event, older than the grace.
 * @param {{ tasks: object[], events: object[], now?: number, graceMs?: number }} input
 * @returns {object[]} the unreviewed done cards
 */
export function findMissingArchReviews({ tasks, events, now = Date.now(), graceMs = DEFAULT_ARCH_REVIEW_GRACE_MS } = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const reviewed = new Set();
  for (const event of Array.isArray(events) ? events : []) {
    if (event !== null && typeof event === 'object' && event.kind === ARCH_REVIEW_KIND && typeof event.task === 'string') {
      reviewed.add(event.task);
    }
  }
  const missing = [];
  for (const card of list) {
    if (card === null || typeof card !== 'object' || card.state !== 'done') continue;
    if (typeof card.id !== 'string' || reviewed.has(card.id)) continue;
    const stamp = Date.parse(card.updatedAt ?? card.createdAt ?? '');
    if (Number.isFinite(stamp) && now - stamp < graceMs) continue;
    missing.push(card);
  }
  return missing;
}

/**
 * Build the audit bound to the command layer and the anomaly feed.
 * @param {{
 *   commands: { list: Function },
 *   feed: { push: Function },
 *   log?: (level: string, ...args: unknown[]) => void,
 *   graceMs?: number,
 *   now?: () => number,
 *   reviewLimit?: number,
 * }} options
 */
export function createArchReviewAudit(options = {}) {
  const commands = options.commands;
  if (commands === undefined || typeof commands.list !== 'function') {
    throw new TypeError('createArchReviewAudit: commands.list is required');
  }
  const feed = options.feed;
  if (feed === undefined || typeof feed.push !== 'function') {
    throw new TypeError('createArchReviewAudit: an anomaly feed is required');
  }
  const log = typeof options.log === 'function' ? options.log : () => {};
  const graceMs = Number.isFinite(options.graceMs) && options.graceMs >= 0
    ? options.graceMs
    : DEFAULT_ARCH_REVIEW_GRACE_MS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const reviewLimit = Number.isInteger(options.reviewLimit) && options.reviewLimit > 0 ? options.reviewLimit : 5000;

  /**
   * Audit one repository; returns the unreviewed done cards.
   * @param {string} repo
   * @param {{ signal?: AbortSignal, session?: object }} [callOptions]
   */
  async function audit(repo, callOptions = {}) {
    const tasks = await commands.list(repo, {}, callOptions);
    const events = readEvents(repo, { limit: reviewLimit });
    const missing = findMissingArchReviews({ tasks, events, now: now(), graceMs });
    for (const card of missing) {
      feed.push({
        kind: 'arch-review-missing',
        repo,
        cardId: card.id,
        role: typeof card.role === 'string' ? card.role : null,
        summary: 'done card has no arch_review event',
        detail: 'card ' + card.id + ' is done but was never reviewed; run hive_arch_review or reopen it',
      });
    }
    if (missing.length > 0) {
      log('warn', 'arch review missing for ' + missing.map((card) => card.id).join(', ') + ' in ' + repo);
    }
    // Same-class escalation: a card the queen intervened on more than
    // INTERVENTION_ESCALATE_AFTER times without progress needs a human.
    const counts = interventionCounts(events);
    const escalated = escalatedCards(events);
    const byId = new Map(tasks.filter((card) => card !== null && typeof card === 'object' && typeof card.id === 'string')
      .map((card) => [card.id, card]));
    for (const [cardId, count] of counts) {
      if (count <= INTERVENTION_ESCALATE_AFTER) continue;
      const card = byId.get(cardId);
      if (card === undefined || card.state === 'done') continue;
      if (escalated.has(cardId)) continue;
      const reason = 'queen intervened ' + count + ' times without progress; needs a human decision (state ' + String(card.state) + ')';
      try {
        appendEscalation(repo, { card: cardId, reason, interventions: count });
        escalated.add(cardId);
      } catch (error) {
        log('warn', 'writing escalation for ' + cardId + ' failed: ' + (error instanceof Error ? error.message : String(error)));
      }
      feed.push({
        kind: ANOMALY_KINDS.ESCALATION,
        repo,
        cardId,
        role: typeof card.role === 'string' ? card.role : null,
        summary: 'card needs a human decision',
        detail: reason,
      });
      log('warn', 'escalated ' + cardId + ' in ' + repo + ': ' + reason);
    }
    return missing;
  }

  return { audit };
}

export default createArchReviewAudit;
