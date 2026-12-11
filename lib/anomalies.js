/**
 * Anomaly feed and digest for the queen.
 *
 * The supervisor and the round runner emit small, normalized supervision events
 * (a card failed, a worker timed out, heartbeat stalled, a repository was
 * auto-paused). They are coalesced per (kind, repo, card) so a repeating
 * condition becomes ONE entry with a count instead of a flood, and a compact
 * digest is delivered to the registered queen Session.
 *
 * When no live queen Session exists (or delivery fails) the entries stay
 * `pending` and are exposed through `hive_anomalies` and the supervisor status,
 * so the next patrol — or the next time the panel opens the queen — processes
 * them. The feed never throws into the scheduling path.
 *
 * @module dsh-hive-runner/anomalies
 */

/** Stable anomaly kinds. The wire strings are part of the tool/status contract. */
export const ANOMALY_KINDS = Object.freeze({
  /** A card worker finished with a failed verdict (acceptance, no commit, stop reason). */
  CARD_FAILED: 'card-failed',
  /** A done call raced a lost/reopened claim; the work is committed but the claim is gone. */
  DONE_CLAIM_CONFLICT: 'done-claim-conflict',
  /** A card hit the hard per-card wall-clock timeout and was aborted. */
  CARD_TIMEOUT: 'card-timeout',
  /** A running worker produced no new commit for heartbeatWarnMs. */
  HEARTBEAT_WARN: 'heartbeat-warn',
  /** A worker activation ended without a verdict (aborted/cancelled/disappeared). */
  WORKER_ABORTED: 'worker-aborted',
  /** A whole round threw for a non-deferrable reason. */
  ROUND_FAILED: 'round-failed',
  /** The repository was auto-paused after maxConsecutiveFailures. */
  AUTO_PAUSED: 'auto-paused',
  /** The environment is missing something (hook, CLIs); the round is deferred. */
  ENVIRONMENT: 'environment-error',
  /** A done card has no arch_review event; the queen must review it. */
  ARCH_REVIEW_MISSING: 'arch-review-missing',
  /** A card the queen intervened on repeatedly needs a human decision. */
  ESCALATION: 'queen-escalation',
  /** The queen tried to delegate coding directly; the tool guard vetoed it. */
  QUEEN_BOUNDARY_VIOLATION: 'queen-boundary-violation',
});

const SEVERITY = Object.freeze({
  [ANOMALY_KINDS.CARD_FAILED]: 'warn',
  [ANOMALY_KINDS.DONE_CLAIM_CONFLICT]: 'warn',
  [ANOMALY_KINDS.CARD_TIMEOUT]: 'error',
  [ANOMALY_KINDS.HEARTBEAT_WARN]: 'warn',
  [ANOMALY_KINDS.WORKER_ABORTED]: 'warn',
  [ANOMALY_KINDS.ROUND_FAILED]: 'error',
  [ANOMALY_KINDS.AUTO_PAUSED]: 'error',
  [ANOMALY_KINDS.ENVIRONMENT]: 'warn',
  [ANOMALY_KINDS.ARCH_REVIEW_MISSING]: 'warn',
  [ANOMALY_KINDS.ESCALATION]: 'error',
  [ANOMALY_KINDS.QUEEN_BOUNDARY_VIOLATION]: 'warn',
});

/** Default coalescing window: the same condition inside it updates one entry. */
export const DEFAULT_COALESCE_MS = 10 * 60_000;
/** Default number of undelivered entries kept. */
export const DEFAULT_MAX_ITEMS = 50;

function text(value, max) {
  const normalized = String(value ?? '').replace(/\s+/g, ' ').trim();
  return normalized.length <= max ? normalized : normalized.slice(0, Math.max(0, max - 1)) + '…';
}

/**
 * Build the pending-entry store.
 * @param {{ now?: () => number, max?: number, coalesceMs?: number }} [options]
 * @returns {{
 *   push: (event: object) => object|null,
 *   list: (options?: { pendingOnly?: boolean, limit?: number }) => object[],
 *   pending: () => object[],
 *   markDelivered: (ids: string[], at?: number) => number,
 *   clear: () => void,
 *   size: () => number,
 *   pendingCount: () => number,
 * }}
 */
export function createAnomalyFeed(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const max = Number.isInteger(options.max) && options.max > 0 ? options.max : DEFAULT_MAX_ITEMS;
  const coalesceMs = Number.isFinite(options.coalesceMs) && options.coalesceMs >= 0
    ? options.coalesceMs
    : DEFAULT_COALESCE_MS;
  /** @type {object[]} oldest first */
  const entries = [];
  let sequence = 0;

  /** Normalize one pushed event; unknown/malformed kinds are ignored, never thrown. */
  function normalize(event) {
    if (event === null || typeof event !== 'object') return null;
    const kind = typeof event.kind === 'string' ? event.kind.trim() : '';
    if (kind === '') return null;
    const repo = typeof event.repo === 'string' ? event.repo : '';
    const cardId = typeof event.cardId === 'string' && event.cardId !== '' ? event.cardId : null;
    const role = typeof event.role === 'string' && event.role !== '' ? event.role : null;
    const summary = text(event.summary ?? event.detail ?? kind, 300);
    const detail = text(event.detail ?? '', 600);
    return { kind, repo, cardId, role, summary, detail, severity: SEVERITY[kind] ?? 'warn' };
  }

  function push(event) {
    const input = normalize(event);
    if (input === null) return null;
    const at = Number.isFinite(event.at) ? event.at : now();
    const existing = entries.find((entry) => entry.kind === input.kind
      && entry.repo === input.repo
      && entry.cardId === input.cardId
      && at - entry.lastAt <= coalesceMs);
    if (existing !== undefined) {
      existing.count += 1;
      existing.lastAt = at;
      if (input.detail !== '') existing.detail = input.detail;
      if (input.summary !== '') existing.summary = input.summary;
      return existing;
    }
    const entry = {
      id: 'anomaly-' + String(++sequence),
      kind: input.kind,
      severity: input.severity,
      repo: input.repo,
      cardId: input.cardId,
      role: input.role,
      summary: input.summary,
      detail: input.detail,
      count: 1,
      at,
      lastAt: at,
      deliveredAt: null,
    };
    entries.push(entry);
    while (entries.length > max) entries.shift();
    return entry;
  }

  function repoMatches(entry, repo) {
    return typeof repo !== 'string' || repo === '' || entry.repo === repo;
  }

  function list(listOptions = {}) {
    const pendingOnly = listOptions.pendingOnly === true;
    const limit = Number.isInteger(listOptions.limit) && listOptions.limit > 0 ? listOptions.limit : max;
    const selected = (pendingOnly ? entries.filter((entry) => entry.deliveredAt === null) : entries)
      .filter((entry) => repoMatches(entry, listOptions.repo));
    return selected.slice(-limit).reverse().map((entry) => ({ ...entry }));
  }

  function pending(repo = undefined) {
    return entries.filter((entry) => entry.deliveredAt === null && repoMatches(entry, repo)).map((entry) => ({ ...entry }));
  }

  function markDelivered(ids, at = now(), options = {}) {
    const wanted = new Set(Array.isArray(ids) ? ids : []);
    let changed = 0;
    for (const entry of entries) {
      if (wanted.has(entry.id) && entry.deliveredAt === null && repoMatches(entry, options.repo)) {
        entry.deliveredAt = at;
        changed += 1;
      }
    }
    return changed;
  }

  return {
    push,
    list,
    pending,
    markDelivered,
    clear() {
      entries.length = 0;
    },
    size() {
      return entries.length;
    },
    pendingCount(repo = undefined) {
      return entries.reduce((count, entry) => count + (entry.deliveredAt === null && repoMatches(entry, repo) ? 1 : 0), 0);
    },
  };
}

/** One-line label for an entry, used by the digest and by `hive_anomalies`. */
export function labelOf(entry) {
  if (entry === null || typeof entry !== 'object') return '';
  const parts = [String(entry.kind ?? 'anomaly')];
  if (typeof entry.cardId === 'string') parts.push('task=' + entry.cardId);
  if (typeof entry.role === 'string') parts.push('role=' + entry.role);
  return parts.join(' ');
}

/**
 * Short queen trigger for a supervision digest: bounded to 100 characters.
 * Detail stays behind hive_anomalies; the Session gets a pointer, not a flood.
 * @param {object[]} items pending anomaly entries
 * @param {{repo?: string}} [options]
 * @returns {string}
 */
export function renderDigestTrigger(items, options = {}) {
  const list = Array.isArray(items) ? items : [];
  const total = list.reduce((count, entry) => count + (Number.isInteger(entry?.count) ? entry.count : 1), 0);
  const repo = typeof options.repo === 'string' && options.repo !== ''
    ? options.repo
    : ([...new Set(list.map((entry) => entry?.repo).filter((value) => typeof value === 'string' && value !== ''))][0] ?? '');
  let body = '[hive-runner] 有新告警，调用 hive_anomalies 查看（' + String(total) + ' 条）' + (repo === '' ? '' : ' repo: ' + repo);
  if (body.length > 100) {
    const suffix = repo === '' ? '' : ' repo: …';
    body = '[hive-runner] 有新告警，调用 hive_anomalies 查看（' + String(total) + ' 条）' + suffix;
  }
  return body.slice(0, 100);
}
/**
 * Render the compact digest injected into the queen Session.
 *
 * Bounded on purpose: the queen gets the facts it needs to decide, not the
 * whole run log (the run records stay on disk and `hive_tasks show` reaches
 * them). One digest per delivery; repeated conditions carry their count.
 *
 * @param {object[]} items pending anomaly entries (oldest first)
 * @param {{ max?: number, now?: () => number }} [options]
 * @returns {string}
 */
export function renderDigest(items, options = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return '';
  const max = Number.isInteger(options.max) && options.max > 0 ? options.max : 10;
  const total = list.reduce((count, entry) => count + (Number.isInteger(entry.count) ? entry.count : 1), 0);
  const lines = [
    '[hive-runner] supervision digest — ' + String(list.length) + ' pending item(s), '
      + String(total) + ' occurrence(s); act only on real problems.',
  ];
  const repos = [...new Set(list.map((entry) => entry.repo).filter((repo) => typeof repo === 'string' && repo !== ''))];
  if (repos.length === 1) lines.push('repo: ' + repos[0]);
  else if (repos.length > 1) lines.push('repos: ' + repos.join(', '));
  // Fold identical review-missing items into one line with at most three
  // examples: the queen needs the count and a sample, not one row per card.
  const archMissing = list.filter((entry) => entry.kind === 'arch-review-missing');
  const others = list.filter((entry) => entry.kind !== 'arch-review-missing');
  let shown = 0;
  if (archMissing.length > 0) {
    const cards = [...new Set(archMissing.map((entry) => entry.cardId).filter((cardId) => typeof cardId === 'string' && cardId !== ''))];
    const occurrences = archMissing.reduce((count, entry) => count + (Number.isInteger(entry.count) ? entry.count : 1), 0);
    const examples = cards.slice(0, 3).join(', ');
    lines.push('- arch-review-missing ×' + String(occurrences) + ': ' + String(cards.length)
      + ' done task(s) without arch_review' + (examples !== '' ? ' (e.g. ' + examples + ')' : ''));
    shown += 1;
  }
  for (const entry of others.slice(-Math.max(0, max - shown))) {
    const tag = labelOf(entry);
    const count = Number.isInteger(entry.count) && entry.count > 1 ? ' ×' + String(entry.count) : '';
    const detail = typeof entry.detail === 'string' && entry.detail !== '' ? ': ' + entry.detail : '';
    lines.push('- ' + tag + count + detail);
    shown += 1;
  }
  if (others.length + archMissing.length > shown) {
    lines.push('- … and ' + String(others.length + archMissing.length - shown) + ' more (hive_anomalies lists all)');
  }
  lines.push('');
  lines.push('Next: read the board and supervisor status, then decide — reopen/retry/split/remove a task, '
    + 'pause or resume the repository, adjust role limits, add a fix task, or ask the human. '
    + 'Do not edit code, do not commit, do not claim or done a task.');
  return lines.join('\n');
}
